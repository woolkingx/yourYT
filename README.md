# yourYT — YouTube Feed Filter

A local-only **Firefox Manifest V3** extension (`128+` / `140` / `153`) that filters YouTube recommendations at the Firefox network layer **before rendering**—eliminating duplicate cards, stale impressions, Shorts/ads/mixes, and clickbait without cloud backends, `MAIN` world script-injection races, or layout flicker.

> **Firefox-only by design**: Uses Firefox's native `browser.webRequest.filterResponseData()` API (Chromium/Chrome MV3 does not support streaming response body filtering and is not supported).

## Key Features

- **Zero-Race Network-Layer Filtering (`webRequest.filterResponseData`)**: Intercepts YouTube `main_frame` HTML (`ytInitialData`) and `/youtubei/v1/{browse,search,next}` responses in the background module before bytes reach Firefox's parser or DOM renderer.
- **WHATWG HTML5 & Zero-Shift Feed AST**: Uses an offset-preserving WHATWG HTML5 tokenizer + JS Lexer (`yt-html-patcher.mjs`) to rewrite embedded `ytInitialData`, and a typed `FeedDocument` AST (`yt-feed-ast.mjs`) for bottom-up depth-descending card stripping and empty-shelf pruning.
- **Standards-Based BCP-47 CLDR Parsing**: Uses request/page BCP-47 `hl` codes with the browser's built-in `Intl.NumberFormat` & `Intl.RelativeTimeFormat` (ICU/CLDR) tables (`yt-locale-parser.mjs`) to normalize localized view counts and publish ages accurately across CJK, English, European, and RTL locales.
- **Native-Scroll Single-Batch Filtering + Viewport Floor**: Filters each YouTube-initiated page load or scroll continuation cleanly while preserving `continuationItemRenderer` verbatim—never fabricating extra continuation requests or stuffing excess pages. Includes a bounded page-side floor nudge (`min_visible_cards`, `max_auto_loads`) when strict filters empty a screen.
- **Impression Cooling & Picked Detection**: Sliding-window IndexedDB history (`yt.history`) hosted in Background tracks seen counts across tabs and detects middle-click / modifier-click opens so already-picked or repeatedly ignored videos are excluded on subsequent loads.
- **Unified Keyword & Regex Rules**: Single `block_patterns` list supporting case-insensitive keywords, `/pattern/flags` regular expressions, optional `title:` / `channel:` targeting, numeric thresholds (views, duration, multi-unit publish age), and a built-in **Regex Calculator** with live preview.
- **Bilingual UI & Switchable Themes**: English (`en`) and Traditional Chinese (`zh_TW`) UI + `_locales/`, switchable themes (`System`, `Dark`, `Light`, `YouTube`), and session-scoped live Debug diagnostics (`browser.storage.session`).

## Architecture

Pure ESM (`.mjs` + JSDoc), zero-build, schema-first design under JSON Schema Draft-07 + JSON-RPC 2.0 contracts across 6 domain nodes:

- `schemas/` — Draft-07 contracts (`VideoCard`, `FilterProfile`, `RPC2`, and 6-node method schemas)
- `src/core/` — Schema validator, RPC2 dispatcher, structured logger
- `src/domain/` — Pure domain nodes (`yt.profile`, `yt.filter`, `yt.history`)
- `src/youtube/` — HTML5/JS Lexer patcher (`yt-html-patcher.mjs`), BCP-47 CLDR locale parser (`yt-locale-parser.mjs`), typed Feed AST (`yt-feed-ast.mjs`), adapter (`yt.adapter`), rate-limited feedback (`yt.feedback`)
- `src/extension/` — MV3 background module (`background.mjs`), `webRequest.filterResponseData` interceptor (`net-interceptor.mjs`), minimal Isolated World (`picked` + native-scroll floor), IndexedDB store, popup (`panel.html`), settings (`options.html`), i18n, and themes

## Installation (Firefox)

1. Download `youryt-0.2.0.xpi` (or `.zip`) from the [Releases](../../releases).
2. In Firefox:
   - Open `about:addons` → gear icon → **Install Add-on From File...** (for signed/developer builds) or `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on...** → select `.xpi` / `.zip`.
3. Grant site access to `https://www.youtube.com/*` if prompted (a yellow banner in the popup or settings page lets you grant it with one click if missing).

## Development & Verification Gates

Requires Node.js >= 20 and `zip`:

```bash
node scripts/gate-schemas.mjs
node scripts/gate-imports.mjs
node scripts/package-dev.mjs --release
node scripts/gate-package.mjs
```

## License

[MIT](LICENSE)
