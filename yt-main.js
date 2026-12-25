/* Runs in YouTube's own page context (world: MAIN).
 * - Watches the player's caption requests (/api/timedtext) so we can reuse their access token
 *   for the other language's track. YouTube rejects caption requests without that token.
 * - Answers questions about the current video's caption tracks and can switch captions on.
 * Talks to the extension's isolated content script (youtube.js) via window.postMessage. */
(() => {
  if (window.__gtYtMain) return;
  window.__gtYtMain = true;
  const TAG = "__gt_yt__";
  const post = (msg) => window.postMessage({ [TAG]: "main", ...msg }, location.origin);
  const isTimedtext = (u) => typeof u === "string" && u.includes("/api/timedtext");
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return u; } };

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    const p = origFetch.apply(this, arguments);
    if (isTimedtext(url)) {
      p.then((r) => r.clone().text()).then((body) => post({ type: "timedtext", url: abs(url), body })).catch(() => {});
    }
    return p;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__gtUrl = String(url);
    return origOpen.apply(this, arguments);
  };
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    if (isTimedtext(this.__gtUrl)) {
      this.addEventListener("load", () => {
        try {
          let body = "";
          if (this.responseType === "" || this.responseType === "text") body = this.responseText;
          else if (this.responseType === "json") body = JSON.stringify(this.response);
          else if (this.responseType === "arraybuffer") body = new TextDecoder().decode(this.response);
          post({ type: "timedtext", url: abs(this.__gtUrl), body });
        } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };

  const player = () => document.getElementById("movie_player");
  const trackName = (t) => t.name?.simpleText || (t.name?.runs || []).map((r) => r.text).join("") || "";

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.[TAG] !== "iso") return;
    const d = e.data;
    const p = player();
    if (d.type === "get-info") {
      let resp = null;
      try { resp = p?.getPlayerResponse?.(); } catch {}
      if (!resp || resp.videoDetails?.videoId !== d.videoId) {
        const init = window.ytInitialPlayerResponse;
        if (init?.videoDetails?.videoId === d.videoId) resp = init;
      }
      const tracks = resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      post({
        type: "info",
        reqId: d.reqId,
        videoId: resp?.videoDetails?.videoId || null,
        tracks: tracks.map((t) => ({ baseUrl: t.baseUrl, lang: t.languageCode, kind: t.kind || "", name: trackName(t) }))
      });
    } else if (d.type === "enable-captions") {
      try {
        p.loadModule?.("captions");
        const list = p.getOption?.("captions", "tracklist") || [];
        const t = list.find((x) => x.languageCode === d.lang && (x.kind || "") === (d.kind || "")) || list.find((x) => x.languageCode === d.lang);
        p.setOption?.("captions", "track", t || { languageCode: d.lang, ...(d.kind ? { kind: d.kind } : {}) });
        post({ type: "enabled", reqId: d.reqId, ok: true, found: !!t });
      } catch (err) {
        post({ type: "enabled", reqId: d.reqId, ok: false, error: String(err) });
      }
    }
  });
})();
