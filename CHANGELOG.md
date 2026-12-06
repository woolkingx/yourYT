# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

- Initialized bare-center repository topology (`master/` and `release/` worktrees).
- Added project boot card (`AGENTS.md`), canonical handbook skeleton (`handbook/README.md`), and workspace directories (`handbook/adr/`, `docs/`, `src/`).
- Recorded initial `yt-filter` draft specification report (`docs/report/yt-filter-architecture-schema.md`).
- Established canonical product and architecture truth in `handbook/README.md`, `handbook/product.md`, and `handbook/architecture.md`.
- Settled Firefox 140/153 MV3 + Pure ESM (`.mjs` + JSDoc) stack and locked JSON Schema Draft-07 + RPC2 as the foundational contract under `schemas/`.
- Added card-style shared UI specification (`panel.html` via toolbar popup and YT left-sidebar `yourYT` `<iframe>` sub-window) and `yt.ui` Draft-07 contract.
- Recorded `ytInitialData` synchronous `exclude_video_ids` mirror, recursive renderer scanning, `all_frames: false`, and native `fetch` backfill replay invariants in `handbook/architecture.md`.
- Defined `yt.feedback` trigger policy (`block` and configured `rules` only, never `history_cache` or `picked`) and extended `VideoCard` / `FilterProfile` Draft-07 schemas.
- Recorded honest, non-abusive two-way feedback mapping (`block_channel_ids` -> `dont_recommend_channel`, content rules -> `not_interested`, no fake interactions) in `handbook/product.md`.
- Added "options over hard-coded opinions" principle in `handbook/product.md` and added `subscriptions` as an explicit configurable scope across Draft-07 schemas.
- Implemented v1 `yourYT` Firefox 140/153 MV3 extension (`src/core/`, `src/domain/`, `src/youtube/`, `src/extension/`, `manifest.json`, `scripts/gate-imports.mjs`) under `docs/plan/yt-filter-v1-plan.md`.
- Unified filter rules into `block_patterns: string[]` (80/20 keyword + `/pattern/flags` regex with optional `title:` / `channel:` prefixes) and replaced split lists with a 3-column rule bar + 4-column inline-editable table and Regex calculator (`regex-helper.mjs`).
- Separated switchable UI themes (`themes.css`, `theme-manager.mjs`: `auto` / `dark` / `light` / `youtube`), redesigned `panel.html` as a compact `400px` 2-column popup, and added instant auto-save with cross-tab `storage.onChanged` sync.
- Upgraded `options.html` with multi-unit publish age thresholds, `yt-adapter.mjs` multi-locale parsing (CJK/EN/EU), YouTube top masthead `⚙ yourYT` entry, and session-scoped live Debug diagnostics (`youryt_tab_summaries` + manual clear).
- Completed parallel subagent code/UI/contract review (`2dd3513`), aligning `yt.feedback` / `yt.backfill` Draft-07 schemas, `gate-package.mjs` `options_ui.page` check, and `sessionReadyPromise` SW hydration.
- Removed in-page `ytmenu` DOM injection (`247fb31`) in favor of single clean toolbar popup (`panel.html`) + full-tab `options.html` entry.
- Improved `lockupViewModel` publish-age extraction (`rows[0]` + `accessibilityContext` fallback + EN abbreviations + `(XXh)` Debug tag) and raised backfill defaults to `min_cards: 16` (max `80`) and `max_pages: 5` (max `20`).
