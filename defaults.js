// Shared defaults (loaded by content script, background, popup and options).
// Synced settings live in chrome.storage.sync; the API key lives only in chrome.storage.local.
var GT_DEFAULTS = {
  enabled: true,            // auto-translate pages in the source language everywhere
  direction: "de-en",       // "de-en" German → English | "en-de" English → German
  siteRules: {},            // hostname -> "always" | "never"
  engine: "google",         // page translator: "google" (free, no key) | "gemini" (free key, rate-limited)
  explainModel: "gemini-3.8-flash",       // Gemini model for Explain + chat
  translateModel: "gemini-3.5-flash-lite", // Gemini model when it is the page translator
  highlight: true,          // tint translated text
  hoverOriginal: true,      // hovering translated text shows the original above the line
  clickToggle: true,        // clicking a translated line swaps it to the original (and back)
  linkToggle: true,         // ...also on links (⌥/Alt-click opens the link); off: links open, ⌥/Alt-click shows the original
  lazy: true,               // only translate what is on / near the screen
  translateAttributes: true,// placeholders, tooltips, alt text, button labels
  respectNoTranslate: false,// honour translate="no" / .notranslate (sites often abuse this)
  showPill: true,           // floating on/off pill in the corner
  youtubeDual: true,        // YouTube: show German + English subtitles together
  youtubeNativeEnglish: true// YouTube: use the video's own English subtitles when it has them
};

var GT_SECRET_DEFAULTS = { geminiKey: "" };

var GT_ENGINES = ["google", "gemini"];
