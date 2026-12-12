# yourYT — YouTube Feed Filter

A local-only **Firefox Manifest V2** extension (`115 ESR+` / `128+` / `140` / `153+`, compatible across MV2-only and MV3-capable Gecko browsers) that filters YouTube recommendations at the Firefox network layer **before rendering**—eliminating duplicate cards, stale impressions, Shorts/ads/mixes, and clickbait without cloud backends, `MAIN` world script-injection races, or layout flicker.

> **Firefox-only MV2 by design**: Prioritizes deterministic controllability via Firefox's native `browser.webRequest.filterResponseData()`, install-time host permissions, and a persistent ESM background module (`persistent: true`) without MV3 Event Page idle eviction. Chromium/Chrome is not supported.

## Key Features

- **Zero-Race Network-Layer Filtering (`webRequest.filterResponseData`)**: Intercepts YouTube `main_frame` HTML (`ytInitialData`) and `/youtubei/v1/{browse,search,next}` responses in the background module before bytes reach Firefox's parser or DOM renderer.
- **WHATWG HTML5 & Zero-Shift Feed AST**: Uses an offset-preserving WHATWG HTML5 tokenizer + JS Lexer (`yt-html-patcher.mjs`) to rewrite embedded `ytInitialData`, and a typed `FeedDocument` AST (`yt-feed-ast.mjs`) for bottom-up depth-descending card stripping and empty-shelf pruning.
- **Standards-Based BCP-47 CLDR Parsing**: Uses request/page BCP-47 `hl` codes with the browser's built-in `Intl.NumberFormat` & `Intl.RelativeTimeFormat` (ICU/CLDR) tables (`yt-locale-parser.mjs`) to normalize localized view counts and publish ages accurately across CJK, English, European, and RTL locales.
- **Native-Scroll Single-Batch Filtering + Viewport Floor**: Filters each YouTube-initiated page load or scroll continuation cleanly while preserving `continuationItemRenderer` verbatim—never fabricating extra continuation requests or stuffing excess pages. Includes a bounded page-side floor nudge (`min_visible_cards`, `max_auto_loads`) when strict filters empty a screen.
- **Impression Cooling, Dual-Counter History & Picked Detection**: Sliding-window IndexedDB `VideoRecord` store (`yt.history`, single-transaction atomic writes) tracks both API receipt counts (`api_count`) and genuine viewport displays (`shown_count` via `IntersectionObserver >= 50%`), detects left-click / middle-click / modifier-click opens (`picked`), tracks watch progress (`watched`), and exposes persistent Tab 4 History inspection & JSON export/import.
- **Unified Dynamic + Static 3-Action Rule Base & 100-Point Re-ranking**: Single flat `rule_table[]` uniting ALL rules—editable dynamic defaults (`Shorts`, ads, mix, members-only, live, watched, progressive viewport cooling, structural Noisy-OR & cross-channel spam clusters) and custom static rules (including editable/deletable starter clickbait keyword examples, with `is`, `is_not`, `contains` + `|` multi-term, `not_contains`, numeric bounds, `progressive`, optional `regex`) supporting strictly `drop`, `boost` (`101–300%`), and `demote` (`10–99%`). Scores use a 100-point (= 100%) scale with a 5-feature objective base (Winsorized `[P5..P95]`, missing-field weight renormalization), incremental MMR diversity, and same-channel throttling—emitting one stripped & slot-preserving reordered JSON response before rendering.
- **Bilingual `_locales` UI, Switchable Themes & Modular Popup/Options**: English (`en`) and Traditional Chinese (`zh_TW`) UI backed strictly by standard WebExtensions `_locales/*/messages.json` (`232` keys), 2-column compact Popup (auto-closes on "More Settings"), full-page Default/Custom table lists with Edit/Apply/Cancel/Reset row controls, duplicate/conflict/range validation with toast & inline notes, switchable 3-state themes (`System`, `Dark`, `Light`, `YouTube`), and a 6-column Rule-Table-aligned live Debug table (`Rank | Video ID | Title | Action | Weight / Score | Matched Rules`).

## Architecture

Pure ESM (`.mjs` + JSDoc + strict `#private` domain classes), zero-build, schema-first design under JSON Schema Draft-07 + JSON-RPC 2.0 contracts across 6 domain nodes:

- `schemas/` — Draft-07 contracts (`VideoCard`, `FilterProfile`, `LegacyProfile`, `RPC2`, and 6-node method schemas covering 33 methods)
- `src/core/` — Schema validator (`schema-validator.mjs`), RPC2 dispatcher (`rpc2.mjs`), structured logger (`logger.mjs`)
- `src/yt/` — 1:1 `domain.object.tree` pure domain classes: `adapter/`, `history/`, `profile/`, `filter/`, `feedback/`, `ui/`
- `src/extension/` — Persistent MV2 ESM background orchestrator (`background.mjs`), `webRequest.filterResponseData` interceptor (`net-interceptor.mjs`), minimal Isolated World (`isolated-boot.js` + `isolated-world.mjs`), single-tx IndexedDB adapter (`idb-history-store.mjs`), popup (`panel.html`), modular 4-tab settings/debug/history manager (`options.html`, `options/*.mjs`), `_locales` loader (`i18n.mjs`), and themes (`themes.css`)

## Installation (Firefox)

1. Download `youryt-0.3.1.xpi` (or `.zip`) from the [Releases](../../releases).
2. In Firefox:
   - Open `about:addons` → gear icon → **Install Add-on From File...** (for signed/developer builds) or `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on...** → select `.xpi` / `.zip`.
3. `https://www.youtube.com/*` permission is granted automatically on install under MV2 (the popup/options banner remains as a fallback if site access is manually restricted).

## Development & Verification Gates

Requires Node.js >= 20 and `zip`:

```bash
node scripts/gate-schemas.mjs --strict-contracts
node scripts/gate-imports.mjs --strict-topology
node scripts/package-dev.mjs --release
node scripts/gate-package.mjs --check-fresh
```

## License

[MIT](LICENSE)
