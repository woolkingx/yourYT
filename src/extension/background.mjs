/**
 * @fileoverview MV2 Persistent Background Orchestrator (`background.mjs`).
 * Stateless coordinator instantiating the 6 canonical `yt.*` domain objects (`yt.adapter`,
 * `yt.history`, `yt.profile`, `yt.filter`, `yt.feedback`, `yt.ui`)—with zero shadow mutable state
 * duplicated from domain objects—registering 100% of declared schema contracts on `rpc2`
 * dispatcher, enforcing per-tab serialization locks, and running the 5-stage pipeline strictly via `dispatcher.call`.
 */

import { createLogger } from '../core/logger.mjs';
import { createRpcDispatcher, createRpcFailure, RPC2_ERROR_CODES } from '../core/rpc2.mjs';
import { createSchemaRegistry } from '../core/schema-validator.mjs';
import { YtAdapter } from '../yt/adapter/adapter.mjs';
import { YtFeedback } from '../yt/feedback/feedback.mjs';
import { YtFilter } from '../yt/filter/filter.mjs';
import { YtHistory } from '../yt/history/history.mjs';
import { YtProfile } from '../yt/profile/profile.mjs';
import { YtUi } from '../yt/ui/ui.mjs';
import { IdbHistoryStore } from './idb-history-store.mjs';
import { installNetworkInterceptor } from './net-interceptor.mjs';

const PROFILE_STORAGE_KEY = 'youryt_profiles_v2';
const ENABLED_STORAGE_KEY = 'youryt_enabled';
const FEEDBACK_STORAGE_KEY = 'youryt_feedback_state_v1';
const PRUNE_ALARM_NAME = 'youryt_history_prune';
const CONTENT_SCRIPT_ALLOWED_RPC = new Set([
  'yt.history.markShown',
  'yt.history.markPicked',
  'yt.history.markWatched',
  'yt.ui.getPageSummary',
  'yt.ui.appendLog',
]);

const SCHEMA_FILES = [
  'schemas/rpc2.schema.json',
  'schemas/video-card.schema.json',
  'schemas/filter-profile.schema.json',
  'schemas/legacy-profile.schema.json',
  'schemas/methods/yt.adapter.schema.json',
  'schemas/methods/yt.history.schema.json',
  'schemas/methods/yt.profile.schema.json',
  'schemas/methods/yt.filter.schema.json',
  'schemas/methods/yt.feedback.schema.json',
  'schemas/methods/yt.ui.schema.json',
];

async function loadSchemas() {
  const results = await Promise.all(
    SCHEMA_FILES.map(async (rel) => {
      try {
        const url = browser.runtime.getURL(rel);
        const res = await globalThis.fetch(url);
        return res.ok ? await res.json() : null;
      } catch (err) {
        console.error(`[yourYT] Failed loading schema ${rel}:`, err);
        return null;
      }
    }),
  );
  return createSchemaRegistry(results.filter(Boolean));
}

/**
 * Bootstrap extension background runtime inside Firefox MV2 persistent ESM background.
 * Registers listeners synchronously while awaiting storage/schema hydration via `readyPromise`.
 */
function main() {
  const schemaMap = new Map();
  const dispatcher = createRpcDispatcher({ schemaMap });
  let isReady = false;

  const profileStoragePort = {
    async loadAll() {
      const stored = await browser.storage.local.get(PROFILE_STORAGE_KEY);
      const val = stored?.[PROFILE_STORAGE_KEY];
      if (val && typeof val === 'object') return val;
      return { active_profile_id: 'default', profiles: [] };
    },
    async saveAll(state) {
      await browser.storage.local.set({ [PROFILE_STORAGE_KEY]: state });
    },
  };

  const ytProfile = new YtProfile({
    storagePort: profileStoragePort,
    schemaMap,
  });

  const getActiveTtlHours = () =>
    Number(ytProfile.getActiveStateSnapshot().active_profile?.history_cache?.ttl_hours ?? 168);

  const idbStore = new IdbHistoryStore();
  const ytHistory = new YtHistory({
    persistencePort: idbStore,
    getTtlHours: getActiveTtlHours,
  });

  const ytFeedback = new YtFeedback({
    fetchPort: (url, init) => globalThis.fetch(url, init),
    storagePort: {
      async loadState() {
        const stored = await browser.storage.local.get(FEEDBACK_STORAGE_KEY);
        return stored?.[FEEDBACK_STORAGE_KEY] || null;
      },
      async saveState(state) {
        await browser.storage.local.set({ [FEEDBACK_STORAGE_KEY]: state });
      },
    },
    timerPort: {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (h) => globalThis.clearTimeout(h),
    },
    onBlockedVideo: async (videoId) => {
      await dispatcher.call('yt.history.markBlocked', {
        video_id: videoId,
        blocked: true,
        ttl_hours: getActiveTtlHours(),
      });
    },
    getConfig: () => ytProfile.getActiveStateSnapshot().active_profile?.feedback || {},
  });

  const ytAdapter = new YtAdapter({
    onApiContext: (ctx) => ytFeedback.setApiContext(ctx),
  });

  const ytFilter = new YtFilter();

  const ytUi = new YtUi({
    getActiveProfileState: () => ytProfile.getActiveStateSnapshot(),
    onEnabledChanged: async (val) => {
      await browser.storage.local.set({ [ENABLED_STORAGE_KEY]: Boolean(val) });
    },
  });

  const bgLog = createLogger('background', (line) => {
    const lvl = line.includes('[ERROR]') ? 'error' : line.includes('[WARN]') ? 'warn' : 'info';
    ytUi.appendLog({ level: lvl, scope: 'background', line });
  });

  // Register 100% of declared schema methods across all 6 domain objects
  dispatcher.register('yt.adapter.classifyRequest', (p) => ytAdapter.classifyRequest(p));
  dispatcher.register('yt.adapter.extractCards', (p) => ytAdapter.extractCards(p));
  dispatcher.register('yt.adapter.transformFeed', (p) => ytAdapter.transformFeed(p));

  dispatcher.register('yt.history.queryState', (p) => ytHistory.queryState(p));
  dispatcher.register('yt.history.recordBatch', (p) => ytHistory.recordBatch(p));
  dispatcher.register('yt.history.markShown', (p) => ytHistory.markShown({
    ...p,
    ttl_hours: p?.ttl_hours ?? getActiveTtlHours(),
  }));
  dispatcher.register('yt.history.markPicked', (p) => ytHistory.markPicked({
    ...p,
    ttl_hours: p?.ttl_hours ?? getActiveTtlHours(),
  }));
  dispatcher.register('yt.history.markWatched', (p) => ytHistory.markWatched({
    ...p,
    ttl_hours: p?.ttl_hours ?? getActiveTtlHours(),
  }));
  dispatcher.register('yt.history.markBlocked', (p) => ytHistory.markBlocked({
    ...p,
    ttl_hours: p?.ttl_hours ?? getActiveTtlHours(),
  }));
  dispatcher.register('yt.history.listRecords', (p) => ytHistory.listRecords(p));
  dispatcher.register('yt.history.clearRecords', (p) => ytHistory.clearRecords(p));
  dispatcher.register('yt.history.exportImport', (p) => ytHistory.exportImport(p));
  dispatcher.register('yt.history.pruneExpired', (p) => ytHistory.pruneExpired(p));

  dispatcher.register('yt.profile.list', () => ytProfile.list());
  dispatcher.register('yt.profile.switchActive', (p) => ytProfile.switchActive(p));
  dispatcher.register('yt.profile.upsert', (p) => ytProfile.upsert(p));
  dispatcher.register('yt.profile.exportImport', (p) => ytProfile.exportImport(p));
  dispatcher.register('yt.profile.legacyImport', (p) => ytProfile.legacyImport(p));
  dispatcher.register('yt.profile.validateRule', (p) => ytProfile.validateRule(p));
  dispatcher.register('yt.profile.detectConflicts', (p) => ytProfile.detectConflicts(p));
  dispatcher.register('yt.profile.getDefaults', (p) => ytProfile.getDefaults(p));

  dispatcher.register('yt.filter.evaluateBatch', (p) => ytFilter.evaluateBatch(p));
  dispatcher.register('yt.filter.resetPage', (p) => ytFilter.resetPage(p));
  dispatcher.register('yt.filter.exportState', (p) => ytFilter.exportState(p));
  dispatcher.register('yt.filter.hydrateState', (p) => ytFilter.hydrateState(p));

  dispatcher.register('yt.feedback.sendNotInterested', (p) => ytFeedback.sendNotInterested(p));
  dispatcher.register('yt.feedback.blockChannel', (p) => ytFeedback.blockChannel(p));
  dispatcher.register('yt.feedback.flushNext', (p) => ytFeedback.flushNext(p));
  dispatcher.register('yt.feedback.getStats', () => ytFeedback.getStats());

  dispatcher.register('yt.ui.getPageSummary', (p) => ytUi.getPageSummary(p));
  dispatcher.register('yt.ui.setEnabled', (p) => ytUi.setEnabled(p));
  dispatcher.register('yt.ui.clearDebug', (p) => ytUi.clearDebug(p));
  dispatcher.register('yt.ui.appendLog', (p) => ytUi.appendLog(p));

  // Hydrate schemas + persisted profile + enabled flag asynchronously behind `readyPromise`
  const readyPromise = (async () => {
    try {
      const loadedMap = await loadSchemas();
      for (const [k, v] of loadedMap.entries()) {
        schemaMap.set(k, v);
      }
      const enabledRes = await browser.storage.local.get(ENABLED_STORAGE_KEY);
      if (typeof enabledRes?.[ENABLED_STORAGE_KEY] === 'boolean') {
        ytUi.hydrateEnabled(enabledRes[ENABLED_STORAGE_KEY]);
      }
      await ytProfile.list();
      await dispatcher.call('yt.history.pruneExpired', {});
    } catch (err) {
      bgLog.error(`Bootstrap hydration error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      isReady = true;
    }
  })();

  // Per-tab async serialization lock to prevent race between initial HTML & early continuations
  /** @type {Map<number, Promise<unknown>>} */
  const tabLocks = new Map();

  function runTabSerialized(tabId, taskFn) {
    const prev = tabLocks.get(tabId) || Promise.resolve();
    const next = prev.then(taskFn, taskFn).finally(() => {
      if (tabLocks.get(tabId) === next) {
        tabLocks.delete(tabId);
      }
    });
    tabLocks.set(tabId, next);
    return next;
  }

  // Forward browser tab lifecycle events cleanly to owning domain objects
  browser.tabs?.onRemoved?.addListener((tabId) => {
    ytUi.markTabClosed(tabId);
    tabLocks.delete(tabId);
    void dispatcher.call('yt.filter.resetPage', { tab_id: tabId }).catch(() => {});
  });

  browser.tabs?.onActivated?.addListener((activeInfo) => {
    if (typeof activeInfo?.tabId === 'number') {
      ytUi.onTabActivated(activeInfo.tabId);
    }
  });

  if (browser.alarms) {
    browser.alarms.create(PRUNE_ALARM_NAME, { periodInMinutes: 60 });
    browser.alarms.onAlarm.addListener((alarm) => {
      if (alarm?.name === PRUNE_ALARM_NAME) {
        void dispatcher.call('yt.history.pruneExpired', {}).catch(() => {});
        void dispatcher.call('yt.feedback.flushNext', {}).catch(() => {});
      }
    });
  }

  // Install MV2 StreamFilter network interceptor calling the canonical 5-stage RPC2 sequence
  installNetworkInterceptor({
    isReady: () => isReady,
    isEnabled: () => ytUi.isEnabled(),
    isScopeEnabled: (scope) => Boolean(ytProfile.getActiveStateSnapshot().active_profile?.scopes?.[scope]),
    getTabScope: (tabId) => ytUi.getTabScope(tabId),
    classifyRequest: (params) => ytAdapter.classifyRequest(params),
    onMainFrameNavigation: (tabId, _url, scope) => {
      ytUi.markTabActive(tabId, { clearSummary: true, ...(scope ? { scope } : {}) });
    },
    onNonTargetOrDisabledNavigation: (tabId) => {
      ytUi.clearTabSummary(tabId);
    },
    onApiContext: (ctx) => ytFeedback.setApiContext(ctx),
    logError: (msg) => {
      console.error(`[yourYT] [net] ${msg}`);
      ytUi.appendLog({ level: 'error', scope: 'net', line: msg });
    },
    onFilterPayload: ({ tabId, ephemeral, url, kind, scope, isContinuation, rawText, locale }) => {
      return runTabSerialized(tabId, async () => {
        await readyPromise;
        if (!ytUi.isEnabled()) return { modified: false };
        if (tabId >= 0 && ytUi.isTabClosed(tabId)) return { modified: false };

        const profile = ytProfile.getActiveStateSnapshot().active_profile;
        if (!profile?.scopes?.[scope]) {
          if (!ephemeral && tabId >= 0) ytUi.clearTabSummary(tabId);
          return { modified: false };
        }

        // Stage 1: Adapter Parse (`yt.adapter.extractCards`)
        const extracted = await dispatcher.call('yt.adapter.extractCards', {
          kind,
          scope,
          raw_text: rawText,
          request_url: url,
          ...(locale ? { locale } : {}),
        });
        if (extracted.passthrough || !Array.isArray(extracted.cards) || extracted.cards.length === 0) {
          if (!ephemeral && tabId >= 0 && extracted.passthrough_reason === 'non_target_browse_page') {
            ytUi.clearTabSummary(tabId);
          }
          return { modified: false, passthrough: true };
        }

        const effectiveCont = isContinuation || Boolean(extracted.is_continuation);
        const isReload = Boolean(extracted.is_reload_command);
        const nonAdIds = extracted.cards
          .filter((c) => !c.is_ad && typeof c.video_id === 'string' && c.video_id)
          .map((c) => c.video_id);

        // Stage 2: Atomic History Load (`yt.history.queryState`)
        let historyRecords = {};
        if (profile.history_cache?.enabled && nonAdIds.length > 0) {
          const histRes = await dispatcher.call('yt.history.queryState', { video_ids: nonAdIds });
          historyRecords = histRes?.records || {};
        }

        // Stage 3: Filter, Dual-Count, & Re-rank (`yt.filter.evaluateBatch`)
        const evalRes = await dispatcher.call('yt.filter.evaluateBatch', {
          tab_id: ephemeral ? -1 : tabId,
          scope,
          is_continuation: effectiveCont,
          is_reload_command: isReload,
          cards: extracted.cards,
          profile,
          history_records: historyRecords,
        });

        // Stage 4: Transform & Emit Stream (`yt.adapter.transformFeed`)
        const transformed = await dispatcher.call('yt.adapter.transformFeed', {
          context_token: extracted.context_token,
          kind,
          exclude_indices: evalRes.excluded_indices || [],
          ranked_indices: evalRes.ranked_indices,
          preserve_continuation: true,
        });

        // Stage 5: Atomic History Write-Back & Side Channels (`yt.history`, `yt.feedback`, `yt.ui`)
        const postTasks = [];
        if (profile.history_cache?.enabled && evalRes.history_records_delta?.length > 0) {
          postTasks.push(
            dispatcher.call('yt.history.recordBatch', {
              records: evalRes.history_records_delta,
              ttl_hours: Number(profile.history_cache?.ttl_hours ?? 168),
            }),
          );
        }

        for (const cand of evalRes.feedback_candidates || []) {
          if (cand.feedback_type === 'dont_recommend_channel' && cand.channel_id) {
            postTasks.push(
              dispatcher.call('yt.feedback.blockChannel', {
                channel_id: cand.channel_id,
                video_id: cand.video_id,
                feedback_token: cand.feedback_token,
                reason: cand.reason,
              }),
            );
          } else {
            postTasks.push(
              dispatcher.call('yt.feedback.sendNotInterested', {
                video_id: cand.video_id,
                feedback_token: cand.feedback_token,
                reason: cand.reason,
              }),
            );
          }
        }

        await Promise.allSettled(postTasks);

        if (!ephemeral && tabId >= 0 && !ytUi.isTabClosed(tabId)) {
          ytUi.recordTabBatch({
            tab_id: tabId,
            scope,
            is_continuation: effectiveCont,
            is_reload_command: isReload,
            stats: evalRes.stats,
            decisions: evalRes.decisions,
          });
          ytUi.appendLog({
            level: 'info',
            scope: 'net',
            line: `${scope} (${kind}): recv=${evalRes.stats.received} kept=${evalRes.stats.kept} filtered=${evalRes.stats.filtered}`,
          });
          browser.tabs
            .sendMessage(tabId, {
              type: 'youryt_batch_filtered',
              scope,
              native_scroll: profile.native_scroll,
            })
            .catch(() => {});
        }

        return {
          modified: Boolean(transformed.modified),
          ...(transformed.output_text ? { outputText: transformed.output_text } : {}),
        };
      });
    },
  });

  // Expose runtime RPC2 listener to Isolated World, Popup, and Options pages
  const extensionOrigin = browser.runtime.getURL('');
  browser.runtime.onMessage.addListener((message, sender) => {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return;
    const isExtensionUiSender = typeof sender?.url === 'string' && sender.url.startsWith(extensionOrigin);
    if (!isExtensionUiSender && !CONTENT_SCRIPT_ALLOWED_RPC.has(message.method)) {
      return Promise.resolve(
        createRpcFailure(
          message.id ?? null,
          RPC2_ERROR_CODES.METHOD_NOT_FOUND,
          `Method "${String(message.method || '')}" is not permitted from content script`,
        ),
      );
    }
    if (
      message.method === 'yt.ui.getPageSummary' &&
      !isExtensionUiSender &&
      sender?.tab?.id >= 0 &&
      (message.params?.tab_id === undefined || message.params?.tab_id === null)
    ) {
      message = {
        ...message,
        params: { ...(message.params || {}), tab_id: sender.tab.id },
      };
    }
    return readyPromise.then(() => dispatcher.handleRpc(message));
  });

  bgLog.info('MV2 persistent background ready (6 domain objects, 100% rpc2 parity)');
}

main();
