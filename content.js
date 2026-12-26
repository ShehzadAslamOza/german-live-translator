/* DE→EN Live Translator: content script.
 * Watches the page (MutationObserver, incl. open shadow roots), finds German text nodes and attributes,
 * translates them in batches via the background worker, and swaps the text in place (originals are kept,
 * so everything can be reverted). Also provides hover/click-to-see-original and the selection "Explain" bubble + Gemini chat panel. */
(() => {
  if (window.__gtLoaded) return;
  window.__gtLoaded = true;

  const IS_TOP = window === window.top;

  // ------------------------------------------------------------------ state
  let settings = { ...GT_DEFAULTS };
  let active = false;
  let pageSrc = false; // page is mainly in the source language
  const LANG_NAME = { de: "German", en: "English" };
  let SRC = "de", TGT = "en"; // translation direction (settings.direction)
  function setDirection() {
    [SRC, TGT] = settings.direction === "en-de" ? ["en", "de"] : ["de", "en"];
  }
  let lastError = null;

  let textRecs = new WeakMap(); // Text -> {orig, trans}
  let attrRecs = new WeakMap(); // Element -> {attr: {orig, trans}}
  let doneText = new WeakMap(); // Text -> value already handled
  let doneAttr = new WeakMap(); // Element -> {attr: value already handled}
  const translatedText = new Set();
  const translatedAttrEls = new Set();
  const localCache = new Map(); // normalised source -> translation | null (null = keep as is)
  let observedRoots = new WeakSet();
  let queue = [];
  const pending = new Map(); // Element -> items waiting to scroll into view (lazy mode)

  // ------------------------------------------------------------------ language heuristics
  const DE_WORDS = new Set(("der die das den dem des ein eine einen einem einer eines und oder aber nicht ist sind waren wird " +
    "werden wurde wurden haben hatte ich du er sie es wir ihr mich mir dich dir sich uns euch auf aus bei mit nach von vor " +
    "zu zum zur für über unter durch gegen ohne um bis seit auch noch nur schon sehr mehr hier dort jetzt heute dann wenn weil " +
    "dass ob wie wo wer warum welche welcher welches dieser diese dieses jede jeder jedes kein keine keinen ihre ihren ihrem " +
    "unser unsere mein meine dein deine sein seine ja nein bitte danke weiter zurück alle alles neu neue neuen können kann " +
    "muss müssen soll sollen darf möchten sowie oder sich gibt mehr wird nicht").split(" "));
  const EN_WORDS = new Set(("the and of to is are was were be been for with on at by from this that these those it its you your " +
    "we our they their he she his her not or but if then than as will would can could should have has had do does did what " +
    "which who when where why how all any more most other some such only just about into over after before here there out up " +
    "new my me get more please").split(" "));

  const norm = (s) => s.replace(/\s+/g, " ").trim();
  const hasLetter = (s) => /\p{L}/u.test(s);

  function classify(text) {
    const words = text.toLowerCase().match(/\p{L}+/gu) || [];
    let de = /[äöüß]/i.test(text) ? 2 : 0;
    let en = 0;
    for (const w of words) {
      if (DE_WORDS.has(w)) de++;
      if (EN_WORDS.has(w)) en++;
      if (w.length > 6 && /(ung|keit|heit|lich|schaft|ieren|isch|chen)$/.test(w)) de += 0.5;
    }
    return de > en ? "de" : en > de ? "en" : "unknown";
  }

  async function detectPageLanguage() {
    const want = SRC;
    if ((document.documentElement.lang || "").toLowerCase().startsWith(want)) return (pageSrc = true);
    const sample = (document.body?.innerText || "").slice(0, 6000);
    let yes = false;
    try {
      const r = await chrome.i18n.detectLanguage(sample);
      yes = !!r?.languages?.some((l) => l.language === want && l.percentage >= 25);
    } catch {}
    if (!yes) {
      let d = 0, e = 0;
      for (const w of sample.toLowerCase().match(/\p{L}+/gu) || []) {
        if (DE_WORDS.has(w)) d++;
        if (EN_WORDS.has(w)) e++;
      }
      yes = want === "de" ? d > 15 && d > e : e > 15 && e > d;
    }
    if (want !== SRC) return false; // direction changed meanwhile
    return (pageSrc = yes);
  }

  function topHost() {
    if (IS_TOP) return location.hostname;
    try {
      const ao = location.ancestorOrigins;
      if (ao && ao.length) return new URL(ao[ao.length - 1]).hostname;
    } catch {}
    return location.hostname;
  }

  function shouldAutoStart() {
    const rule = settings.siteRules?.[topHost()];
    if (rule === "always") return true;
    if (rule === "never") return false;
    return !!settings.enabled;
  }

  // ------------------------------------------------------------------ messaging helper
  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(r);
        });
      } catch {
        resolve({ ok: false, error: "The extension was reloaded. Refresh this page." });
      }
    });
  }

  // ------------------------------------------------------------------ what to skip
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "CODE", "PRE", "KBD", "SAMP", "VAR", "TEMPLATE",
    "IFRAME", "CANVAS", "OBJECT", "EMBED", "svg", "SVG", "math", "MATH", "GT-TRANSLATOR-UI", "GT-YT-SUBS"]);
  const NO_LAZY = new Set(["TITLE", "OPTION", "OPTGROUP"]);
  // Inline elements that can sit inside a sentence. Text split by these is translated as one sentence.
  const INLINE = new Set(["A", "ABBR", "B", "BDI", "BDO", "BIG", "CITE", "DATA", "DEL", "DFN", "EM", "FONT", "I", "INS",
    "LABEL", "MARK", "NOBR", "Q", "S", "SMALL", "SPAN", "STRONG", "SUB", "SUP", "TIME", "TT", "U"]);
  const FIXED_INLINE = new Set(["CODE", "KBD", "SAMP", "VAR"]); // sent as markers, never rewritten
  const STYLE_CHECK = new Set(["SPAN", "A", "LABEL", "FONT"]); // often restyled as blocks
  const isInline = (el) => INLINE.has(el.tagName) && (!STYLE_CHECK.has(el.tagName) || /^inline|^contents/.test(getComputedStyle(el).display));
  const BUTTON_INPUTS = new Set(["submit", "button", "reset"]);

  function skipElement(el) {
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.isContentEditable) return true;
    // YouTube's own captions are hidden while our dual subtitles show; don't spend translations on them.
    if (el.classList?.contains("ytp-caption-window-container") && el.closest(".gt-dual-active")) return true;
    if (settings.respectNoTranslate && (el.getAttribute("translate") === "no" || el.classList?.contains("notranslate"))) return true;
    return false;
  }
  function ancestorSkipped(el) {
    while (el) {
      if (el.nodeType === 1 && skipElement(el)) return true;
      el = el.parentElement || (el.parentNode instanceof ShadowRoot ? el.parentNode.host : null);
    }
    return false;
  }
  function attrsFor(el) {
    const out = [];
    if (el.hasAttribute("title")) out.push("title");
    if (el.hasAttribute("placeholder")) out.push("placeholder");
    if (el.tagName === "IMG" && el.hasAttribute("alt")) out.push("alt");
    if (el.tagName === "INPUT" && BUTTON_INPUTS.has((el.type || "").toLowerCase()) && el.hasAttribute("value")) out.push("value");
    return out;
  }

  // ------------------------------------------------------------------ item helpers (text node or element attribute)
  const getValue = (it) => (it.attr ? it.node.getAttribute(it.attr) : it.node.nodeValue);
  function isDone(it, v) {
    if (!it.attr) return doneText.get(it.node) === v;
    return doneAttr.get(it.node)?.[it.attr] === v;
  }
  function markDone(it, v) {
    if (!it.attr) doneText.set(it.node, v);
    else {
      const m = doneAttr.get(it.node) || {};
      m[it.attr] = v;
      doneAttr.set(it.node, m);
    }
  }

  // ------------------------------------------------------------------ scanning
  function scan(root) {
    if (!active || !root) return;
    if (root.nodeType === 3) return considerText(root);
    if (root.nodeType === 1) {
      if (skipElement(root)) return;
      considerElement(root);
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.nodeType === 1 && skipElement(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
    });
    let n;
    while ((n = walker.nextNode())) {
      if (n.nodeType === 3) considerText(n);
      else considerElement(n);
    }
  }

  function considerElement(el) {
    const sr = el.shadowRoot;
    if (sr && !observedRoots.has(sr)) {
      observeRoot(sr);
      scan(sr);
    }
    if (settings.translateAttributes) for (const a of attrsFor(el)) consider({ node: el, attr: a }, el);
  }

  function considerText(node) {
    const v = node.nodeValue;
    if (!v || v.length < 2 || doneText.get(node) === v) return;
    if (!hasLetter(v)) return;
    consider({ node }, node.parentElement);
  }

  function consider(item, anchorEl) {
    const v = getValue(item);
    if (v == null || isDone(item, v)) return;
    if (settings.lazy && anchorEl && !NO_LAZY.has(anchorEl.tagName) && !anchorEl.closest?.("head")) {
      let list = pending.get(anchorEl);
      if (!list) {
        pending.set(anchorEl, (list = []));
        io.observe(anchorEl);
      }
      list.push(item);
    } else {
      queue.push(item);
      scheduleFlush();
    }
  }

  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const list = pending.get(e.target);
        pending.delete(e.target);
        io.unobserve(e.target);
        if (list) queue.push(...list);
      }
      scheduleFlush();
    },
    { rootMargin: "700px 0px 700px 0px" }
  );

  // ------------------------------------------------------------------ live watching
  const mo = new MutationObserver((muts) => {
    if (!active) return;
    for (const m of muts) {
      if (m.type === "childList") {
        for (const n of m.addedNodes) {
          if (n.nodeType === 3) {
            if (n.parentElement && !ancestorSkipped(n.parentElement)) considerText(n);
          } else if (n.nodeType === 1 && n.tagName !== "GT-TRANSLATOR-UI") {
            if (!ancestorSkipped(n.parentElement || (n.parentNode instanceof ShadowRoot ? n.parentNode.host : null))) scan(n);
          }
        }
      } else if (m.type === "characterData") {
        const n = m.target;
        const rec = textRecs.get(n);
        if (rec && (n.nodeValue === rec.trans || (pinned.has(n) && n.nodeValue === rec.orig))) continue; // our own write
        if (n.parentElement && !ancestorSkipped(n.parentElement)) considerText(n);
      } else if (m.type === "attributes" && settings.translateAttributes) {
        const el = m.target;
        const r = attrRecs.get(el)?.[m.attributeName];
        if (r && el.getAttribute(m.attributeName) === r.trans) continue;
        if (attrsFor(el).includes(m.attributeName) && !ancestorSkipped(el)) consider({ node: el, attr: m.attributeName }, el);
      }
    }
  });

  function observeRoot(root) {
    observedRoots.add(root);
    mo.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["title", "placeholder", "alt", "value"]
    });
  }

  // ------------------------------------------------------------------ translating
  let flushTimer = null;
  let retryTimer = null;
  function scheduleFlush() {
    if (!flushTimer) flushTimer = setTimeout(flush, 150);
  }

  async function pool(items, n, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    }));
  }

  function makeBatches(keys) {
    const gem = settings.engine === "gemini";
    const maxItems = gem ? 100 : 40, maxChars = gem ? 9000 : 4500;
    const batches = [];
    let cur = [], chars = 0;
    for (const c of keys) {
      if (cur.length && (cur.length >= maxItems || chars + c.length > maxChars)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(c);
      chars += c.length;
    }
    if (cur.length) batches.push(cur);
    return batches;
  }

  async function flush() {
    flushTimer = null;
    if (!active) return void (queue = []);
    const items = queue;
    queue = [];
    const groups = new Map(); // normalised text -> items (single fragments)
    const unitGroups = new Map(); // marked-up sentence source -> units
    const blocks = new Map(); // block element -> "unit" | "no" (for this flush)

    for (const it of items) {
      if (!it.node.isConnected) continue;
      const v = getValue(it);
      if (v == null || isDone(it, v)) continue;
      const core = norm(v);
      if (core.length < 2 || !hasLetter(core)) { markDone(it, v); continue; }

      if (!it.attr) {
        const u = buildUnit(it.node, blocks);
        if (u === "handled") continue;
        if (u) {
          if (localCache.has(u.source)) { if (!applyUnit(u, localCache.get(u.source))) fallbackUnit(u); continue; }
          const lang = classify(u.plain);
          if (lang === TGT) { u.entries.forEach((e) => e.node && markDone({ node: e.node }, e.node.nodeValue)); continue; }
          if (lang === "unknown" && !pageSrc) continue;
          if (!unitGroups.has(u.source)) unitGroups.set(u.source, []);
          unitGroups.get(u.source).push(u);
          continue;
        }
      }

      if (localCache.has(core)) { apply(it, v, localCache.get(core)); continue; }
      const lang = classify(core);
      if (lang === TGT) { markDone(it, v); continue; }
      if (lang === "unknown" && !pageSrc) continue; // not marked done: reconsidered if the page turns out German
      if (!groups.has(core)) groups.set(core, []);
      groups.get(core).push(it);
    }
    if (!groups.size && !unitGroups.size) return updateStatus();

    const jobs = [
      ...makeBatches(unitGroups.keys()).map((b) => ({ batch: b, markup: true })),
      ...makeBatches(groups.keys()).map((b) => ({ batch: b, markup: false }))
    ];

    await pool(jobs, settings.engine === "gemini" ? 1 : 3, async ({ batch, markup }) => {
      if (!active) return;
      const resp = await send({ type: "translate", texts: batch, markup, source: pageSrc ? SRC : "auto", target: TGT, pageTitle: document.title });
      if (!active) return;
      if (!resp?.ok) {
        lastError = resp?.error || "Translation failed";
        // Try these again later.
        if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = null; if (active) scan(document.documentElement); }, 15000);
        return;
      }
      lastError = null;
      resp.results.forEach((r, i) => {
        const c = batch[i];
        if (markup) {
          const plainOut = r?.text ? norm(r.text.replace(/<\/?a\d+>/g, "")) : "";
          const same = !r || !r.text || (r.lang && r.lang.startsWith(TGT)) || plainOut === unitGroups.get(c)[0].plain;
          localCache.set(c, same ? null : r.text);
          for (const u of unitGroups.get(c)) if (unitIntact(u) && !applyUnit(u, localCache.get(c))) fallbackUnit(u);
        } else {
          const same = !r || !r.text || (r.lang && r.lang.startsWith(TGT)) || norm(r.text) === c;
          localCache.set(c, same ? null : r.text);
          for (const it of groups.get(c)) {
            const v = getValue(it);
            if (v != null && norm(v) === c && it.node.isConnected) apply(it, v, localCache.get(c));
          }
        }
      });
    });
    updateStatus();
  }

  function setText(node, orig, nv) {
    textRecs.set(node, { orig, trans: nv });
    pinned.delete(node);
    if (node.nodeValue !== nv) node.nodeValue = nv;
    translatedText.add(node);
    addHighlight(node);
    doneText.set(node, nv);
  }

  function apply(it, v, trans) {
    if (trans == null) return markDone(it, v);
    const lead = v.match(/^\s*/)[0];
    const trail = v.match(/\s*$/)[0];
    const nv = lead + trans.trim() + trail;
    if (it.attr) {
      const m = attrRecs.get(it.node) || {};
      m[it.attr] = { orig: v, trans: nv };
      attrRecs.set(it.node, m);
      it.node.setAttribute(it.attr, nv);
      translatedAttrEls.add(it.node);
      markDone(it, nv);
    } else {
      setText(it.node, v, nv);
    }
  }

  // ------------------------------------------------------------------ sentence units
  // A "unit" is a block (p, li, div…) whose text is split across inline elements, e.g.
  //   "Bitte füllen Sie das Formular <b>vollständig</b> aus."
  // It is sent as one sentence with numbered markers: "… Formular <a0>vollständig</a0> aus."
  // and the translated pieces are written back into the same text nodes, so links, bold etc. survive.
  const noUnitBlocks = new WeakSet(); // blocks whose markers didn't survive translation: use fragments
  const escXml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

  function buildUnit(node, blocks) {
    let block = node.parentElement;
    while (block && isInline(block)) block = block.parentElement;
    if (!block || block === document.documentElement || block === document.body || noUnitBlocks.has(block)) return null;
    const state = blocks.get(block);
    if (state === "unit") return "handled";
    if (state === "no") return null;

    let ok = true;
    const seq = []; // text nodes and separators, in order
    const w = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 3) return NodeFilter.FILTER_ACCEPT;
        if (!skipElement(n) && isInline(n)) return NodeFilter.FILTER_SKIP; // look inside
        if (FIXED_INLINE.has(n.tagName)) { seq.push({ fixed: n }); return NodeFilter.FILTER_REJECT; } // inline code: keep as is
        if (/\S/.test(n.textContent || "")) ok = false; // nested block with text
        seq.push(null); // <br>, <img>…: separator
        return NodeFilter.FILTER_REJECT;
      }
    });
    let n;
    while (ok && (n = w.nextNode())) seq.push(n);
    if (!ok) { blocks.set(block, "no"); return null; }

    const entries = [];
    let total = 0, meaningful = 0, tagCount = 0, bareInSlot = false;
    for (const t of seq) {
      if (t === null) continue;
      if (t.fixed) {
        bareInSlot = false;
        entries.push({ fixed: true, orig: t.fixed.textContent, bare: false, tag: tagCount++ });
        continue;
      }
      const rec = textRecs.get(t);
      const orig = rec && t.nodeValue === rec.trans ? rec.orig : t.nodeValue;
      const blank = !/\S/.test(orig);
      const bare = t.parentElement === block;
      if (!bare && blank) continue; // whitespace inside an inline element: leave alone
      if (bare) {
        if (bareInSlot) { blocks.set(block, "no"); return null; } // two bare runs with no marker between
        bareInSlot = true;
        entries.push({ node: t, orig, bare: true, slot: tagCount });
      } else {
        bareInSlot = false;
        entries.push({ node: t, orig, bare: false, tag: tagCount++ });
      }
      if (!blank) meaningful++; // (fixed entries never count)
      total += orig.length;
    }
    if (meaningful < 2 || tagCount === 0 || entries.length > 60 || total > 3000) { blocks.set(block, "no"); return null; }

    const source = entries
      .map((e) => { const t = escXml(e.orig.replace(/\s+/g, " ")); return e.bare ? t : `<a${e.tag}>${t}</a${e.tag}>`; })
      .join("").trim();
    blocks.set(block, "unit");
    return { block, entries, tagCount, source, plain: norm(entries.map((e) => e.orig).join("")) };
  }

  function unitIntact(u) {
    return u.entries.every((e) => {
      if (e.fixed) return true;
      if (!e.node.isConnected) return false;
      const rec = textRecs.get(e.node);
      return e.node.nodeValue === e.orig || (rec && e.node.nodeValue === rec.trans && rec.orig === e.orig);
    });
  }

  function parseMarked(out, tagCount) {
    const re = /<(\/?)a(\d+)>/g;
    const slots = [""], tags = new Array(tagCount);
    let pos = 0, open = -1, expect = 0, m;
    while ((m = re.exec(out))) {
      const chunk = out.slice(pos, m.index);
      pos = re.lastIndex;
      const idx = +m[2];
      if (!m[1]) {
        if (open !== -1 || idx !== expect) return null;
        slots[slots.length - 1] += chunk;
        open = idx;
      } else {
        if (open !== idx) return null;
        tags[idx] = chunk;
        open = -1;
        expect++;
        slots.push("");
      }
    }
    if (open !== -1 || expect !== tagCount) return null;
    slots[slots.length - 1] += out.slice(pos);
    return { slots: slots.map(unesc), tags: tags.map(unesc) };
  }

  function applyUnit(u, out) {
    if (out == null) {
      u.entries.forEach((e) => e.node && markDone({ node: e.node }, e.node.nodeValue));
      return true;
    }
    const p = parseMarked(out, u.tagCount);
    if (!p) return false;
    const val = new Map();
    for (const e of u.entries) if (!e.bare) val.set(e, p.tags[e.tag]);
    p.slots.forEach((text, s) => {
      const bare = u.entries.find((e) => e.bare && e.slot === s);
      if (bare) return void val.set(bare, text);
      if (!/\S/.test(text)) return;
      // Text landed where the page has no plain text node: attach it to a neighbouring marked piece.
      const prev = u.entries.find((e) => !e.bare && !e.fixed && e.tag === s - 1);
      const next = u.entries.find((e) => !e.bare && !e.fixed && e.tag === s);
      if (prev) val.set(prev, val.get(prev) + text.trimEnd() + " ");
      else if (next) val.set(next, text.trimStart() + val.get(next));
    });
    // Spacing inside the sentence comes from the translation; only the outer whitespace (trimmed off
    // before sending) is restored. Capitalise the start if the word that used to begin the sentence moved.
    const live = u.entries.filter((e) => !e.fixed);
    let capitalised = !/^\p{Lu}/u.test(u.plain);
    for (const e of u.entries) {
      if (e.fixed) { if (/\S/.test(e.orig)) capitalised = true; continue; }
      let v = val.get(e) ?? "";
      if (!/\S/.test(v) && !/\S/.test(e.orig)) v = e.orig; // keep spacing nodes as they were
      if (e === live[0]) v = e.orig.match(/^\s*/)[0] + v.trimStart();
      if (e === live[live.length - 1]) v = v.trimEnd() + e.orig.match(/\s*$/)[0];
      if (!capitalised && /\S/.test(v)) {
        v = v.replace(/^(\P{L}*)(\p{Ll})/u, (_, a, c) => a + c.toUpperCase());
        capitalised = true;
      }
      if (v === e.orig) { doneText.set(e.node, v); continue; }
      setText(e.node, e.orig, v);
    }
    return true;
  }

  function fallbackUnit(u) {
    // Markers got lost or reordered: translate this block fragment by fragment instead.
    noUnitBlocks.add(u.block);
    for (const e of u.entries) if (e.node?.isConnected) queue.push({ node: e.node });
    scheduleFlush();
  }

  // ------------------------------------------------------------------ highlight (CSS Custom Highlight API: no DOM changes)
  const HL_OK = typeof CSS !== "undefined" && CSS.highlights && typeof Highlight === "function";
  const hl = HL_OK ? new Highlight() : null;      // translated text
  const origHl = HL_OK ? new Highlight() : null;  // lines clicked back to German
  let ranges = new WeakMap();
  let pinned = new WeakSet(); // text nodes currently showing their original German
  function addHighlight(node, which = hl) {
    if (!hl) return;
    const old = ranges.get(node);
    if (old) { hl.delete(old); origHl.delete(old); }
    const r = new Range();
    r.selectNodeContents(node);
    which.add(r);
    ranges.set(node, r);
  }
  function syncHighlight() {
    if (!HL_OK) return;
    if (active && settings.highlight) CSS.highlights.set("gt-translated", hl);
    else CSS.highlights.delete("gt-translated");
    if (active) CSS.highlights.set("gt-original", origHl);
    else CSS.highlights.delete("gt-original");
  }

  // ------------------------------------------------------------------ start / stop
  async function start() {
    if (active) return;
    active = true;
    observedRoots = new WeakSet();
    if (!pageSrc) await detectPageLanguage();
    if (!active) return;
    observeRoot(document);
    scan(document.documentElement);
    syncHighlight();
    updateStatus();
    if (!pageSrc) {
      // Single-page apps often load their content late. Check again.
      setTimeout(async () => {
        if (active && !pageSrc && (await detectPageLanguage()) && active) scan(document.documentElement);
      }, 4000);
    }
  }

  function stop() {
    if (!active) return;
    active = false;
    mo.disconnect();
    mo.takeRecords();
    io.disconnect();
    pending.clear();
    queue = [];
    for (const n of translatedText) {
      const r = textRecs.get(n);
      if (r && n.nodeValue === r.trans) n.nodeValue = r.orig;
    }
    for (const el of translatedAttrEls) {
      const m = attrRecs.get(el) || {};
      for (const [a, r] of Object.entries(m)) if (el.getAttribute(a) === r.trans) el.setAttribute(a, r.orig);
    }
    translatedText.clear();
    translatedAttrEls.clear();
    textRecs = new WeakMap();
    attrRecs = new WeakMap();
    doneText = new WeakMap();
    doneAttr = new WeakMap();
    ranges = new WeakMap();
    pinned = new WeakSet();
    hl?.clear();
    origHl?.clear();
    hideTip();
    syncHighlight();
    updateStatus();
  }

  async function restart() {
    stop();
    await start();
  }

  // Housekeeping: drop references to nodes the page removed.
  setInterval(() => {
    for (const n of translatedText) if (!n.isConnected) {
      translatedText.delete(n);
      const r = ranges.get(n);
      if (r) { hl?.delete(r); origHl?.delete(r); }
    }
    for (const el of translatedAttrEls) if (!el.isConnected) translatedAttrEls.delete(el);
    for (const el of pending.keys()) if (!el.isConnected) { io.unobserve(el); pending.delete(el); }
  }, 30000);

  // ------------------------------------------------------------------ UI (closed shadow root, so page CSS can't touch it)
  let uiHost = null, ui = null, $ = null;

  const UI_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .wrap { --bg:#ffffff; --fg:#1a202c; --muted:#5f6b7a; --line:#e3e8ef; --accent:#2b6cb0; --accent-fg:#fff; --soft:#f4f7fb; --warn:#b45309; color: var(--fg); font-size: 14px; line-height: 1.45; }
    @media (prefers-color-scheme: dark) {
      .wrap { --bg:#1c2128; --fg:#e6edf3; --muted:#9aa7b4; --line:#30363d; --accent:#4f9bea; --accent-fg:#0d1117; --soft:#242b33; --warn:#f0b35a; }
    }
    [hidden] { display: none !important; }
    button { font: inherit; cursor: pointer; }
    .pill { position: fixed; right: 16px; bottom: 16px; display: flex; align-items: center; gap: 8px; padding: 7px 12px;
      background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: 999px;
      box-shadow: 0 4px 16px rgba(0,0,0,.15); font-size: 12px; font-weight: 600; user-select: none; }
    .pill:hover { border-color: var(--accent); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #a0aec0; }
    .pill.on .dot { background: #38a169; box-shadow: 0 0 0 3px rgba(56,161,105,.2); }
    .pill.err .dot { background: #e53e3e; }
    .pill .count { color: var(--muted); font-weight: 500; }
    .bubble { position: fixed; display: flex; gap: 2px; padding: 3px; background: var(--fg); border-radius: 8px;
      box-shadow: 0 4px 14px rgba(0,0,0,.25); }
    .bubble button { background: transparent; color: var(--bg); border: 0; padding: 5px 10px; border-radius: 6px; font-size: 13px; font-weight: 600; }
    .bubble button:hover { background: rgba(127,127,127,.3); }
    .tip { position: fixed; max-width: min(560px, calc(100vw - 16px)); padding: 7px 11px 8px; background: var(--bg); color: var(--fg);
      border: 1px solid var(--line); border-left: 3px solid var(--accent); border-radius: 8px; box-shadow: 0 6px 22px rgba(0,0,0,.2);
      font-size: 14px; line-height: 1.4; pointer-events: none; white-space: pre-wrap; }
    .tip .label { display: flex; justify-content: space-between; gap: 12px; font-size: 10px; text-transform: uppercase; letter-spacing: .06em;
      color: var(--muted); margin-bottom: 3px; font-weight: 600; }
    .tip .label i { font-style: normal; text-transform: none; letter-spacing: 0; font-weight: 500; }
    .panel { position: fixed; top: 12px; right: 12px; bottom: 12px; width: min(420px, calc(100vw - 24px)); display: flex; flex-direction: column;
      background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 12px 40px rgba(0,0,0,.25); overflow: hidden; }
    .panel header { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid var(--line); font-weight: 700; }
    .panel header button { background: none; border: 0; color: var(--muted); font-size: 20px; line-height: 1; padding: 2px 6px; border-radius: 6px; }
    .panel header button:hover { background: var(--soft); color: var(--fg); }
    .body { flex: 1; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 12px; }
    .card { background: var(--soft); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; }
    .label { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin-bottom: 4px; font-weight: 600; }
    .de { font-style: italic; white-space: pre-wrap; max-height: 160px; overflow-y: auto; }
    .en { white-space: pre-wrap; }
    .msg { padding: 2px 0; }
    .msg.user { align-self: flex-end; max-width: 85%; background: var(--accent); color: var(--accent-fg); padding: 7px 11px; border-radius: 12px 12px 2px 12px; white-space: pre-wrap; }
    .msg.ai p { margin: 0 0 8px; } .msg.ai ul, .msg.ai ol { margin: 0 0 8px; padding-left: 20px; } .msg.ai li { margin: 2px 0; }
    .msg.ai h4 { margin: 10px 0 4px; font-size: 14px; }
    .msg.ai code { background: var(--soft); border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; }
    .msg.ai blockquote { margin: 0 0 8px; padding-left: 10px; border-left: 3px solid var(--line); color: var(--muted); }
    .msg.err { color: var(--warn); }
    .typing { color: var(--muted); font-style: italic; }
    .hint { font-size: 13px; color: var(--muted); }
    .hint button, .linkbtn { background: none; border: 0; color: var(--accent); padding: 0; text-decoration: underline; }
    form { display: flex; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--line); }
    textarea { flex: 1; resize: none; height: 40px; max-height: 120px; padding: 9px 10px; border: 1px solid var(--line); border-radius: 8px;
      background: var(--bg); color: var(--fg); font: inherit; font-size: 14px; }
    textarea:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
    form button { background: var(--accent); color: var(--accent-fg); border: 0; border-radius: 8px; padding: 0 14px; font-weight: 600; }
    form button:disabled { opacity: .5; cursor: default; }
  `;

  function ensureUI() {
    if (uiHost && uiHost.isConnected) return;
    if (!uiHost) {
      uiHost = document.createElement("gt-translator-ui");
      uiHost.setAttribute("translate", "no");
      uiHost.style.cssText = "all: initial; position: fixed; z-index: 2147483647; top: 0; left: 0; width: 0; height: 0;";
      ui = uiHost.attachShadow({ mode: "closed" });
      ui.innerHTML = `<style>${UI_CSS}</style>
        <div class="wrap">
          <button class="pill" hidden title="Click to start/stop translating (Alt+Shift+T)"><span class="dot"></span><span class="pname"></span><span class="count"></span></button>
          <div class="bubble" hidden><button class="b-explain" title="Translate & explain (Alt+Shift+E)">Explain</button></div>
          <div class="tip" hidden><div class="label"><span class="tiplabel"></span><i class="tiphint"></i></div><div class="tiptext"></div></div>
          <aside class="panel" hidden>
            <header><span>Translate &amp; explain</span><button class="close" title="Close (Esc)">×</button></header>
            <div class="body">
              <div class="card"><div class="label srcname"></div><div class="de"></div></div>
              <div class="card"><div class="label">Translation <span class="engine"></span></div><div class="en"></div></div>
              <div class="thread"></div>
            </div>
            <form><textarea placeholder="Ask a follow-up question…"></textarea><button type="submit">Ask</button></form>
          </aside>
        </div>`;
      $ = (s) => ui.querySelector(s);
      wireUI();
    }
    document.documentElement.appendChild(uiHost);
  }

  const inUI = (e) => uiHost && e.composedPath().includes(uiHost);

  function wireUI() {
    $(".pill").addEventListener("click", () => send({ type: "broadcast-active", active: !active }));
    const bexp = $(".b-explain");
    bexp.addEventListener("mousedown", (e) => e.preventDefault()); // keep the page selection
    bexp.addEventListener("click", () => {
      hideBubble();
      if (lastSelection) openExplain(lastSelection);
    });
    $(".close").addEventListener("click", closePanel);
    const ta = $("textarea");
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation(); // don't trigger site shortcuts while typing
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        $("form").requestSubmit();
      }
      if (e.key === "Escape") closePanel();
    });
    ta.addEventListener("keyup", (e) => e.stopPropagation());
    ta.addEventListener("keypress", (e) => e.stopPropagation());
    $("form").addEventListener("submit", (e) => {
      e.preventDefault();
      const q = ta.value.trim();
      if (!q || chatBusy) return;
      ta.value = "";
      ask(q, true);
    });
  }

  // ---- pill + status
  function translatedCount() {
    return translatedText.size + translatedAttrEls.size;
  }
  function updateStatus() {
    if (!IS_TOP) return;
    send({ type: "status", active });
    const count = translatedCount();
    const show = settings.showPill && (pageSrc || count > 0);
    if (!show && !uiHost) return;
    ensureUI();
    const pill = $(".pill");
    pill.hidden = !show;
    pill.classList.toggle("on", active);
    pill.classList.toggle("err", !!lastError);
    const dir = `${SRC.toUpperCase()} → ${TGT.toUpperCase()}`;
    $(".pname").textContent = active ? dir : `${dir} (paused)`;
    $(".count").textContent = active && count ? String(count) : "";
    pill.title = lastError ? `Error: ${lastError}` : active ? "Translating live. Click to pause (Alt+Shift+T)" : "Paused. Click to translate (Alt+Shift+T)";
  }

  // ---- see the original: hover shows it above the line, click swaps the line to German (click again for English)
  const INTERACTIVE = "a,button,input,select,textarea,label,summary,option,[role=button],[role=link],[role=tab],[role=menuitem],[onclick],[contenteditable]";

  function textAt(x, y) {
    let node = null;
    if (document.caretPositionFromPoint) node = document.caretPositionFromPoint(x, y)?.offsetNode;
    else if (document.caretRangeFromPoint) node = document.caretRangeFromPoint(x, y)?.startContainer;
    if (!node || node.nodeType !== 3) return null;
    const rec = textRecs.get(node);
    if (!rec) return null;
    const showingOrig = pinned.has(node) && node.nodeValue === rec.orig;
    if (!showingOrig && node.nodeValue !== rec.trans) return null;
    // caret APIs snap to the nearest text even in empty space: make sure the pointer is really on this text
    const r = document.createRange();
    r.selectNodeContents(node);
    const line = [...r.getClientRects()].find((b) => x >= b.left - 2 && x <= b.right + 2 && y >= b.top - 2 && y <= b.bottom + 2);
    if (!line) return null;
    let block = node.parentElement;
    while (block && isInline(block)) block = block.parentElement;
    return { node, rec, line, block: block || node.parentElement, showingOrig };
  }

  // All translated text nodes of a block (one sentence / paragraph / list item…)
  function blockNodes(block) {
    const out = [];
    const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) if (textRecs.has(n)) out.push(n);
    return out;
  }
  function blockText(block, wantOrig) {
    const nodes = blockNodes(block);
    const text = norm(nodes.map((n) => { const r = textRecs.get(n); return wantOrig ? r.orig : r.trans; }).join(""));
    return text.length <= 900 ? text : null;
  }

  let tipKey = null, tipTimer = 0, tipRaf = 0, lastMove = null;
  document.addEventListener("mousemove", (e) => {
    lastMove = e;
    if (tipRaf) return;
    tipRaf = requestAnimationFrame(() => {
      tipRaf = 0;
      const ev = lastMove;
      if (!active || !translatedText.size || (!settings.hoverOriginal && !ev.altKey) || ev.buttons) return hideTip();
      if (uiHost && ev.composedPath().includes(uiHost)) return;
      const hit = textAt(ev.clientX, ev.clientY);
      if (!hit) return hideTip();
      const key = hit.block;
      if (key === tipKey && ui && !$(".tip").hidden) return positionTip(hit); // follow line changes within the block
      clearTimeout(tipTimer);
      tipKey = key;
      tipTimer = setTimeout(() => showTip(hit), ev.altKey ? 0 : 280);
    });
  }, { passive: true });

  function showTip(hit) {
    if (!hit.node.isConnected) return;
    ensureUI();
    const wantOrig = !hit.showingOrig;
    const text = blockText(hit.block, wantOrig) || norm(wantOrig ? hit.rec.orig : hit.rec.trans);
    $(".tiplabel").textContent = wantOrig ? `${LANG_NAME[SRC]} original` : `${LANG_NAME[TGT]} translation`;
    $(".tiphint").textContent = tipHint(hit, wantOrig);
    $(".tiptext").textContent = text;
    $(".tip").hidden = false;
    positionTip(hit);
  }

  function tipHint(hit, wantOrig) {
    if (!settings.clickToggle) return "";
    const what = wantOrig ? `show ${LANG_NAME[SRC]} here` : `show ${LANG_NAME[TGT]}`;
    if (!linkOf(hit.node.parentElement)) return `click to ${what}`;
    return settings.linkToggle ? `click to ${what} · ⌥/Alt-click opens link` : `⌥/Alt-click to ${what}`;
  }

  function positionTip(hit) {
    const tip = $(".tip");
    const line = hit.line;
    const h = tip.offsetHeight, w = tip.offsetWidth;
    let top = line.top - h - 6;               // sit on top of the hovered line
    if (top < 4) top = line.bottom + 6;        // no room above: go below
    tip.style.top = top + "px";
    tip.style.left = Math.max(8, Math.min(line.left, window.innerWidth - w - 8)) + "px";
  }

  function hideTip() {
    clearTimeout(tipTimer);
    tipKey = null;
    if (ui) $(".tip").hidden = true;
  }
  document.addEventListener("keyup", (e) => { if (e.key === "Alt" && !settings.hoverOriginal) hideTip(); });
  window.addEventListener("blur", () => hideTip());
  window.addEventListener("scroll", () => hideTip(), { passive: true, capture: true });

  function toggleBlock(block) {
    const nodes = blockNodes(block);
    const showOrig = nodes.some((n) => n.nodeValue === textRecs.get(n).trans);
    for (const n of nodes) {
      const r = textRecs.get(n);
      if (showOrig && n.nodeValue === r.trans) {
        pinned.add(n);
        doneText.set(n, r.orig);
        n.nodeValue = r.orig;
        addHighlight(n, origHl);
      } else if (!showOrig && pinned.has(n) && n.nodeValue === r.orig) {
        pinned.delete(n);
        doneText.set(n, r.trans);
        n.nodeValue = r.trans;
        addHighlight(n, hl);
      }
    }
  }

  // Single click toggles; wait briefly so double-click (select a word) doesn't toggle.
  // Translated links: a plain click shows the original instead of following the link (⌥/Alt-click opens it);
  // with "linkToggle" off it's the other way round. Cmd/Ctrl/Shift-click always behave normally.
  const LINKS = "a[href],[role=link]";
  const linkOf = (el) => el?.closest?.(INTERACTIVE)?.matches(LINKS) ? el.closest(INTERACTIVE) : null;
  let clickTimer = 0;
  window.addEventListener("click", (e) => {
    if (!e.isTrusted) return; // our own link.click() below
    clearTimeout(clickTimer);
    if (!active || !settings.clickToggle || e.button !== 0) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey || inUI(e)) return;
    const el = e.target instanceof Element ? e.target : null;
    const inter = el?.closest(INTERACTIVE);
    const link = inter && inter.matches(LINKS) ? inter : null;
    if (inter && !link) return; // buttons, inputs… keep working
    if (!link && e.altKey) return;
    const hit = textAt(e.clientX, e.clientY);
    if (!hit) return;
    if (link) {
      const toggle = !!settings.linkToggle !== e.altKey;
      if (!toggle) {
        if (e.altKey) {
          // Alt-click would download the link in Chrome: open it normally instead.
          e.preventDefault();
          e.stopImmediatePropagation();
          link.click();
        }
        return;
      }
      e.preventDefault(); // don't follow the link (also stops the site's own router)
      e.stopImmediatePropagation();
    }
    if (e.detail > 1) return;
    clickTimer = setTimeout(() => {
      const sel = getSelection();
      if (sel && !sel.isCollapsed) return; // the user was selecting text
      toggleBlock(hit.block);
      const again = textAt(e.clientX, e.clientY);
      if (again) { tipKey = null; showTip(again); } else hideTip();
    }, 230);
  }, true);

  // ---- selection bubble
  let lastSelection = null;
  document.addEventListener("mouseup", (e) => {
    if (inUI(e)) return;
    setTimeout(() => {
      const sel = getSelection();
      const text = sel && !sel.isCollapsed ? sel.toString().trim() : "";
      if (!text || text.length > 4000 || !hasLetter(text)) return hideBubble();
      if (!active && !pageSrc && classify(text) !== SRC) return hideBubble();
      lastSelection = selectionInfo();
      if (!lastSelection) return hideBubble();
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      ensureUI();
      const b = $(".bubble");
      b.hidden = false;
      const top = rect.top > 44 ? rect.top - 40 : rect.bottom + 8;
      b.style.top = top + "px";
      b.style.left = Math.max(8, Math.min(rect.left + rect.width / 2 - 40, window.innerWidth - 100)) + "px";
    }, 10);
  });
  document.addEventListener("mousedown", (e) => { if (!inUI(e)) hideBubble(); });
  window.addEventListener("scroll", () => hideBubble(), { passive: true, capture: true });
  function hideBubble() {
    if (ui) $(".bubble").hidden = true;
  }

  // Reconstruct the original German for the current selection, plus surrounding context.
  function originalTextOf(root, range) {
    const pieces = [];
    let lastParent = null;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n = root.nodeType === 3 ? root : w.nextNode();
    while (n) {
      if (!range || range.intersectsNode(n)) {
        const rec = textRecs.get(n);
        let piece;
        if (rec && n.nodeValue === rec.trans) piece = rec.orig;
        else {
          let a = 0, b = n.nodeValue.length;
          if (range && n === range.startContainer) a = range.startOffset;
          if (range && n === range.endContainer) b = range.endOffset;
          piece = n.nodeValue.slice(a, b);
        }
        if (lastParent && n.parentElement !== lastParent && !/\s$/.test(pieces[pieces.length - 1] || "")) pieces.push(" ");
        pieces.push(piece);
        lastParent = n.parentElement;
      }
      n = root.nodeType === 3 ? null : w.nextNode();
    }
    return norm(pieces.join(""));
  }

  function selectionInfo() {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const shown = norm(sel.toString());
    let root = range.commonAncestorContainer;
    let orig = originalTextOf(root, range) || shown;
    const el = root.nodeType === 1 ? root : root.parentElement;
    const block = el?.closest("p,li,td,th,dd,dt,h1,h2,h3,h4,h5,h6,blockquote,figcaption,label,article,section,div");
    let context = block ? originalTextOf(block, null).slice(0, 1500) : "";
    if (context === orig) context = "";
    return { orig: orig.slice(0, 4000), shown, context, wasTranslated: orig !== shown };
  }

  // ---- explain panel + chat with Gemini
  let conversation = [];
  let chatPort = null;
  let chatBusy = false;

  function closePanel() {
    if (ui) $(".panel").hidden = true;
    if (chatPort) { try { chatPort.disconnect(); } catch {} chatPort = null; }
    chatBusy = false;
  }

  async function openExplain(info) {
    ensureUI();
    hideTip();
    closePanel();
    conversation = [];
    $(".panel").hidden = false;
    $(".srcname").textContent = LANG_NAME[SRC];
    $(".de").textContent = info.orig;
    $(".en").textContent = "Translating…";
    $(".engine").textContent = `· ${{ google: "Google", gemini: "Gemini" }[settings.engine] || settings.engine}`;
    $(".thread").innerHTML = "";

    const tr = send({ type: "translate", texts: [info.orig], source: SRC, target: TGT, pageTitle: document.title }).then((r) => {
      $(".en").textContent = r?.ok ? r.results[0].text : `⚠ ${r?.error || "Translation failed"}`;
      return r?.ok ? r.results[0].text : "";
    });

    const keys = await chrome.storage.local.get(GT_SECRET_DEFAULTS);
    if (!keys.geminiKey) {
      const hint = document.createElement("div");
      hint.className = "hint";
      hint.innerHTML = `Want explanations of idioms, tone and grammar, plus follow-up questions? <button class="linkbtn">Add a free Gemini API key in settings</button> (takes a minute, no payment needed).`;
      hint.querySelector("button").addEventListener("click", () => send({ type: "open-options" }));
      $(".thread").appendChild(hint);
      $("textarea").disabled = true;
      $("form button").disabled = true;
      return;
    }
    $("textarea").disabled = false;
    $("form button").disabled = false;
    const machine = await tr;
    let prompt = `${LANG_NAME[SRC]} text from the web page "${document.title}" (${topHost()}):\n"""\n${info.orig}\n"""\n`;
    if (info.context) prompt += `\nSurrounding text on the page, for context:\n"""\n${info.context}\n"""\n`;
    if (machine) prompt += `\nMachine translation shown to me: "${machine}"\n`;
    prompt += `\nTranslate it properly and explain what it means.`;
    ask(prompt, false);
    setTimeout(() => $("textarea").focus(), 50);
  }

  function ask(content, showUserBubble) {
    conversation.push({ role: "user", content });
    const thread = $(".thread");
    if (showUserBubble) {
      const u = document.createElement("div");
      u.className = "msg user";
      u.textContent = content;
      thread.appendChild(u);
    }
    const a = document.createElement("div");
    a.className = "msg ai";
    a.innerHTML = `<span class="typing">Gemini is thinking…</span>`;
    thread.appendChild(a);
    scrollThread();

    chatBusy = true;
    $("form button").disabled = true;
    let acc = "";
    const port = (chatPort = chrome.runtime.connect({ name: "explain" }));
    port.onMessage.addListener((m) => {
      if (port !== chatPort) return;
      if (m.type === "delta") {
        acc += m.text;
        a.innerHTML = md(acc);
        scrollThread();
      } else if (m.type === "done") {
        conversation.push({ role: "assistant", content: acc || "(no answer)" });
        finish();
      } else if (m.type === "error") {
        a.className = "msg ai err";
        a.textContent = `⚠ ${m.error}`;
        conversation.pop(); // let the user retry
        finish();
      }
    });
    port.postMessage({ messages: conversation, direction: settings.direction });
    function finish() {
      chatBusy = false;
      $("form button").disabled = false;
      try { port.disconnect(); } catch {}
      if (chatPort === port) chatPort = null;
    }
  }

  function scrollThread() {
    const body = $(".body");
    body.scrollTop = body.scrollHeight;
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && ui && !$(".panel").hidden) closePanel();
  });

  // Minimal, safe Markdown renderer (escapes everything first).
  function md(src) {
    const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const inline = (s) => esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*\w])[*_]([^*_\n]+)[*_](?=[^*\w]|$)/g, "$1<em>$2</em>");
    const out = [];
    let list = null, para = [];
    const flushPara = () => { if (para.length) { out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; } };
    const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`); list = null; } };
    for (const raw of src.split("\n")) {
      const line = raw.trimEnd();
      let m;
      if (!line.trim()) { flushPara(); flushList(); continue; }
      if ((m = line.match(/^#{1,6}\s+(.*)/))) { flushPara(); flushList(); out.push(`<h4>${inline(m[1])}</h4>`); continue; }
      if ((m = line.match(/^\s*[-*•]\s+(.*)/)) || (m = line.match(/^\s*\d+[.)]\s+(.*)/))) {
        const tag = /^\s*\d/.test(line) ? "ol" : "ul";
        flushPara();
        if (list && list.tag !== tag) flushList();
        if (!list) list = { tag, items: [] };
        list.items.push(m[1]);
        continue;
      }
      if ((m = line.match(/^>\s?(.*)/))) { flushPara(); flushList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); continue; }
      flushList();
      para.push(line);
    }
    flushPara();
    flushList();
    return out.join("");
  }

  // ------------------------------------------------------------------ messages & settings
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg.type) {
      case "get-status":
        if (!IS_TOP) return;
        sendResponse({ active, count: translatedCount(), pageSrc, src: SRC, tgt: TGT, host: topHost(), error: lastError });
        return;
      case "set-active":
        msg.active ? start() : stop();
        return;
      case "toggle":
        if (IS_TOP) send({ type: "broadcast-active", active: !active });
        return;
      case "explain-selection": {
        const info = selectionInfo();
        if (info) openExplain(info);
        return;
      }
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") return;
    if (area !== "sync") return;
    for (const k of Object.keys(changes)) settings[k] = changes[k].newValue ?? GT_DEFAULTS[k];
    if (!GT_ENGINES.includes(settings.engine)) settings.engine = "google";
    if (changes.hoverOriginal && !settings.hoverOriginal) hideTip();
    if (changes.direction) {
      setDirection();
      localCache.clear();
      pageSrc = false;
      hideTip();
      if (active) return restart();
      return detectPageLanguage().then(() => (shouldAutoStart() ? start() : updateStatus()));
    }
    if (changes.siteRules || changes.enabled) {
      const want = shouldAutoStart();
      if (want !== active) return want ? start() : stop();
    }
    if (active && (changes.engine || (changes.translateModel && settings.engine === "gemini") || changes.lazy || changes.translateAttributes || changes.respectNoTranslate)) {
      if (changes.engine || changes.translateModel) localCache.clear();
      return restart();
    }
    if (changes.highlight) syncHighlight();
    if (changes.showPill) updateStatus();
  });

  // ------------------------------------------------------------------ boot
  (async () => {
    try {
      settings = await chrome.storage.sync.get(GT_DEFAULTS);
      if (!GT_ENGINES.includes(settings.engine)) settings.engine = "google";
    } catch {}
    setDirection();
    await detectPageLanguage();
    if (shouldAutoStart()) start();
    else updateStatus();
  })();
})();
