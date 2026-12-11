/**
 * Firefox MV2 persistent network-layer response interceptor using `browser.webRequest.filterResponseData()`.
 * Filters YouTube `main_frame` HTML (`ytInitialData`) and `/youtubei/v1/{browse,search,next}` JSON
 * before bytes reach the browser parser/renderer, with:
 * - Synchronous Event Page wakeup listener + async hydration barrier in `onstop`
 * - Separate session-persisted per-tab runtime state (`scope`, `locale`, FIFO `seen_ids`)
 * - Multi-tab `details.tabId === -1` Service Worker resolution via `documentUrl` / `originUrl`
 * - Strict `/browse` whitelist (`FEwhat_to_watch` / `FEsubscriptions` + continuations)
 * - Safe `StreamFilter` lifecycle (`onerror` `disconnect()`, `notifyTabBatch` after `filter.close()`)
 */

import { emitTransformedJson, extractCardsWithRaw, hasContinuationEnvelope } from '../youtube/yt-adapter.mjs';
import { extractYtcfgApiContext, patchInitialDataInHtml } from '../youtube/yt-html-patcher.mjs';
import { createYtFilter, MAX_SEEN_IN_PAGE } from '../domain/yt-filter.mjs';

export const YOUTUBE_NET_FILTER_URLS = [
  'https://www.youtube.com/',
  'https://www.youtube.com/?*',
  'https://www.youtube.com/watch*',
  'https://www.youtube.com/results*',
  'https://www.youtube.com/feed/subscriptions*',
  'https://www.youtube.com/youtubei/v1/browse*',
  'https://www.youtube.com/youtubei/v1/search*',
  'https://www.youtube.com/youtubei/v1/next*',
];

const MAX_DEBUG_ENTRIES_PER_TAB = 500;

const EXPLICIT_BROWSE_SCOPES = {
  FEwhat_to_watch: 'home',
  FEsubscriptions: 'subscriptions',
};

/**
 * Decode `webRequest.onBeforeRequest` `requestBody.raw` bytes as JSON if present.
 * @param {any} requestBody
 * @returns {Record<string, any> | null}
 */
export function parseRequestBodyJson(requestBody) {
  const rawList = requestBody?.raw;
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  try {
    const decoder = new TextDecoder('utf-8');
    let text = '';
    for (const part of rawList) {
      if (part?.bytes) {
        text += decoder.decode(part.bytes, { stream: true });
      }
    }
    text += decoder.decode();
    if (!text.trim().startsWith('{')) return null;
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Derive a scope directly from a YouTube page URL pathname if it matches one of the 4 scopes.
 * @param {string | undefined | null} urlStr
 * @returns {'home' | 'watch_next' | 'search' | 'subscriptions' | null}
 */
export function inferScopeFromPageUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return null;
  try {
    const pathname = new URL(urlStr).pathname;
    if (pathname === '/' || pathname === '') return 'home';
    if (pathname.startsWith('/watch')) return 'watch_next';
    if (pathname.startsWith('/results')) return 'search';
    if (pathname.startsWith('/feed/subscriptions')) return 'subscriptions';
  } catch {
    return null;
  }
  return null;
}

/**
 * Deterministically classify a YouTube request into `{ kind, scope, isContinuation, explicitScope }` or `null`.
 * `explicitScope` is true when URL or explicit `browseId` locks the scope (`search`, `watch_next`,
 * `FEwhat_to_watch`, `FEsubscriptions`); `false` only for ambiguous `/browse` continuations or unreadable bodies.
 *
 * @param {{
 *   url: string,
 *   type: string,
 *   bodyJson?: Record<string, any> | null,
 *   tabScope?: 'home' | 'watch_next' | 'search' | 'subscriptions' | null
 * }} info
 * @returns {{ kind: 'html' | 'json', scope: 'home' | 'watch_next' | 'search' | 'subscriptions', isContinuation: boolean, explicitScope: boolean } | null}
 */
export function classifyYouTubeRequest({ url, type, bodyJson = null, tabScope = null }) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }
  const pathname = parsedUrl.pathname;

  if (type === 'main_frame') {
    const scope = inferScopeFromPageUrl(url);
    if (!scope) return null;
    return { kind: 'html', scope, isContinuation: false, explicitScope: true };
  }

  if (type === 'xmlhttprequest') {
    const hasContinuation = typeof bodyJson?.continuation === 'string' && bodyJson.continuation.length > 0;
    if (pathname.startsWith('/youtubei/v1/search')) {
      return { kind: 'json', scope: 'search', isContinuation: hasContinuation, explicitScope: true };
    }
    if (pathname.startsWith('/youtubei/v1/next')) {
      return { kind: 'json', scope: 'watch_next', isContinuation: hasContinuation, explicitScope: true };
    }
    if (pathname.startsWith('/youtubei/v1/browse')) {
      const browseId = typeof bodyJson?.browseId === 'string' ? bodyJson.browseId : '';
      if (browseId && Object.hasOwn(EXPLICIT_BROWSE_SCOPES, browseId)) {
        return {
          kind: 'json',
          scope: /** @type {'home' | 'subscriptions'} */ (EXPLICIT_BROWSE_SCOPES[browseId]),
          isContinuation: hasContinuation,
          explicitScope: true,
        };
      }
      if (browseId && !hasContinuation) {
        // Explicit non-target browse page (channel UC..., FElibrary, FEhistory, FEtrending, VL..., PL..., etc.)
        return null;
      }
      if (hasContinuation || !bodyJson || !browseId) {
        const inherited = tabScope === 'subscriptions' || tabScope === 'home' ? tabScope : 'home';
        return { kind: 'json', scope: inherited, isContinuation: hasContinuation, explicitScope: false };
      }
      return null;
    }
  }

  return null;
}

/**
 * Merge `ArrayBuffer[]` chunks into a single `Uint8Array`.
 * @param {ArrayBuffer[]} chunks
 * @returns {Uint8Array}
 */
function concatChunks(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(new Uint8Array(c), offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Detect whether an ambiguous `/browse` JSON payload is actually a non-target browse page
 * (e.g. channel header, library, playlist, or history) when `bodyJson` was unavailable.
 * @param {Record<string, any>} rawJson
 * @param {boolean} isCont
 * @returns {boolean}
 */
function looksLikeNonTargetBrowseJson(rawJson, isCont) {
  if (isCont) return false;
  const header = rawJson?.header;
  if (!header || typeof header !== 'object') return false;
  if (
    header.c4TabbedHeaderRenderer ||
    header.pageHeaderRenderer ||
    header.carouselHeaderRenderer ||
    header.playlistHeaderRenderer
  ) {
    return true;
  }
  return false;
}

/**
 * Create the Firefox MV2 network-layer filter pipeline controller.
 *
 * @param {{
 *   ensureReady?: () => Promise<void>,
 *   getActiveConfig: () => Promise<{ enabled: boolean, profile: Record<string, any> }>,
 *   ytHistory: { queryState: (p: any) => Promise<any>, recordImpressions: (p: any) => Promise<any> },
 *   ytFeedback: { blockChannel: (p: any) => any, sendNotInterested: (p: any) => any, flushNext: (p: any) => Promise<any> },
 *   onApiContext?: (ctx: { context: Record<string, any> | null, api_key: string | null }) => void,
 *   onRuntimeStateChanged?: (state: { tabs: Record<string, any>, last_youtube_tab_id: number | null, last_known_locale: string }) => void,
 *   getTabSummary: (tabId: number) => any,
 *   setTabSummary: (tabId: number, summary: any) => void,
 *   notifyTabBatch?: (tabId: number, payload: Record<string, any>) => void,
 *   log: { info: (msg: string, meta?: any) => void, error: (msg: string, meta?: any) => void }
 * }} deps
 */
export function createNetInterceptor(deps) {
  /** @type {Map<number, ReturnType<typeof createYtFilter>>} */
  const tabFilters = new Map();
  /** @type {Map<number, 'home' | 'watch_next' | 'search' | 'subscriptions'>} */
  const tabScopes = new Map();
  /** @type {Map<number, string>} */
  const tabLocales = new Map();
  /** @type {number | null} */
  let lastYoutubeTabId = null;
  /** @type {string} */
  let lastKnownLocale = 'en';

  /** @param {number} tabId */
  function getOrCreateFilter(tabId) {
    let filter = tabFilters.get(tabId);
    if (!filter) {
      filter = createYtFilter();
      tabFilters.set(tabId, filter);
    }
    return filter;
  }

  /**
   * Export compact runtime state for `browser.storage.session` persistence.
   */
  function exportRuntimeState() {
    /** @type {Record<string, { scope: string | null, locale: string, seen_ids: string[] }>} */
    const tabs = {};
    const allIds = new Set([...tabFilters.keys(), ...tabScopes.keys(), ...tabLocales.keys()]);
    for (const id of allIds) {
      if (id < 0) continue;
      const filter = tabFilters.get(id);
      const seenIds = filter ? filter.exportSeenIds() : [];
      tabs[String(id)] = {
        scope: tabScopes.get(id) || null,
        locale: tabLocales.get(id) || lastKnownLocale || 'en',
        seen_ids: seenIds.slice(-MAX_SEEN_IN_PAGE),
      };
    }
    return {
      tabs,
      last_youtube_tab_id: lastYoutubeTabId,
      last_known_locale: lastKnownLocale,
    };
  }

  /**
   * Hydrate runtime state restored from `browser.storage.session` after Event Page wakeup.
   * @param {any} saved
   */
  function hydrateRuntimeState(saved) {
    if (!saved || typeof saved !== 'object') return;
    if (typeof saved.last_youtube_tab_id === 'number' && saved.last_youtube_tab_id >= 0) {
      lastYoutubeTabId = saved.last_youtube_tab_id;
    }
    if (typeof saved.last_known_locale === 'string' && saved.last_known_locale) {
      lastKnownLocale = saved.last_known_locale;
    }
    if (saved.tabs && typeof saved.tabs === 'object') {
      for (const [k, entry] of Object.entries(saved.tabs)) {
        const tid = Number.parseInt(k, 10);
        if (!Number.isFinite(tid) || tid < 0 || !entry || typeof entry !== 'object') continue;
        if (entry.scope) tabScopes.set(tid, entry.scope);
        if (typeof entry.locale === 'string' && entry.locale) tabLocales.set(tid, entry.locale);
        if (Array.isArray(entry.seen_ids) && entry.seen_ids.length > 0) {
          const f = getOrCreateFilter(tid);
          f.hydrateSeenIds(entry.seen_ids);
        }
      }
    }
  }

  function notifyRuntimePersist() {
    if (deps.onRuntimeStateChanged) {
      deps.onRuntimeStateChanged(exportRuntimeState());
    }
  }

  /** @param {number} tabId */
  function removeTab(tabId) {
    tabFilters.delete(tabId);
    tabScopes.delete(tabId);
    tabLocales.delete(tabId);
    if (lastYoutubeTabId === tabId) lastYoutubeTabId = null;
    notifyRuntimePersist();
  }

  /**
   * Resolve the true YouTube tab without cross-tab pollution when Service Worker dispatches `tabId === -1`.
   * Checks `documentUrl` / `originUrl` first, then URL pathname matching target scope, falling back to
   * `ephemeral: true` when no unambiguous tab exists so filtering still protects the response without
   * mutating another tab's state.
   *
   * @param {{ tabId?: number, documentUrl?: string, originUrl?: string }} details
   * @param {string | string[]} scopeHint
   * @returns {Promise<{ tabId: number, ephemeral: boolean, tabUrl?: string | null }>}
   */
  async function resolveEffectiveTabId(details, scopeHint) {
    const allowedScopes = Array.isArray(scopeHint) ? scopeHint : [scopeHint];
    const rawTabId = typeof details?.tabId === 'number' ? details.tabId : -1;
    if (rawTabId >= 0) {
      lastYoutubeTabId = rawTabId;
      return { tabId: rawTabId, ephemeral: false, tabUrl: details.documentUrl || details.originUrl || null };
    }

    const sourceUrl = details?.documentUrl || details?.originUrl || null;
    if (typeof browser !== 'undefined' && browser.tabs?.query) {
      try {
        const ytTabs = await browser.tabs.query({ url: 'https://www.youtube.com/*' });
        if (Array.isArray(ytTabs) && ytTabs.length > 0) {
          if (sourceUrl) {
            let srcParsed = null;
            try {
              srcParsed = new URL(sourceUrl);
            } catch {
              srcParsed = null;
            }
            if (srcParsed) {
              const exactMatches = ytTabs.filter((t) => {
                if (!t.url) return false;
                try {
                  const tu = new URL(t.url);
                  return tu.pathname === srcParsed.pathname && tu.search === srcParsed.search;
                } catch {
                  return false;
                }
              });
              if (exactMatches.length > 0) {
                const chosen = exactMatches.find((t) => t.active) || exactMatches[0];
                if (chosen?.id !== undefined) {
                  lastYoutubeTabId = chosen.id;
                  return { tabId: chosen.id, ephemeral: false, tabUrl: chosen.url || null };
                }
              }

              const pathMatches = ytTabs.filter((t) => {
                if (!t.url) return false;
                try {
                  return new URL(t.url).pathname === srcParsed.pathname;
                } catch {
                  return false;
                }
              });
              if (pathMatches.length > 0) {
                const chosen = pathMatches.find((t) => t.active) || pathMatches[0];
                if (chosen?.id !== undefined) {
                  lastYoutubeTabId = chosen.id;
                  return { tabId: chosen.id, ephemeral: false, tabUrl: chosen.url || null };
                }
              }
            }
          }

          // Match tabs whose URL scope matches `allowedScopes` (never attribute `/results` to a Home tab)
          const scopeMatches = ytTabs.filter((t) => allowedScopes.includes(inferScopeFromPageUrl(t.url)));
          if (scopeMatches.length > 0) {
            const chosen = scopeMatches.find((t) => t.active) || scopeMatches[0];
            if (chosen?.id !== undefined) {
              lastYoutubeTabId = chosen.id;
              return { tabId: chosen.id, ephemeral: false, tabUrl: chosen.url || null };
            }
          }
        }
      } catch {
        // Fall through to cached check.
      }
    }

    if (lastYoutubeTabId !== null && lastYoutubeTabId >= 0) {
      const cachedScope = tabScopes.get(lastYoutubeTabId);
      if (!cachedScope || allowedScopes.includes(cachedScope)) {
        return { tabId: lastYoutubeTabId, ephemeral: false, tabUrl: null };
      }
    }

    return { tabId: -1, ephemeral: true, tabUrl: null };
  }

  /**
   * Queue constructive feedback ONLY when `outcomes[i]` matched channel/content rules
   * (never on intra-page duplicates, history cooling, or flag rules).
   *
   * @param {Array<Record<string, any>>} cards
   * @param {Array<{ status: string, reason: string }>} outcomes
   * @param {Record<string, any>} profile
   */
  function enqueueConstructiveFeedback(cards, outcomes, profile) {
    const fb = profile.feedback || {};
    if (!fb.enabled) return;

    for (let i = 0; i < cards.length; i += 1) {
      const outcome = outcomes[i];
      if (!outcome || outcome.status !== 'rules') continue;
      const card = cards[i];
      if (outcome.reason === 'block_channel' && fb.on_block_channel && card.channel_id) {
        deps.ytFeedback.blockChannel({
          channel_id: card.channel_id,
          channel_name: card.channel_name,
          feedback_token: card.feedback_tokens?.dont_recommend_channel || card.feedback_tokens?.not_interested || null,
        });
      } else if (outcome.reason === 'content_rule' && fb.on_filter_rules) {
        deps.ytFeedback.sendNotInterested({
          video_id: card.video_id,
          feedback_token: card.feedback_tokens?.not_interested || null,
        });
      }
    }

    deps.ytFeedback.flushNext({ min_interval_ms: fb.min_interval_ms, max_per_minute: fb.max_per_minute }).catch(() => {});
  }

  /**
   * Run single-batch filtering against a decoded YouTube JSON payload (`ytInitialData` or API response).
   * Returns `{ strippedJson, notifyPayload }` (with `notifyPayload` dispatched AFTER `filter.close()`).
   *
   * @param {{
   *   tabId: number,
   *   ephemeral?: boolean,
   *   scope: 'home' | 'watch_next' | 'search' | 'subscriptions',
   *   isContinuation: boolean,
   *   rawJson: Record<string, any>,
   *   locale?: string | null
   * }} opts
   * @returns {Promise<{ strippedJson: Record<string, any> | null, notifyPayload: Record<string, any> | null }>}
   */
  async function processSingleBatch({ tabId, ephemeral = false, scope, isContinuation, rawJson, locale = null }) {
    const { enabled, profile } = await deps.getActiveConfig();
    if (typeof locale === 'string' && locale) {
      lastKnownLocale = locale;
      if (!ephemeral && tabId >= 0) tabLocales.set(tabId, locale);
    }
    const effectiveLocale = (!ephemeral && tabId >= 0 ? tabLocales.get(tabId) : null) || lastKnownLocale || 'en';

    if (!ephemeral && tabId >= 0) {
      tabScopes.set(tabId, scope);
      notifyRuntimePersist();
    }

    if (!enabled || !profile?.scopes?.[scope]) {
      return { strippedJson: null, notifyPayload: null };
    }

    const extracted = extractCardsWithRaw({ scope, raw_json: rawJson, locale: effectiveLocale });

    // Never wipe valid existing tabSummaries or seenInPage when an auxiliary empty batch arrives.
    if (extracted.cards.length === 0) {
      deps.log.info(
        `Net ${scope}${isContinuation ? ' (scroll)' : ' (init)'}: 0 cards extracted (locale=${effectiveLocale}, topKeys=${Object.keys(rawJson || {}).slice(0, 6).join(',')})`,
      );
      return { strippedJson: null, notifyPayload: null };
    }

    const ytFilter = ephemeral || tabId < 0 ? createYtFilter() : getOrCreateFilter(tabId);
    let summary = !ephemeral && tabId >= 0 ? deps.getTabSummary(tabId) : null;
    if (!isContinuation || !summary) {
      ytFilter.resetPage();
      summary = {
        scope,
        stats: { total: 0, kept: 0, excluded_duplicate: 0, excluded_history: 0, excluded_rules: 0 },
        batches_processed: 0,
        debug_entries: [],
        debug_logs: summary?.debug_logs || [],
        updated_at: Date.now(),
      };
    }

    const ids = extracted.cards.map((c) => c.video_id);
    const { entries } = await deps.ytHistory.queryState({ video_ids: ids });

    const evalRes = ytFilter.evaluateBatch({
      scope,
      cards: extracted.cards,
      history_entries: entries,
      profile,
      raw_nodes_by_id: extracted.raw_nodes_by_id,
      raw_nodes_by_index: extracted.raw_nodes,
    });

    // Skip recording synthetic ad IDs into long-lived ytHistory.
    const outcomes = evalRes.outcomes || [];
    const impressionIds = [];
    for (let i = 0; i < extracted.cards.length; i += 1) {
      if (outcomes[i]?.status === 'kept' && !extracted.cards[i].is_ad) {
        impressionIds.push(extracted.cards[i].video_id);
      }
    }

    if (profile.history_cache?.enabled && impressionIds.length > 0) {
      await deps.ytHistory.recordImpressions({
        video_ids: impressionIds,
        ttl_hours: profile.history_cache.ttl_hours ?? 168,
      });
    }

    enqueueConstructiveFeedback(extracted.cards, outcomes, profile);

    if (!ephemeral && tabId >= 0) {
      const nextStats = {
        total: (summary.stats?.total || 0) + evalRes.stats.total,
        kept: (summary.stats?.kept || 0) + evalRes.stats.kept,
        excluded_duplicate: (summary.stats?.excluded_duplicate || 0) + evalRes.stats.excluded_duplicate,
        excluded_history: (summary.stats?.excluded_history || 0) + evalRes.stats.excluded_history,
        excluded_rules: (summary.stats?.excluded_rules || 0) + evalRes.stats.excluded_rules,
      };

      // Emit batch debug entries in actual final display order (reranked #1..K first, then excluded),
      // carrying Rule-Table-aligned fields (rank, base_score, rule_weight, matched_rules).
      const batchDebugEntries = [];
      const rerankedByIdx = new Map(
        (Array.isArray(evalRes.reranked) ? evalRes.reranked : []).map((r) => [r.original_index, r]),
      );
      const droppedByIdx = new Map(
        (Array.isArray(evalRes.dropped) ? evalRes.dropped : []).map((d) => [d.original_index, d]),
      );
      const keptOrder = Array.isArray(evalRes.ranked_indices) ? evalRes.ranked_indices : [];
      const seenDebugIdx = new Set();
      const pushDebugCard = (cardIdx, rankPos = null) => {
        if (seenDebugIdx.has(cardIdx)) return;
        seenDebugIdx.add(cardIdx);
        const card = extracted.cards[cardIdx];
        if (!card) return;
        const o = outcomes[cardIdx] || { status: 'kept', reason: 'kept' };
        const rr = rerankedByIdx.get(cardIdx) || null;
        const dr = droppedByIdx.get(cardIdx) || null;
        const ageTag =
          typeof card.published_age_hours === 'number' ? `${Math.round(card.published_age_hours)}h` : 'age:?';
        const riskPart = typeof o.spam_risk === 'number' && o.spam_risk > 0 ? `R:${Math.round(o.spam_risk)}` : '';
        const matchedRules = Array.isArray(o.matched_rules)
          ? [...o.matched_rules]
          : dr?.dropped_by_rule_id
            ? [dr.dropped_by_rule_id]
            : [];
        const detail =
          o.status === 'kept'
            ? `${card.raw_type || 'video'}(${ageTag})${riskPart ? ` ${riskPart}` : ''}`
            : `${o.reason}${riskPart ? ` (${riskPart})` : ''}`;

        batchDebugEntries.push({
          video_id: card.video_id,
          title: String(card.title || '').slice(0, 80),
          outcome: o.status,
          detail,
          rank: o.status === 'kept' && typeof rankPos === 'number' ? rankPos : null,
          score: o.status === 'kept' && typeof o.score === 'number' ? o.score : null,
          base_score: o.status === 'kept' && typeof rr?.base_score === 'number' ? rr.base_score : null,
          rule_weight: o.status === 'kept' && typeof rr?.rule_weight === 'number' ? rr.rule_weight : null,
          rank_delta: o.status === 'kept' && typeof o.rank_delta === 'number' ? o.rank_delta : null,
          spam_risk: typeof o.spam_risk === 'number' ? o.spam_risk : null,
          tier: typeof o.tier === 'string' ? o.tier : null,
          pinned: Boolean(o.pinned),
          matched_rules: matchedRules,
        });
      };

      for (let pos = 0; pos < keptOrder.length; pos += 1) {
        pushDebugCard(keptOrder[pos], pos + 1);
      }
      for (let i = 0; i < extracted.cards.length; i += 1) {
        pushDebugCard(i, null);
      }

      // Prepend newest batch (preserving #1..K order inside each batch)
      const prevDebug = Array.isArray(summary.debug_entries) ? summary.debug_entries : [];
      const debugEntries = [...batchDebugEntries, ...prevDebug];
      const trimmedDebug =
        debugEntries.length > MAX_DEBUG_ENTRIES_PER_TAB ? debugEntries.slice(0, MAX_DEBUG_ENTRIES_PER_TAB) : debugEntries;
      const batchesProcessed = (summary.batches_processed || 0) + 1;

      deps.setTabSummary(tabId, {
        scope,
        stats: nextStats,
        batches_processed: batchesProcessed,
        debug_entries: trimmedDebug,
        debug_logs: summary.debug_logs || [],
        updated_at: Date.now(),
      });
      notifyRuntimePersist();
    }

    const rankMeta = evalRes.meta?.ranking_applied
      ? `, reranked=${evalRes.ranked_indices?.length ?? 0}, pin=${evalRes.meta.pinned}, ms=${evalRes.meta.elapsed_ms}`
      : '';
    deps.log.info(
      `Net ${scope}${isContinuation ? ' (scroll)' : ' (init)'} [${effectiveLocale}]: total=${evalRes.stats.total}, kept=${evalRes.stats.kept}, excluded=${evalRes.excluded_indices?.length ?? evalRes.excluded_video_ids.length}${rankMeta}${ephemeral ? ' (ephemeral)' : ''}`,
    );

    const notifyPayload =
      !ephemeral && tabId >= 0
        ? {
            type: 'youryt_batch_filtered',
            scope,
            is_continuation: isContinuation,
            kept: evalRes.stats.kept,
            total: evalRes.stats.total,
            has_continuation: Boolean(extracted.continuation_token),
            native_scroll: profile.native_scroll || { enabled: true, min_visible_cards: 12, max_auto_loads: 5 },
          }
        : null;

    const hasExclusions = Array.isArray(evalRes.excluded_indices)
      ? evalRes.excluded_indices.length > 0
      : evalRes.excluded_video_ids.length > 0;
    const rankedIndices = evalRes.meta?.ranking_applied && Array.isArray(evalRes.ranked_indices) ? evalRes.ranked_indices : null;
    let hasReorder = false;
    if (rankedIndices && rankedIndices.length > 1) {
      for (let r = 1; r < rankedIndices.length; r += 1) {
        if (rankedIndices[r] < rankedIndices[r - 1]) {
          hasReorder = true;
          break;
        }
      }
    }
    if (!hasExclusions && !hasReorder) {
      return { strippedJson: null, notifyPayload };
    }

    const transformed = emitTransformedJson(
      rawJson,
      extracted.ast,
      evalRes.excluded_video_ids,
      evalRes.excluded_indices || null,
      rankedIndices,
    );
    return { strippedJson: transformed.raw_json, notifyPayload };
  }

  /**
   * Register the `browser.webRequest.onBeforeRequest` listener in Firefox Background.
   */
  function installWebRequestListener() {
    if (!browser.webRequest?.filterResponseData) {
      deps.log.error('browser.webRequest.filterResponseData is unavailable in this runtime');
      return;
    }

    browser.webRequest.onBeforeRequest.addListener(
      (details) => {
        const rawTabId = typeof details.tabId === 'number' ? details.tabId : -1;
        const lookupTabId = rawTabId >= 0 ? rawTabId : (lastYoutubeTabId ?? -1);

        const bodyJson = details.type === 'xmlhttprequest' ? parseRequestBodyJson(details.requestBody) : null;
        const reqLocale = typeof bodyJson?.context?.client?.hl === 'string' ? bodyJson.context.client.hl : null;
        if (reqLocale) {
          lastKnownLocale = reqLocale;
          if (lookupTabId >= 0) tabLocales.set(lookupTabId, reqLocale);
        }
        if (bodyJson?.context && deps.onApiContext) {
          let apiKey = null;
          try {
            apiKey = new URL(details.url).searchParams.get('key');
          } catch {
            apiKey = null;
          }
          deps.onApiContext({ context: bodyJson.context, api_key: apiKey });
        }

        const classified = classifyYouTubeRequest({
          url: details.url,
          type: details.type,
          bodyJson,
          tabScope: lookupTabId >= 0 ? (tabScopes.get(lookupTabId) || null) : null,
        });
        if (!classified) return undefined;

        const filter = browser.webRequest.filterResponseData(details.requestId);
        /** @type {ArrayBuffer[]} */
        const chunks = [];
        const decoder = new TextDecoder('utf-8');
        const encoder = new TextEncoder();

        filter.ondata = (event) => {
          chunks.push(event.data);
        };

        filter.onstop = async () => {
          let wroteOutput = false;
          /** @type {{ tabId: number, payload: Record<string, any> } | null} */
          let pendingNotify = null;

          try {
            // Hydrate Event Page session state & config BEFORE reading tabScopes / resolving Service Worker tabs.
            if (deps.ensureReady) {
              await deps.ensureReady();
            }

            const combined = concatChunks(chunks);
            const text = decoder.decode(combined);

            if (classified.kind === 'html') {
              const scopeCandidates = classified.explicitScope ? classified.scope : ['home', 'subscriptions'];
              const resolved = await resolveEffectiveTabId(details, scopeCandidates);
              const cfg = extractYtcfgApiContext(text);
              if (deps.onApiContext && cfg.context) {
                deps.onApiContext(cfg);
              }
              const result = await patchInitialDataInHtml(text, async (initialData) => {
                const batchOut = await processSingleBatch({
                  tabId: resolved.tabId,
                  ephemeral: resolved.ephemeral,
                  scope: classified.scope,
                  isContinuation: false,
                  rawJson: initialData,
                  locale: cfg.hl,
                });
                if (batchOut.notifyPayload && !resolved.ephemeral && resolved.tabId >= 0) {
                  pendingNotify = { tabId: resolved.tabId, payload: batchOut.notifyPayload };
                }
                return batchOut.strippedJson;
              });
              if (!result.matched) {
                deps.log.info(`HTML main_frame (${classified.scope}): ytInitialData not found (len=${text.length})`);
              }
              if (result.patched) {
                filter.write(encoder.encode(result.html));
              } else {
                filter.write(combined);
              }
              wroteOutput = true;
            } else {
              const cleanJsonText = text.replace(/^\)\]\}'\s*/, '');
              const parsed = JSON.parse(cleanJsonText);
              const isContPayload = classified.isContinuation || hasContinuationEnvelope(parsed);

              // Preserve explicit scopes (`search`, `watch_next`, `FEwhat_to_watch`, `FEsubscriptions`).
              // Only resolve from hydrated tab state/URL when `/browse` was ambiguous (`explicitScope === false`).
              const scopeCandidates = classified.explicitScope ? classified.scope : ['home', 'subscriptions'];
              const resolved = await resolveEffectiveTabId(details, scopeCandidates);
              let effectiveScope = classified.scope;
              if (!classified.explicitScope) {
                const pageUrl = resolved.tabUrl || details.documentUrl || null;
                const urlScope = inferScopeFromPageUrl(pageUrl);
                // If the tab's actual URL is known and outside target scopes (e.g. /@channel, /feed/history, /playlist),
                // bypass filtering and clear stale tabScopes rather than misapplying old 'home' rules.
                if (pageUrl && urlScope === null) {
                  if (!resolved.ephemeral && resolved.tabId >= 0) tabScopes.delete(resolved.tabId);
                  filter.write(combined);
                  wroteOutput = true;
                  return;
                }
                if (!isContPayload && looksLikeNonTargetBrowseJson(parsed, isContPayload)) {
                  filter.write(combined);
                  wroteOutput = true;
                  return;
                }
                const hydratedTabScope = !resolved.ephemeral && resolved.tabId >= 0 ? tabScopes.get(resolved.tabId) : null;
                if (urlScope === 'home' || urlScope === 'subscriptions') {
                  effectiveScope = urlScope;
                } else if (hydratedTabScope === 'home' || hydratedTabScope === 'subscriptions') {
                  effectiveScope = hydratedTabScope;
                }
              }

              const batchOut = await processSingleBatch({
                tabId: resolved.tabId,
                ephemeral: resolved.ephemeral,
                scope: effectiveScope,
                isContinuation: isContPayload,
                rawJson: parsed,
                locale: reqLocale,
              });
              if (batchOut.notifyPayload && !resolved.ephemeral && resolved.tabId >= 0) {
                pendingNotify = { tabId: resolved.tabId, payload: batchOut.notifyPayload };
              }
              if (batchOut.strippedJson) {
                filter.write(encoder.encode(JSON.stringify(batchOut.strippedJson)));
              } else {
                filter.write(combined);
              }
              wroteOutput = true;
            }
          } catch (err) {
            deps.log.error(`StreamFilter fallback (${classified.kind}/${classified.scope}): ${err?.message || err}`);
            if (!wroteOutput) {
              for (const chunk of chunks) {
                try {
                  filter.write(chunk);
                } catch {
                  break;
                }
              }
            }
          } finally {
            try {
              filter.close();
            } catch {
              // Ignore if stream already transitioned.
            }
          }

          // Dispatch post-close tab notification so Isolated World sees the rendered/closed batch.
          if (pendingNotify && deps.notifyTabBatch) {
            deps.notifyTabBatch(pendingNotify.tabId, pendingNotify.payload);
          }
        };

        filter.onerror = () => {
          deps.log.error(`StreamFilter error (${classified.kind}/${classified.scope}): ${filter.error || 'unknown'}`);
          try {
            filter.disconnect();
          } catch {
            // Stream already failed/closed.
          }
        };

        return undefined;
      },
      {
        urls: YOUTUBE_NET_FILTER_URLS,
        types: ['main_frame', 'xmlhttprequest'],
      },
      ['blocking', 'requestBody'],
    );

    deps.log.info('Firefox webRequest.filterResponseData interceptor installed');
  }

  return Object.freeze({
    installWebRequestListener,
    processSingleBatch,
    exportRuntimeState,
    hydrateRuntimeState,
    removeTab,
  });
}
