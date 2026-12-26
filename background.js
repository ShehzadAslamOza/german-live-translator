importScripts("defaults.js");

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";

async function getSettings() {
  const [sync, local] = await Promise.all([
    chrome.storage.sync.get(GT_DEFAULTS),
    chrome.storage.local.get(GT_SECRET_DEFAULTS)
  ]);
  const s = { ...sync, ...local };
  if (!GT_ENGINES.includes(s.engine)) s.engine = "google"; // older versions had paid engines
  return s;
}

// ---------------------------------------------------------------- cache
const cache = new Map(); // `${engine}|${source}>${target}|${text}` -> {text, lang}
const CACHE_MAX = 20000;
function cachePut(k, v) {
  cache.set(k, v);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

// ---------------------------------------------------------------- Google (free, no key)
async function googleTranslate(texts, source = "auto", target = "en") {
  const body = new URLSearchParams();
  texts.forEach((t) => body.append("q", t));
  const res = await fetch(`https://translate.googleapis.com/translate_a/t?client=gtx&sl=${source}&tl=${target}`, {
    method: "POST",
    body
  });
  if (!res.ok) throw new Error(`Google Translate HTTP ${res.status}${res.status === 429 ? " (rate limited, try again in a minute)" : ""}`);
  // Shapes: auto -> [[text, lang], ...]; fixed source -> [text, ...]
  let data = await res.json();
  if (!Array.isArray(data)) data = [data];
  if (source === "auto" && texts.length === 1 && typeof data[0] === "string") data = [data];
  return data.map((d) => (Array.isArray(d) ? { text: d[0], lang: d[1] ?? null } : { text: String(d), lang: null }));
}

// ---------------------------------------------------------------- Gemini (free tier key from Google AI Studio)
async function geminiError(res) {
  let detail = "";
  try { detail = (await res.json()).error?.message || ""; } catch {}
  if (res.status === 429) return new Error("Gemini free-tier limit reached. Wait a minute and try again.");
  if (res.status === 400 && /api key/i.test(detail)) return new Error("Gemini API key is invalid. Check it in the extension settings.");
  if (res.status === 403) return new Error(`Gemini refused the key (403). ${detail}`.trim());
  if (res.status === 404) return new Error(`Gemini model not found. Pick another model in settings. ${detail}`.trim());
  return new Error(`Gemini HTTP ${res.status}: ${detail.slice(0, 200)}`);
}

async function geminiFetch(model, method, body, key, signal) {
  if (!key) throw new Error("Add a free Gemini API key in the extension settings.");
  const url = `${GEMINI_BASE}${encodeURIComponent(model.trim())}:${method}${method === "streamGenerateContent" ? "?alt=sse" : ""}`;
  const go = (b) => fetch(url, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", "x-goog-api-key": key.trim() },
    body: JSON.stringify(b)
  });
  let res = await go(body);
  if (res.status === 400 && body.generationConfig?.thinkingConfig) {
    // Some models don't accept a thinking level. Retry without it.
    const b2 = structuredClone(body);
    delete b2.generationConfig.thinkingConfig;
    res = await go(b2);
  }
  if (!res.ok) throw await geminiError(res);
  return res;
}

function geminiText(data) {
  if (data.promptFeedback?.blockReason) throw new Error(`Gemini blocked the request (${data.promptFeedback.blockReason}).`);
  const c = data.candidates?.[0];
  const text = (c?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join("");
  if (!text && c?.finishReason && c.finishReason !== "STOP") throw new Error(`Gemini stopped early (${c.finishReason}).`);
  return text;
}

const LANG_NAME = { de: "German", en: "English" };
const translateSystem = (from, to) => `You are a professional ${from}-to-${to} translator for web pages.
You receive a JSON object with the page title and an ordered list of text fragments taken from one page (labels, buttons, headings, sentences).
Translate every ${from} fragment into natural, idiomatic ${to} that fits the page's context, using neighbouring fragments to resolve ambiguity. Render idioms by meaning, not word for word.${to === "German" ? " Use the polite Sie form unless the page clearly addresses the reader informally." : ""}
Leave fragments that are already ${to}, plus names, brands, code, numbers and URLs, unchanged.
Some fragments contain numbered markers like <a0>…</a0>, which wrap words that are bold or linked on the page. Keep every marker exactly once, in ascending order (a0 before a1…), wrapped around the ${to} words that correspond to the ${from} words it wrapped; keep &amp; &lt; &gt; escapes as they are.
Return exactly one output per input fragment, in the same order. Never merge, split, drop, or annotate fragments.
Respond only with JSON of the form {"translations": ["...", "..."]}.`;

async function geminiTranslate(texts, settings, pageTitle, target = "en") {
  const from = target === "de" ? "English" : "German";
  const res = await geminiFetch(settings.translateModel || GT_DEFAULTS.translateModel, "generateContent", {
    systemInstruction: { parts: [{ text: translateSystem(from, LANG_NAME[target]) }] },
    contents: [{ role: "user", parts: [{ text: JSON.stringify({ page_title: pageTitle || "", fragments: texts }) }] }],
    generationConfig: { responseMimeType: "application/json", thinkingConfig: { thinkingLevel: "LOW" } }
  }, settings.geminiKey);
  const raw = geminiText(await res.json());
  let out;
  try { out = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, "")).translations; } catch { throw new Error("Gemini returned unreadable JSON."); }
  if (!Array.isArray(out) || out.length !== texts.length) throw new Error("Gemini returned a mismatched number of translations.");
  return out.map((t) => ({ text: String(t), lang: null }));
}

// ---------------------------------------------------------------- translate dispatcher
async function translate(texts, { force = false, pageTitle = "", source = "auto", target = "en" } = {}) {
  const settings = await getSettings();
  const engine = settings.engine;
  target = target === "de" ? "de" : "en";
  source = (source === "de" || source === "en") && source !== target ? source : "auto";
  const key = (t) => `${engine}|${source}>${target}|${t}`;
  const results = new Array(texts.length);
  const missing = [];
  texts.forEach((t, i) => {
    const hit = cache.get(key(t));
    if (hit && !force) results[i] = hit; else missing.push(i);
  });
  if (missing.length) {
    const toSend = missing.map((i) => texts[i]);
    const got = engine === "gemini" ? await geminiTranslate(toSend, settings, pageTitle, target) : await googleTranslate(toSend, source, target);
    missing.forEach((idx, j) => {
      results[idx] = got[j];
      cachePut(key(texts[idx]), got[j]);
    });
  }
  return results;
}

// ---------------------------------------------------------------- explain + chat (streaming, Gemini)
const EXPLAIN_SYSTEM = `You help an English speaker understand German text they found on a web page.
When given a German passage, start with an accurate, natural English translation (in bold), then explain whatever a reader would need: idioms and figurative meaning, tone and formality (du/Sie), cultural or legal/bureaucratic context, ambiguous words, and notable grammar. Point out where a machine translation is misleading.
Be concise and concrete; use short bullet points. Answer follow-up questions directly. Use simple Markdown (bold, bullets, \`code\`), no tables.`;

const EXPLAIN_SYSTEM_EN_DE = `You help an English speaker who is learning German. They give you English text from a web page, often with a machine translation into German.
Start with an accurate, natural German translation (in bold), then explain what a learner would need: word choice and alternatives, gender and case of key nouns, verb forms and word order, separable verbs, formality (du/Sie), and phrases that don't translate word for word. Point out where the machine translation is wrong or unnatural.
Be concise and concrete; use short bullet points. Answer follow-up questions directly. Use simple Markdown (bold, bullets, \`code\`), no tables.`;

async function streamExplain(port, payload, abort) {
  const settings = await getSettings();
  const res = await geminiFetch(settings.explainModel || GT_DEFAULTS.explainModel, "streamGenerateContent", {
    systemInstruction: { parts: [{ text: payload.direction === "en-de" ? EXPLAIN_SYSTEM_EN_DE : EXPLAIN_SYSTEM }] },
    contents: payload.messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
    generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } }
  }, settings.geminiKey, abort.signal);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      let ev;
      try { ev = JSON.parse(line.slice(5)); } catch { continue; }
      if (ev.error) throw new Error(ev.error.message || "Gemini stream error");
      const text = geminiText(ev);
      if (text) port.postMessage({ type: "delta", text });
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "explain") return;
  const abort = new AbortController();
  port.onDisconnect.addListener(() => abort.abort());
  port.onMessage.addListener(async (payload) => {
    try {
      await streamExplain(port, payload, abort);
      port.postMessage({ type: "done" });
    } catch (e) {
      if (!abort.signal.aborted) port.postMessage({ type: "error", error: e.message });
    }
  });
});

// ---------------------------------------------------------------- messages
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "translate") {
    translate(msg.texts, { force: msg.force, pageTitle: msg.pageTitle, source: msg.source, target: msg.target })
      .then((results) => sendResponse({ ok: true, results }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === "status" && sender.tab) {
    chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: "#2b6cb0" });
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: msg.active ? "ON" : "" });
    return;
  }
  if (msg.type === "broadcast-active" && sender.tab) {
    chrome.tabs.sendMessage(sender.tab.id, { type: "set-active", active: msg.active }).catch(() => {});
    return;
  }
  if (msg.type === "open-options") {
    chrome.runtime.openOptionsPage();
    return;
  }
  if (msg.type === "test-gemini") {
    (async () => {
      const res = await geminiFetch(msg.model || GT_DEFAULTS.explainModel, "generateContent", {
        contents: [{ role: "user", parts: [{ text: "Translate to English, reply with the translation only: Das Leben ist kein Ponyhof." }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } }
      }, msg.key);
      return geminiText(await res.json()).trim();
    })()
      .then((text) => sendResponse({ ok: true, text }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});

// ---------------------------------------------------------------- menus & shortcuts
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "gt-explain", title: "Translate & explain “%s”", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "gt-toggle", title: "Start / stop translating this tab", contexts: ["page"] });
  });
  // Clean up keys from the earlier paid-engine version.
  chrome.storage.local.remove(["claudeKey", "deeplKey"]);
  chrome.storage.sync.remove(["claudeModel"]);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === "gt-explain") {
    chrome.tabs.sendMessage(tab.id, { type: "explain-selection" }, { frameId: info.frameId ?? 0 }).catch(() => {});
  } else if (info.menuItemId === "gt-toggle") {
    chrome.tabs.sendMessage(tab.id, { type: "toggle" }, { frameId: 0 }).catch(() => {});
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  if (command === "toggle-translation") {
    chrome.tabs.sendMessage(tab.id, { type: "toggle" }, { frameId: 0 }).catch(() => {});
  } else if (command === "explain-selection") {
    chrome.tabs.sendMessage(tab.id, { type: "explain-selection" }).catch(() => {});
  }
});
