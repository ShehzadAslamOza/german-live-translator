/* YouTube dual subtitles: German + English stacked on the video.
 * German: the video's German caption track (human-made preferred, else auto-generated).
 * English: the video's English track if it has one, otherwise our own translation of the German lines
 * (same timing). The normal CC button turns the dual subtitles on/off. */
(() => {
  if (window.__gtYtIso) return;
  window.__gtYtIso = true;

  const TAG = "__gt_yt__";
  let settings = { ...GT_DEFAULTS };
  let state = null; // current video
  let seq = 0;
  const waiters = new Map();
  const captures = []; // caption requests made by YouTube's player: {url, body}
  const captureListeners = new Set();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ------------------------------------------------------------------ bridge to yt-main.js
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.[TAG] !== "main") return;
    const d = e.data;
    if (d.type === "timedtext") {
      captures.push({ url: d.url, body: d.body });
      if (captures.length > 30) captures.shift();
      captureListeners.forEach((f) => f(d));
      return;
    }
    const w = waiters.get(d.reqId);
    if (w) { waiters.delete(d.reqId); w(d); }
  });
  function askMain(type, extra = {}, timeout = 3000) {
    return new Promise((resolve) => {
      const reqId = ++seq;
      waiters.set(reqId, resolve);
      window.postMessage({ [TAG]: "iso", type, reqId, ...extra }, location.origin);
      setTimeout(() => { if (waiters.has(reqId)) { waiters.delete(reqId); resolve(null); } }, timeout);
    });
  }

  // ------------------------------------------------------------------ captions data
  const urlParam = (u, k) => { try { return new URL(u, location.origin).searchParams.get(k); } catch { return null; } };

  function pickTrack(tracks, lang, manualOnly = false) {
    const of = tracks.filter((t) => (t.lang || "").toLowerCase().split("-")[0] === lang);
    return of.find((t) => t.kind !== "asr") || (manualOnly ? null : of.find((t) => t.kind === "asr")) || null;
  }

  function parseJson3(body) {
    let j;
    try { j = JSON.parse(body); } catch { return []; }
    const out = [];
    for (const ev of j.events || []) {
      if (!ev.segs) continue;
      const text = ev.segs.map((s) => s.utf8 || "").join("").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const start = ev.tStartMs || 0;
      out.push({ start, end: start + (ev.dDurationMs || 2500), text });
    }
    return out.sort((a, b) => a.start - b.start);
  }

  // Build a request for `track` that carries the player's access token (pot etc.) from a captured request.
  function withPlayerParams(baseUrl, capturedUrl) {
    const b = new URL(baseUrl, location.origin);
    if (capturedUrl) {
      const c = new URL(capturedUrl, location.origin);
      for (const [k, v] of c.searchParams) if (!b.searchParams.has(k) && k !== "tlang") b.searchParams.set(k, v);
    }
    b.searchParams.set("fmt", "json3");
    return b.href;
  }

  async function fetchCues(url) {
    try {
      const r = await fetch(url, { credentials: "include" });
      if (!r.ok) return [];
      return parseJson3(await r.text());
    } catch { return []; }
  }

  // Wait for YouTube's player to make a caption request for this video (switching German captions on if needed).
  function waitForCapture(st) {
    const mine = (c) => urlParam(c.url, "v") === st.vid;
    const existing = [...captures].reverse().find(mine);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const done = (c) => { captureListeners.delete(listener); clearTimeout(timer); resolve(c); };
      const listener = (c) => { if (mine(c)) done(c); };
      captureListeners.add(listener);
      const timer = setTimeout(() => done(null), 10000);
      askMain("enable-captions", { lang: st.de.lang, kind: st.de.kind });
    });
  }

  async function loadTrack(track, st) {
    // 1) Captured response for exactly this track? Use it as is.
    const same = (c) => urlParam(c.url, "v") === st.vid && urlParam(c.url, "lang") === track.lang &&
      (urlParam(c.url, "kind") || "") === (track.kind || "") && !urlParam(c.url, "tlang");
    const hit = [...captures].reverse().find(same);
    if (hit) { const cues = parseJson3(hit.body); if (cues.length) return cues; }
    // 2) Plain request (works when YouTube doesn't require a token).
    let cues = await fetchCues(withPlayerParams(track.baseUrl, null));
    if (cues.length) return cues;
    // 3) Reuse the token from the player's own caption request.
    const cap = await waitForCapture(st);
    if (!cap || st !== state) return [];
    if (same(cap)) { cues = parseJson3(cap.body); if (cues.length) return cues; }
    return fetchCues(withPlayerParams(track.baseUrl, cap.url));
  }

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : r));
      } catch { resolve({ ok: false, error: "Extension reloaded. Refresh the page." }); }
    });
  }

  // Translate German cues ourselves, nearest-to-playhead first.
  async function translateCues(st) {
    st.enCues = st.deCues.map((c) => ({ start: c.start, end: c.end, text: "" }));
    const idx = st.deCues.map((_, i) => i);
    const batches = [];
    let cur = [], chars = 0;
    for (const i of idx) {
      const t = st.deCues[i].text;
      if (cur.length && (cur.length >= 40 || chars + t.length > 4000)) { batches.push(cur); cur = []; chars = 0; }
      cur.push(i);
      chars += t.length;
    }
    if (cur.length) batches.push(cur);
    while (batches.length && st === state) {
      const now = (video()?.currentTime || 0) * 1000;
      batches.sort((a, b) => Math.abs(st.deCues[a[0]].start - now) - Math.abs(st.deCues[b[0]].start - now));
      const batch = batches.shift();
      const r = await send({ type: "translate", texts: batch.map((i) => st.deCues[i].text), source: "de", pageTitle: document.title });
      if (st !== state) return;
      if (!r?.ok) {
        setStatus(`Translation failed: ${r?.error || "unknown error"}. Retrying…`, 5000);
        batches.push(batch);
        await sleep(5000);
        continue;
      }
      batch.forEach((i, j) => { st.enCues[i].text = r.results[j]?.text || ""; });
      st.lastKey = null; // force re-render
    }
  }

  // ------------------------------------------------------------------ overlay
  let wrap = null, deEl = null, enEl = null, statusEl = null, statusTimer = 0, ro = null;
  const player = () => document.getElementById("movie_player");
  const video = () => player()?.querySelector("video");

  function ensureOverlay() {
    const p = player();
    if (!p) return null;
    if (!wrap) {
      wrap = document.createElement("gt-yt-subs");
      wrap.setAttribute("translate", "no");
      statusEl = document.createElement("div");
      statusEl.className = "gt-status";
      deEl = document.createElement("div");
      deEl.className = "gt-line gt-de";
      deEl.lang = "de";
      enEl = document.createElement("div");
      enEl.className = "gt-line gt-en";
      enEl.lang = "en";
      wrap.append(statusEl, deEl, enEl);
      // Clicking subtitle text shouldn't pause the video or go fullscreen (so you can select it and use Explain).
      for (const ev of ["click", "dblclick"]) wrap.addEventListener(ev, (e) => e.stopPropagation());
      ro = new ResizeObserver(() => sizeFont());
    }
    if (wrap.parentElement !== p) {
      p.appendChild(wrap);
      ro.disconnect();
      ro.observe(p);
      sizeFont();
    }
    return wrap;
  }
  function sizeFont() {
    const p = player();
    if (wrap && p) wrap.style.setProperty("--gt-fs", `${Math.max(13, Math.min(36, p.clientHeight * 0.042))}px`);
  }
  function setStatus(text, ms = 4000) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.hidden = !text;
    clearTimeout(statusTimer);
    if (text && ms) statusTimer = setTimeout(() => { statusEl.hidden = true; }, ms);
  }

  function ccOn() {
    const b = document.querySelector("#movie_player .ytp-subtitles-button");
    return !b || b.getAttribute("aria-pressed") === "true";
  }

  function activeText(cues, t) {
    if (!cues?.length) return "";
    let lo = 0, hi = cues.length - 1, last = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (cues[m].start <= t) { last = m; lo = m + 1; } else hi = m - 1; }
    const act = [];
    for (let i = last; i >= 0 && i > last - 8; i--) if (cues[i].end > t && cues[i].text) act.unshift(cues[i].text);
    return act.slice(-2).join(" ");
  }

  function tick() {
    const st = state;
    if (!st) return;
    st.raf = requestAnimationFrame(tick);
    const v = video();
    if (!v || !ensureOverlay()) return;
    const show = st.ready && ccOn() && settings.youtubeDual;
    player().classList.toggle("gt-dual-active", show);
    wrap.hidden = !show && statusEl.hidden;
    if (!show) { deEl.textContent = enEl.textContent = ""; st.lastKey = null; return; }
    const t = v.currentTime * 1000;
    const de = activeText(st.deCues, t);
    const en = activeText(st.enCues, t) || (de && st.enSource === "translated" ? "…" : "");
    const key = de + "\u0000" + en;
    if (key === st.lastKey) return;
    st.lastKey = key;
    deEl.textContent = de;
    enEl.textContent = en;
  }

  // ------------------------------------------------------------------ per video
  function teardown() {
    if (state?.raf) cancelAnimationFrame(state.raf);
    state = null;
    player()?.classList.remove("gt-dual-active");
    if (wrap) { deEl.textContent = enEl.textContent = ""; setStatus(""); wrap.hidden = true; }
  }

  async function setup() {
    teardown();
    if (!settings.youtubeDual || location.pathname !== "/watch") return;
    const vid = new URLSearchParams(location.search).get("v");
    if (!vid) return;
    const st = (state = { vid, ready: false, deCues: [], enCues: [], enSource: null, lastKey: null, raf: 0 });

    let info = null;
    for (let i = 0; i < 30 && st === state; i++) {
      info = await askMain("get-info", { videoId: vid }, 1500);
      if (info?.videoId === vid) break;
      await sleep(500);
    }
    if (st !== state || info?.videoId !== vid) return;

    st.de = pickTrack(info.tracks, "de");
    if (!st.de) return; // no German captions: nothing to do
    st.en = pickTrack(info.tracks, "en", true);
    ensureOverlay();
    st.raf = requestAnimationFrame(tick);
    setStatus("Loading German + English subtitles…", 0);

    st.deCues = await loadTrack(st.de, st);
    if (st !== state) return;
    if (!st.deCues.length) { setStatus("Couldn't load the German subtitles for this video.", 6000); return; }
    // Make sure YouTube's own captions are on, so the CC button controls our dual subtitles.
    if (!ccOn()) await askMain("enable-captions", { lang: st.de.lang, kind: st.de.kind });

    if (st.en && settings.youtubeNativeEnglish) {
      st.enCues = await loadTrack(st.en, st);
      if (st !== state) return;
      if (st.enCues.length) st.enSource = "youtube";
    }
    st.ready = true;
    const deLabel = st.de.kind === "asr" ? "German (auto-generated)" : "German";
    if (st.enSource === "youtube") {
      setStatus(`${deLabel} + English subtitles from YouTube · CC to turn off`);
    } else {
      st.enSource = "translated";
      setStatus(`${deLabel} + English (translated by the extension) · CC to turn off`);
      translateCues(st);
    }
  }

  // ------------------------------------------------------------------ boot
  document.addEventListener("yt-navigate-finish", () => setup());
  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== "sync") return;
    for (const k of Object.keys(c)) settings[k] = c[k].newValue ?? GT_DEFAULTS[k];
    if (c.youtubeDual || c.youtubeNativeEnglish || (c.engine && state?.enSource === "translated")) setup();
  });
  (async () => {
    try { settings = await chrome.storage.sync.get(GT_DEFAULTS); } catch {}
    setup();
  })();
})();
