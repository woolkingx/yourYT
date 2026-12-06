# yourYT — YouTube Feed Filter

A local-only Firefox Manifest V3 extension that filters YouTube recommendations **before rendering**—eliminating duplicate cards, stale impressions, Shorts/ads/mixes, and clickbait without cloud backends or layout flicker.

## Key Features

- **Pre-Render Stream Filtering**: Intercepts `ytInitialData` and `/youtubei/v1/*` JSON payloads in `world: "MAIN"` before YouTube's renderer mounts cards.
- **Impression Cooling & Picked Detection**: Sliding-window IndexedDB history (`yt.history`) tracks seen counts and detects middle-click / new-tab opens so already-picked or repeatedly ignored videos are excluded on subsequent loads.
- **Bounded Auto-Backfill**: Automatically fetches continuation pages (`yt.backfill`) up to configurable `min_cards` and `max_pages` limits so your feed stays full after strict filtering.
- **Unified Keyword & Regex Rules**: Single `block_patterns` list supporting case-insensitive keywords, `/pattern/flags` regular expressions, optional `title:` / `channel:` targeting, numeric thresholds (views, duration, multi-unit publish age), and a built-in **Regex Calculator** with live preview.
- **Bilingual UI & Switchable Themes**: English (`en`) and Traditional Chinese (`zh_TW`) UI + `_locales/`, with switchable themes (`System`, `Dark`, `Light`, `YouTube`) and instant auto-save across popup and settings tabs.
- **Session-Scoped Live Debug**: Real-time stats, system logs, and per-card filter decisions stored in `browser.storage.session` (cleared automatically when Firefox closes).

## Architecture

Pure ESM (`.mjs` + JSDoc), zero-build, schema-first design under JSON Schema Draft-07 + JSON-RPC 2.0 contracts:

- `schemas/` — Draft-07 contracts (`VideoCard`, `FilterProfile`, `RPC2`, and per-node method schemas)
- `src/core/` — Schema validator, RPC2 dispatcher, structured logger
- `src/domain/` — Pure domain nodes (`yt.profile`, `yt.filter`, `yt.history`)
- `src/youtube/` — YouTube JSON adapter (`yt.adapter`), continuation backfill (`yt.backfill`), rate-limited feedback (`yt.feedback`)
- `src/extension/` — MV3 background service worker, content world bridge, IndexedDB store, popup (`panel.html`), settings (`options.html`), i18n, and themes

## Installation (Firefox)

1. Download `dist/youryt-0.1.0.xpi` (or `.zip`) from the release artifacts.
2. In Firefox, open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on...** → select the `.xpi` / `.zip` file (or install a signed `.xpi` via Add-ons Manager).
3. Grant site access to `https://www.youtube.com/*` if prompted.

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
