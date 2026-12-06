# Changelog

All notable changes to this project will be documented in this file.

## [0.2.0] - 2026-12-07

### Architecture & Filtering Overhaul (Firefox-Only MV3)
- **Network-Layer Stream Interception (`webRequest.filterResponseData`)**: Replaced `MAIN` world monkey-patching (`main-world-boot.js`) and `yt.backfill` with Background `browser.webRequest.filterResponseData()` interception for `main_frame` HTML and `/youtubei/v1/{browse,search,next}` JSON responses (`fetch` & `XHR`), eliminating page-load script race conditions and flicker.
- **WHATWG HTML5 AST & Full JS Lexer (`yt-html-patcher.mjs`)**: Replaced regex `<script>` slicing with a WHATWG §13.2.5 offset-preserving HTML5 tokenizer and context-aware JavaScript lexer (handling HTML comments, `data-src` attributes, RegExp literals, nested `${...}` template literals, `JSON.parse('...')`, non-literal `ytcfg.set({...})`, and `<html lang>` fallback).
- **Zero-Shift Typed Feed AST (`yt-feed-ast.mjs`)**: Replaced blind object walks and `mergeBackfillPages` with a typed `FeedDocument` AST (`Parse -> Transform -> Emit`) supporting all three continuation envelopes (`onResponseReceivedActions`, `onResponseReceivedCommands`, `onResponseReceivedEndpoints`), `gridShelfViewModel`, `shelfRenderer`, `statementBannerRenderer`, `lockupViewModel` (`sheetViewModel` feedback tokens, `collectionThumbnailViewModel`, `commandRuns`), dynamic bottom-up empty-shelf pruning, instance-level duplicate removal, and unconditional `ContinuationNode` preservation.
- **Standards-Based BCP-47 CLDR Parsing (`yt-locale-parser.mjs`)**: Replaced brittle regexes with dynamic `Intl.NumberFormat` + `Intl.RelativeTimeFormat` CLDR tables derived from `context.client.hl` / `ytcfg.HL`, fixing CJK compact views (`12萬次`, `4,664次`), removing `narrow` collisions (`1.2M views`), adding Arabic/Russian/Spanish plural & digit normalization, and guarding against absolute-date/title-digit pollution.
- **Native Scroll Single-Batch + Viewport Floor (`native_scroll`)**: Replaced multi-page `backfill` (`min_cards`/`max_pages`) with single-batch filtering and a bounded cross-frame viewport-floor nudge (`min_visible_cards`, `max_auto_loads`), with automatic migration for legacy `backfill` profiles in `yt-profile.mjs`.
- **MV3 Session Resilience & Multi-Tab Service Worker Isolation**: Persisted per-tab runtime state (`youryt_tab_runtime_state`, FIFO 2000 `seen_ids`) separately from `youryt_tab_summaries`, added an `onstop` hydration barrier, added `documentUrl`/`originUrl` matching for Service Worker `tabId === -1` requests, guarded against 0-card summary wiping, and added a `#perm-banner` host-permission prompt in `options.html`.

## [0.1.0] - 2026-12-06

- Initial public release: 7-node `domain.object.tree` under JSON Schema Draft-07 + RPC2 contracts, IndexedDB sliding-window history cooling (`yt.history`) with middle-click `picked` detection, unified `block_patterns` DSL + built-in Regex calculator (`regex-helper.mjs`), bilingual UI (`en` / `zh_TW`) + switchable themes (`themes.css`), and session-scoped live Debug diagnostics.
