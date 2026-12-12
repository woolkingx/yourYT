# yourYT — YouTube Feed Filter

A local-only Firefox extension that filters YouTube feed clutter, prevents repeated videos, and smartly re-ranks recommendations before they appear—giving you a clean, predictable feed without layout flicker, cloud accounts, or tracking.

## Why yourYT?

- **Clean Feeds Before You See Them**: Strips Shorts, ads, mixes, members-only clutter, and unwanted topics before cards ever hit the page—no flash of removed cards or awkward grid holes.
- **No More Endless Repeats**: Remembers both videos you scrolled past on screen and videos you already opened or watched, gradually cooling or hiding stale recommendations across days and sessions.
- **Smart Re-ranking & Personalized Rules**: Combines objective quality signals (views, freshness, duration sweet spot, engagement) with your own customizable boost, demote, and block rules in one unified table.
- **Built for Native Browsing & Privacy**: Works seamlessly with YouTube's native infinite scroll, remembers your history locally in Firefox, supports English and Traditional Chinese UI, and offers switchable Light, Dark, System, and YouTube themes.

## Architecture

Firefox-only **Manifest V2** (`115 ESR+` / `128+` / `140` / `153+`) prioritizing deterministic pre-render stream control (`browser.webRequest.filterResponseData()`), install-time `https://www.youtube.com/*` host permissions, and a persistent ESM background module (`persistent: true`). Chromium/Chrome is not supported.

Pure ESM (`.mjs` + JSDoc + strict `#private` domain classes), zero-build, schema-first design under JSON Schema Draft-07 + JSON-RPC 2.0 contracts across 6 domain nodes:

- `schemas/` — Draft-07 contracts (`VideoCard`, `FilterProfile`, `LegacyProfile`, `RPC2`, and 6-node method schemas covering 33 methods)
- `src/core/` — Schema validator (`schema-validator.mjs`), RPC2 dispatcher (`rpc2.mjs`), structured logger (`logger.mjs`)
- `src/yt/` — 1:1 `domain.object.tree` pure domain classes: `adapter/` (`html-patcher.mjs`, `feed-ast.mjs`, `locale-parser.mjs`, `request-classifier.mjs`), `history/`, `profile/`, `filter/`, `feedback/`, `ui/`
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
