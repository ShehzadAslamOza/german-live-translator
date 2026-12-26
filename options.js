const $ = (id) => document.getElementById(id);
const BOOLS = ["enabled", "lazy", "highlight", "hoverOriginal", "clickToggle", "linkToggle", "translateAttributes", "respectNoTranslate", "showPill", "youtubeDual", "youtubeNativeEnglish"];

async function load() {
  const s = await chrome.storage.sync.get(GT_DEFAULTS);
  const k = await chrome.storage.local.get(GT_SECRET_DEFAULTS);
  $("engine").value = GT_ENGINES.includes(s.engine) ? s.engine : "google";
  $("direction").value = s.direction === "en-de" ? "en-de" : "de-en";
  $("explainModel").value = s.explainModel;
  $("translateModel").value = s.translateModel;
  $("geminiKey").value = k.geminiKey;
  for (const b of BOOLS) $(b).checked = s[b];
  renderRules(s.siteRules);
}

function renderRules(rules) {
  const t = $("rules");
  t.innerHTML = "";
  const entries = Object.entries(rules || {});
  if (!entries.length) {
    t.innerHTML = `<tr><td style="color:var(--muted);text-align:left">No site rules yet.</td></tr>`;
    return;
  }
  for (const [host, rule] of entries.sort()) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td></td><td></td><td><button>Remove</button></td>`;
    tr.children[0].textContent = host;
    tr.children[1].textContent = rule === "always" ? "Always translate" : "Never translate";
    tr.querySelector("button").addEventListener("click", async () => {
      const s = await chrome.storage.sync.get(GT_DEFAULTS);
      delete s.siteRules[host];
      await chrome.storage.sync.set({ siteRules: s.siteRules });
      renderRules(s.siteRules);
    });
    t.appendChild(tr);
  }
}

function setMsg(id, ok, text) {
  const el = $(id);
  el.className = `msg ${ok ? "ok" : "err"}`;
  el.textContent = text;
}

$("engine").addEventListener("change", (e) => chrome.storage.sync.set({ engine: e.target.value }));
$("direction").addEventListener("change", (e) => chrome.storage.sync.set({ direction: e.target.value }));
for (const id of ["explainModel", "translateModel"]) {
  $(id).addEventListener("change", (e) => chrome.storage.sync.set({ [id]: e.target.value.trim() || GT_DEFAULTS[id] }));
}
for (const b of BOOLS) $(b).addEventListener("change", (e) => chrome.storage.sync.set({ [b]: e.target.checked }));

$("saveGemini").addEventListener("click", async () => {
  const key = $("geminiKey").value.trim();
  await chrome.storage.local.set({ geminiKey: key });
  if (!key) return setMsg("geminiMsg", true, "Key removed.");
  setMsg("geminiMsg", true, "Testing…");
  const r = await chrome.runtime.sendMessage({ type: "test-gemini", key, model: $("explainModel").value.trim() });
  r?.ok ? setMsg("geminiMsg", true, `✓ Works: “${r.text}”`) : setMsg("geminiMsg", false, `✗ ${r?.error}`);
});

chrome.storage.onChanged.addListener((c, area) => { if (area === "sync" && c.siteRules) renderRules(c.siteRules.newValue); });
load();
