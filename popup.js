const $ = (id) => document.getElementById(id);
let tab, status, settings, host;
const NAME = { de: "German", en: "English" };

function sendToTab(msg, opts = { frameId: 0 }) {
  return chrome.tabs.sendMessage(tab.id, msg, opts).catch(() => null);
}

async function getStatus() {
  let s = await sendToTab({ type: "get-status" });
  if (!s && /^(https?|file):/.test(tab.url || "")) {
    // Tab was open before the extension was installed: inject the scripts now.
    try {
      await chrome.scripting.insertCSS({ target: { tabId: tab.id, allFrames: true }, files: ["content.css"] });
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["defaults.js", "content.js"] });
      await new Promise((r) => setTimeout(r, 400));
      s = await sendToTab({ type: "get-status" });
    } catch {}
  }
  return s;
}

function render() {
  if (!status) {
    $("unavailable").hidden = false;
    $("controls").hidden = true;
  } else {
    const t = $("toggle");
    t.textContent = status.active ? "Stop & show original" : "Translate this page";
    t.classList.toggle("on", status.active);
    const st = $("status");
    st.classList.toggle("err", !!status.error);
    st.textContent = status.error
      ? `⚠ ${status.error}`
      : status.active
        ? `Translating live · ${status.count} piece${status.count === 1 ? "" : "s"} translated${status.pageSrc ? "" : ` · page isn't mainly ${NAME[status.src] || "German"}`}`
        : status.pageSrc ? `${NAME[status.src] || "German"} page detected · paused` : "Paused";
  }
  const rule = settings.siteRules[host] || "";
  document.querySelectorAll("#direction button").forEach((b) => b.classList.toggle("sel", b.dataset.v === settings.direction));
  document.querySelectorAll(".srcname").forEach((el) => (el.textContent = settings.direction === "en-de" ? "English" : "German"));
  $("linkToggle").checked = settings.linkToggle;
  $("linkToggle").disabled = !settings.clickToggle;
  document.querySelectorAll("#rule button").forEach((b) => b.classList.toggle("sel", b.dataset.v === rule));
  $("engine").value = settings.engine;
  $("enabled").checked = settings.enabled;
  $("highlight").checked = settings.highlight;
  $("lazy").checked = settings.lazy;
  $("hoverOriginal").checked = settings.hoverOriginal;
  $("clickToggle").checked = settings.clickToggle;
  $("youtubeDual").checked = settings.youtubeDual;
}

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  settings = await chrome.storage.sync.get(GT_DEFAULTS);
  if (!GT_ENGINES.includes(settings.engine)) settings.engine = "google";
  try { host = new URL(tab.url).hostname; } catch { host = ""; }
  status = await getStatus();
  if (status?.host) host = status.host;
  $("host").textContent = host;
  render();
  setInterval(async () => { const s = await sendToTab({ type: "get-status" }); if (s) { status = s; render(); } }, 1000);
})();

$("toggle").addEventListener("click", async () => {
  const want = !status.active;
  await chrome.tabs.sendMessage(tab.id, { type: "set-active", active: want }).catch(() => {}); // all frames
  status.active = want;
  render();
});

document.querySelectorAll("#rule button").forEach((b) =>
  b.addEventListener("click", async () => {
    const rules = { ...settings.siteRules };
    if (b.dataset.v) rules[host] = b.dataset.v; else delete rules[host];
    settings.siteRules = rules;
    await chrome.storage.sync.set({ siteRules: rules });
    render();
  })
);

document.querySelectorAll("#direction button").forEach((b) =>
  b.addEventListener("click", async () => {
    settings.direction = b.dataset.v;
    await chrome.storage.sync.set({ direction: settings.direction });
    render();
  })
);

$("engine").addEventListener("change", async (e) => {
  settings.engine = e.target.value;
  await chrome.storage.sync.set({ engine: settings.engine });
  if (settings.engine === "gemini" && !(await chrome.storage.local.get(GT_SECRET_DEFAULTS)).geminiKey) chrome.runtime.openOptionsPage();
});

for (const id of ["enabled", "highlight", "lazy", "hoverOriginal", "clickToggle", "linkToggle", "youtubeDual"]) {
  $(id).addEventListener("change", (e) => {
    settings[id] = e.target.checked;
    chrome.storage.sync.set({ [id]: e.target.checked });
    render();
  });
}

$("options").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("shortcuts").addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }));
