# German ⇄ English Live Translator

A Chrome extension that translates German web pages into English (or English pages into German) **as you browse and keeps translating as the page changes**. It also shows **German and English subtitles together on YouTube**. Hover or click any translated line to see the original German, and select any text for an explanation of idioms, tone and grammar.

Everything is free: page translation needs no key, and explanations use Gemini's free tier.

![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![No build step](https://img.shields.io/badge/build-none%20(plain%20JS)-555)
![Free](https://img.shields.io/badge/cost-free-2ea44f)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

![Hover over translated text to see the German original above the line](docs/screenshots/hover-original.png)

## Why

Chrome's built-in translator often misses parts of a page: text that loads later, menus that open, content inside web components, sections marked "do not translate". It also translates sentences in fragments when bold text or a link splits them. This extension was built to fix those gaps and to help you actually *understand* the German, not just replace it.

## Features

### Live page translation
- **Keeps watching the page.** Translates content that loads later, re-rendered text (React and other single-page apps), menus and dialogs that appear, and open shadow DOM.
- **Doesn't skip "do not translate" sections** by default. Many sites mark whole areas `translate="no"`. You can switch this back on in settings.
- **Whole-sentence translation.** When `<b>`, `<a>` or `<em>` split a sentence, it's still translated as one sentence and each piece is written back into its own element, so links keep working:
  *"Bitte füllen Sie das Formular **vollständig** aus"* → *"Please fill out the form **completely**"* (not *"…the form **complete** and"*).
- Also translates **placeholders, tooltips, image alt text, button labels and the tab title**.
- **Lazy mode:** only translates what's on or near the screen, so long pages stay fast.
- **Stopping restores the exact original page.**

### See the original
| Hover: German above the line | Click: switch the line to German (and back) |
|---|---|
| ![Hover tooltip](docs/screenshots/hover-original.png) | ![Line switched back to German](docs/screenshots/click-to-german.png) |

- **Hover** any translated text and the German original of that sentence appears just above it.
- **Click** a line to switch it back to German in place (blue tint). Click again for English. This works on links too: clicking a translated link shows the original instead of opening it. To open the link, **⌥ Option/Alt-click** it, or **⌘/Ctrl-click** to open it in a new tab. If you'd rather links open on a normal click, turn off *"…also on links"*, and ⌥/Alt-click then shows the original. Buttons and form fields work normally, and double-clicking to select a word doesn't switch.

### English → German
Switch the direction in the popup (**DE → EN / EN → DE**) to translate English pages into German, for example while you're learning German. Hover, click and Explain all work the same way. In this direction Explain covers German word choice, gender and case, word order and formality. If *Auto-translate* is on, every English page gets translated, so you may prefer to turn it off and start translation per page or per site.

### Explain and ask questions (free Gemini key)
Select any text and click **Explain** (or press **Alt+Shift+E**, or right-click). A side panel shows the original German, a translation, and an explanation of idioms, formality (du/Sie), context and grammar. You can ask follow-up questions in the same panel.

![Explain panel](docs/screenshots/explain-panel.png)

> Example: Google turns *"Das Leben ist kein Ponyhof"* into *"Life is not a pony farm"*. Explain tells you it means *"life isn't a bed of roses"*.

### YouTube: German + English subtitles together
On videos with German captions, both languages are shown stacked on the video, including in fullscreen:
- **German on top:** the video's German subtitles (human-made if available, otherwise auto-generated).
- **English below:** the video's own English subtitles if it has them; otherwise the extension translates the German lines with the same timing.
- The normal **CC** button (or `c`) turns them on and off. You can select subtitle text and use **Explain**.

![German and English subtitles stacked on a video](docs/screenshots/youtube-dual-subtitles.png)

### Controls
<img src="docs/screenshots/popup.png" alt="Popup" width="300" align="right">

- Floating pill on German pages: click to pause or resume
- **Alt+Shift+T** start/stop · **Alt+Shift+E** explain selection (change at `chrome://extensions/shortcuts`)
- Direction **DE → EN / EN → DE**
- Per-site **Auto / Always / Never**
- Toggles for highlight, hover, click-to-switch, YouTube subtitles and lazy mode
- Works in iframes

<br clear="right">

## Install

The extension isn't on the Chrome Web Store, so you load it unpacked (takes 30 seconds):

1. Download this repo (**Code → Download ZIP**, then unzip) or `git clone https://github.com/ShehzadAslamOza/german-live-translator.git`
2. Open `chrome://extensions`
3. Turn on **Developer mode** (top right)
4. Click **Load unpacked** and choose the folder
5. Pin the extension (puzzle icon → pin)

To update later: pull or re-download, click the reload ↻ icon on the extension card, and refresh open tabs.

### Optional: free Gemini key for Explain
1. Open [aistudio.google.com/apikey](https://aistudio.google.com/apikey), sign in with a Google account and click **Create API key** (no payment details needed).
2. Open the extension's **Settings & Gemini key**, paste it, and click **Save & test**.

## Translation engines

| Engine | Needs | Notes |
|---|---|---|
| **Google Translate** (default) | nothing | Fast and free. Uses Google's free, unofficial endpoint, which can rate-limit very heavy use |
| **Gemini** | free Gemini key | More natural, context-aware translations. Free-tier request limits make it slower on big pages |
| **Explain + chat** | free Gemini key | Default model `gemini-3.8-flash`. `gemini-3.5-flash-lite` is faster with higher limits. Any Gemini model ID can be entered |

## How it works

```
manifest.json      MV3 manifest
defaults.js        shared settings and defaults
background.js      service worker: translation (Google / Gemini), streaming explanations, caching, menus, shortcuts
content.js         page translator: DOM scanning, MutationObserver, sentence units, hover/click, Explain panel
content.css        highlight colours (CSS Custom Highlight API)
youtube.js         YouTube dual subtitles: track selection, cue sync, overlay
yt-main.js         runs in YouTube's page context to reuse the player's caption token
youtube.css        subtitle overlay styling
popup.*, options.* popup and settings page
```

- **No DOM restructuring.** Text nodes are swapped in place and originals are kept in memory, so switching back is exact. Highlights use the CSS Custom Highlight API, so no wrapper elements are added.
- **Sentence units:** inline-split sentences are sent with numbered markers (`… Formular <a0>vollständig</a0> aus.`). The translated pieces are mapped back to their own text nodes. If the markers don't survive, that block falls back to fragment-by-fragment translation.
- **Language detection:** the page language comes from `lang` plus Chrome's language detector. Individual strings use a German/English word heuristic, and English text is left alone.
- **YouTube:** YouTube only serves caption files to requests carrying a token from its own player. `yt-main.js` observes the player's caption request and reuses that token to fetch the other language's track.
- No build step, no dependencies: plain JavaScript.

## Privacy

- No analytics and no servers of our own.
- Text you translate goes to Google Translate, or to Gemini if you choose it. Text you **Explain** goes to Gemini.
- Google may use Gemini **free-tier** requests to improve its products.
- Your Gemini key is stored only in your browser (`chrome.storage.local`) and is sent only to Google's Gemini API.

## Limitations

- Can't translate text inside images, `<canvas>`, or closed shadow DOM.
- If a translation reorders a sentence too much for the markers to survive, that sentence is translated piece by piece.
- On YouTube, the extension's own English for auto-generated German subtitles can be rough, because that German has no punctuation. Use **Explain** for a proper translation of a line.
- The free Google endpoint and Gemini free tier both have rate limits.

## License

[MIT](LICENSE)
