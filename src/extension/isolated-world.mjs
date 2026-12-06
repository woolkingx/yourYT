import { createLogger } from '../core/logger.mjs';
import { createYtFilter, matchFilterRules } from '../domain/yt-filter.mjs';
import { createYtHistory } from '../domain/yt-history.mjs';
import { extractCardsWithRaw, ytAdapter } from '../youtube/yt-adapter.mjs';
import { createYtBackfill } from '../youtube/yt-backfill.mjs';
import { createYtFeedback } from '../youtube/yt-feedback.mjs';
import { createIdbHistoryPort } from './idb-history-store.mjs';

const CHANNEL = 'yourYT_bridge';

const isoLog = createLogger('isolated', (line) => {
  console.info(`[yourYT] ${line}`);
  browser.runtime.sendMessage({ type: 'youryt_append_log', line }).catch(() => {});
});
isoLog.info(`Isolated World loaded on ${window.location.pathname}`);

let rpcSeq = 1;
const pendingMainExec = new Map();

/**
 * Send an RPC2 request to the background script.
 * @param {string} method
 * @param {Record<string, unknown>} params
 */
async function callBackground(method, params) {
  const res = await browser.runtime.sendMessage({
    jsonrpc: '2.0',
    id: `iso_${rpcSeq++}`,
    method,
    params,
  });
  if (res?.error) throw new Error(res.error.message || 'Background RPC error');
  return res?.result;
}

/**
 * Send an execution command to Main World (e.g. `fetchContinuation`, `sendFeedback`).
 * @param {string} method
 * @param {Record<string, unknown>} params
 */
function callMainWorld(method, params) {
  const id = `iso_mw_${rpcSeq++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingMainExec.delete(id);
      reject(new Error(`Timeout waiting for Main World ${method}`));
    }, 10000);
    pendingMainExec.set(id, { resolve, reject, timer });
    window.postMessage(
      {
        channel: CHANNEL,
        direction: 'isolated_to_main_exec',
        rpc: { jsonrpc: '2.0', id, method, params },
      },
      window.location.origin,
    );
  });
}

const ytFilter = createYtFilter();
const ytHistory = createYtHistory({ persistencePort: createIdbHistoryPort() });
const ytFeedback = createYtFeedback({
  sendFeedbackRequest: async (token) => {
    const res = await callMainWorld('yt.internal.sendFeedback', { feedback_token: token });
    return res || { ok: false, status: 0 };
  },
});

const ytBackfill = createYtBackfill({
  fetchContinuation: async (token) => {
    const res = await callMainWorld('yt.internal.fetchContinuation', { token });
    return res?.raw_json || null;
  },
  extractCardsWithRaw,
  queryHistoryState: async (ids) => {
    const res = await ytHistory.queryState({ video_ids: ids });
    return res.entries;
  },
  evaluateBatch: (p) => ytFilter.evaluateBatch(p),
});

let currentStats = { total: 0, kept: 0, excluded_duplicate: 0, excluded_history: 0, excluded_rules: 0 };
let currentBackfillPages = 0;
/** @type {Array<{ video_id: string, title: string, outcome: 'kept' | 'duplicate' | 'history' | 'rules', detail: string }>} */
let currentDebugEntries = [];

/**
 * Push compact `exclude_video_ids` + `enabled` state to Main World synchronous mirror.
 */
async function syncMainWorldMirror() {
  try {
    const summary = await callBackground('yt.ui.getPageSummary', {});
    const profile = summary.active_profile;
    const hCfg = profile.history_cache || {};
    const excludeIds = hCfg.enabled
      ? await ytHistory.getExcludeIds({
          max_impressions: hCfg.max_impressions ?? 2,
          exclude_picked: hCfg.exclude_picked !== false,
        })
      : [];

    window.postMessage(
      {
        channel: CHANNEL,
        direction: 'isolated_to_main_sync',
        enabled: summary.enabled,
        exclude_video_ids: excludeIds,
      },
      window.location.origin,
    );
  } catch {
    // Non-fatal during startup.
  }
}

/**
 * Queue constructive feedback ONLY for `block_channel_ids` or configured content `rules`,
 * never for `history_cache` or `picked`.
 * @param {Array<Record<string, any>>} cards
 * @param {Record<string, any>} rawNodesById
 * @param {Record<string, any>} profile
 */
function enqueueConstructiveFeedback(cards, rawNodesById, profile) {
  const fb = profile.feedback || {};
  if (!fb.enabled) return;

  for (const card of cards) {
    const reason = matchFilterRules(card, profile.rules || {}, rawNodesById[card.video_id]);
    if (reason === 'block_channel' && fb.on_block_channel && card.channel_id) {
      ytFeedback.blockChannel({
        channel_id: card.channel_id,
        channel_name: card.channel_name,
        feedback_token: card.feedback_tokens?.dont_recommend_channel || card.feedback_tokens?.not_interested || null,
      });
    } else if (reason === 'content_rule' && fb.on_filter_rules) {
      ytFeedback.sendNotInterested({
        video_id: card.video_id,
        feedback_token: card.feedback_tokens?.not_interested || null,
      });
    }
  }

  ytFeedback.flushNext({ min_interval_ms: fb.min_interval_ms, max_per_minute: fb.max_per_minute }).catch(() => {});
}

/**
 * Remove already-rendered DOM card containers for excluded video IDs
 * (used when `ytInitialData` hydration ran before async rule evaluation).
 * @param {string[]} excludedIds
 */
function pruneRenderedCardsByIds(excludedIds) {
  if (!Array.isArray(excludedIds) || excludedIds.length === 0) return;
  const idSet = new Set(excludedIds);
  const selectors = 'ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, yt-lockup-view-model, ytd-reel-item-renderer';
  for (const el of document.querySelectorAll(selectors)) {
    const link = el.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
    if (!link) continue;
    const vid = extractVideoIdFromAnchor(link);
    if (vid && idSet.has(vid)) {
      el.remove();
    }
  }
}

/**
 * Process a feed JSON payload through the full pipeline.
 * @param {{ scope: any, raw_json: Record<string, any>, strip: boolean }} opts
 */
async function runFeedPipeline({ scope, raw_json: rawJson, strip }) {
  const summary = await callBackground('yt.ui.getPageSummary', {});
  const profile = summary.active_profile;
  if (!summary.enabled || !profile?.scopes?.[scope]) {
    return { raw_json: strip ? rawJson : null };
  }

  const extracted = extractCardsWithRaw({ scope, raw_json: rawJson });
  const ids = extracted.cards.map((c) => c.video_id);
  const { entries } = await ytHistory.queryState({ video_ids: ids });

  const evalRes = ytFilter.evaluateBatch({
    scope,
    cards: extracted.cards,
    history_entries: entries,
    profile,
    raw_nodes_by_id: extracted.raw_nodes_by_id,
  });

  if (!strip && evalRes.excluded_video_ids.length > 0) {
    pruneRenderedCardsByIds(evalRes.excluded_video_ids);
  }

  currentStats = {
    total: currentStats.total + evalRes.stats.total,
    kept: currentStats.kept + evalRes.stats.kept,
    excluded_duplicate: currentStats.excluded_duplicate + evalRes.stats.excluded_duplicate,
    excluded_history: currentStats.excluded_history + evalRes.stats.excluded_history,
    excluded_rules: currentStats.excluded_rules + evalRes.stats.excluded_rules,
  };

  if (profile.history_cache?.enabled && evalRes.kept_video_ids.length > 0) {
    await ytHistory.recordImpressions({
      video_ids: evalRes.kept_video_ids,
      ttl_hours: profile.history_cache.ttl_hours ?? 168,
    });
  }

  enqueueConstructiveFeedback(extracted.cards, extracted.raw_nodes_by_id, profile);

  let finalJson = rawJson;
  if (strip && evalRes.excluded_video_ids.length > 0) {
    finalJson = ytAdapter.stripCards({
      scope,
      raw_json: rawJson,
      exclude_video_ids: evalRes.excluded_video_ids,
    }).raw_json;
  }

  if (strip && profile.backfill?.enabled && evalRes.kept_video_ids.length < (profile.backfill.min_cards ?? 16)) {
    const bf = await ytBackfill.fillIfNeeded({
      scope,
      kept_count: evalRes.kept_video_ids.length,
      continuation_token: extracted.continuation_token,
      pages_fetched: 0,
      profile,
    });
    currentBackfillPages += bf.pages_fetched;
    const bfKeptIds = bf.kept_video_ids || [];
    if (profile.history_cache?.enabled && bfKeptIds.length > 0) {
      await ytHistory.recordImpressions({
        video_ids: bfKeptIds,
        ttl_hours: profile.history_cache.ttl_hours ?? 168,
      });
    }
    for (const p of bf.pages) {
      currentStats.total += p.stats.total;
      currentStats.kept += p.stats.kept;
      currentStats.excluded_duplicate += p.stats.excluded_duplicate;
      currentStats.excluded_history += p.stats.excluded_history;
      currentStats.excluded_rules += p.stats.excluded_rules;
    }
    if (bf.pages.length > 0) {
      finalJson = ytAdapter.mergeBackfillPages({
        scope,
        raw_json: finalJson,
        backfill_pages: bf.pages,
      });
    }
  }

  const keptSet = new Set(evalRes.kept_video_ids);
  for (const card of extracted.cards) {
    let outcome = 'kept';
    const ageTag = typeof card.published_age_hours === 'number' ? `${Math.round(card.published_age_hours)}h` : 'age:?';
    let detail = `${card.raw_type || 'video'}(${ageTag})`;
    if (!keptSet.has(card.video_id)) {
      const ruleReason = matchFilterRules(card, profile.rules || {}, extracted.raw_nodes_by_id[card.video_id]);
      if (ruleReason) {
        outcome = 'rules';
        detail = ruleReason;
      } else if (entries[card.video_id]) {
        outcome = 'history';
        detail = entries[card.video_id].picked ? 'picked' : `seen:${entries[card.video_id].seen_count}`;
      } else {
        outcome = 'duplicate';
        detail = 'intra_page';
      }
    }
    currentDebugEntries.push({
      video_id: card.video_id,
      title: String(card.title || '').slice(0, 60),
      outcome,
      detail,
    });
  }
  if (currentDebugEntries.length > 1000) {
    currentDebugEntries = currentDebugEntries.slice(-1000);
  }

  await browser.runtime.sendMessage({
    type: 'youryt_report_summary',
    scope,
    stats: currentStats,
    backfill_pages: currentBackfillPages,
    debug_entries: currentDebugEntries,
    debug_logs: isoLog.getLogs(),
  });
  isoLog.info(`Pipeline ${scope}: total=${evalRes.stats.total}, kept=${evalRes.stats.kept}, excluded=${evalRes.excluded_video_ids.length}`);

  await syncMainWorldMirror();
  return { raw_json: strip ? finalJson : null };
}

// Listen for Main World messages
window.addEventListener('message', async (event) => {
  if (event.source !== window || !event.data || event.data.channel !== CHANNEL) return;
  const msg = event.data;

  if (msg.direction === 'main_to_isolated_log' && typeof msg.line === 'string') {
    browser.runtime.sendMessage({ type: 'youryt_append_log', line: msg.line }).catch(() => {});
    return;
  }

  if (msg.direction === 'main_to_isolated_reply' && msg.rpc) {
    const entry = pendingMainExec.get(msg.rpc.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingMainExec.delete(msg.rpc.id);
    if (msg.rpc.error) entry.reject(new Error(msg.rpc.error.message || 'Main World error'));
    else entry.resolve(msg.rpc.result);
    return;
  }

  if (msg.direction === 'main_to_isolated' && msg.rpc) {
    const { id, method, params } = msg.rpc;
    try {
      let result = null;
      if (method === 'yt.internal.processInitialData') {
        result = await runFeedPipeline({ scope: params.scope, raw_json: params.raw_json, strip: false });
      } else if (method === 'yt.internal.processFeedResponse') {
        result = await runFeedPipeline({ scope: params.scope, raw_json: params.raw_json, strip: true });
      }
      window.postMessage(
        { channel: CHANNEL, direction: 'isolated_to_main_reply', rpc: { jsonrpc: '2.0', id, result } },
        window.location.origin,
      );
    } catch (err) {
      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'isolated_to_main_reply',
          rpc: { jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } },
        },
        window.location.origin,
      );
    }
  }
});

// Picked detection (middle-click or Ctrl/Cmd+click on video links)
function extractVideoIdFromAnchor(target) {
  const anchor = target instanceof Element ? target.closest('a[href]') : null;
  if (!anchor) return null;
  try {
    const url = new URL(anchor.getAttribute('href') || '', window.location.origin);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    if (url.pathname.startsWith('/shorts/')) return url.pathname.split('/')[2] || null;
  } catch {
    return null;
  }
  return null;
}

function handlePickEvent(event) {
  const isMiddleClick = event.type === 'auxclick' && event.button === 1;
  const isNewTabClick = event.type === 'click' && (event.ctrlKey || event.metaKey || event.shiftKey);
  if (!isMiddleClick && !isNewTabClick) return;
  const videoId = extractVideoIdFromAnchor(event.target);
  if (!videoId) return;
  ytHistory
    .markPicked({ video_id: videoId })
    .then(() => syncMainWorldMirror())
    .catch(() => {});
}

document.addEventListener('auxclick', handlePickEvent, { capture: true });
document.addEventListener('click', handlePickEvent, { capture: true });

// Reset page dedup & stats on SPA navigation start
window.addEventListener('yt-navigate-start', () => {
  ytFilter.resetPage();
  currentStats = { total: 0, kept: 0, excluded_duplicate: 0, excluded_history: 0, excluded_rules: 0 };
  currentBackfillPages = 0;
  currentDebugEntries = [];
  syncMainWorldMirror();
});

window.postMessage({ channel: CHANNEL, direction: 'isolated_to_main_ready' }, window.location.origin);
syncMainWorldMirror();
ytHistory.pruneExpired().catch(() => {});

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'youryt_reset_debug') {
    currentDebugEntries = [];
    isoLog.clear();
  }
});

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.youryt_profiles_bundle || changes.youryt_enabled) {
    syncMainWorldMirror();
  }
});
