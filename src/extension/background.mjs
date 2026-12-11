import { createSchemaRegistry } from '../core/schema-validator.mjs';
import { createRpcDispatcher } from '../core/rpc2.mjs';
import { createLogger } from '../core/logger.mjs';
import { createYtProfile } from '../domain/yt-profile.mjs';
import { createYtHistory } from '../domain/yt-history.mjs';
import { createYtFeedback } from '../youtube/yt-feedback.mjs';
import { createIdbHistoryPort } from './idb-history-store.mjs';
import { createNetInterceptor } from './net-interceptor.mjs';

const bgLog = createLogger('background');

const SCHEMA_PATHS = [
  'schemas/rpc2.schema.json',
  'schemas/video-card.schema.json',
  'schemas/filter-profile.schema.json',
  'schemas/methods/yt.adapter.schema.json',
  'schemas/methods/yt.history.schema.json',
  'schemas/methods/yt.profile.schema.json',
  'schemas/methods/yt.filter.schema.json',
  'schemas/methods/yt.feedback.schema.json',
  'schemas/methods/yt.ui.schema.json',
];

async function loadSchemaMap() {
  const loaded = await Promise.all(
    SCHEMA_PATHS.map(async (p) => {
      const res = await fetch(browser.runtime.getURL(p));
      return res.json();
    }),
  );
  return createSchemaRegistry(loaded);
}

const STORAGE_KEY_PROFILES = 'youryt_profiles_bundle';
const STORAGE_KEY_ENABLED = 'youryt_enabled';

const storagePort = {
  async load() {
    const data = await browser.storage.local.get(STORAGE_KEY_PROFILES);
    return data[STORAGE_KEY_PROFILES] || null;
  },
  async save(bundle) {
    await browser.storage.local.set({ [STORAGE_KEY_PROFILES]: bundle });
  },
};

/** @type {Map<number, { scope: string | null, stats: any, batches_processed: number, debug_entries: any[], debug_logs: string[], updated_at?: number }>} */
const tabSummaries = new Map();
/** @type {string[]} */
let globalContentLogs = [];
const SESSION_KEY_SUMMARIES = 'youryt_tab_summaries';
const SESSION_KEY_RUNTIME = 'youryt_tab_runtime_state';

let summariesPersistTimer = null;
let runtimePersistTimer = null;
/** @type {any} */
let pendingRuntimeSnapshot = null;

function flushTabSummaries() {
  if (!browser.storage?.session?.set) return;
  browser.storage.session
    .set({ [SESSION_KEY_SUMMARIES]: Object.fromEntries(tabSummaries) })
    .catch((err) => {
      bgLog.error(`Failed to persist ${SESSION_KEY_SUMMARIES}: ${err?.message || err}`);
    });
}

function persistTabSummaries() {
  if (summariesPersistTimer !== null) clearTimeout(summariesPersistTimer);
  summariesPersistTimer = setTimeout(() => {
    summariesPersistTimer = null;
    flushTabSummaries();
  }, 80);
}

function flushRuntimeState() {
  if (!browser.storage?.session?.set || !pendingRuntimeSnapshot) return;
  const snapshot = pendingRuntimeSnapshot;
  pendingRuntimeSnapshot = null;
  browser.storage.session
    .set({ [SESSION_KEY_RUNTIME]: snapshot })
    .catch((err) => {
      bgLog.error(`Failed to persist ${SESSION_KEY_RUNTIME}: ${err?.message || err}`);
    });
}

function persistRuntimeState(snapshot) {
  pendingRuntimeSnapshot = snapshot;
  if (runtimePersistTimer !== null) clearTimeout(runtimePersistTimer);
  runtimePersistTimer = setTimeout(() => {
    runtimePersistTimer = null;
    flushRuntimeState();
  }, 80);
}

/** @type {{ context: Record<string, any> | null, api_key: string | null }} */
let latestApiContext = { context: null, api_key: null };

const ytHistory = createYtHistory({ persistencePort: createIdbHistoryPort() });
const ytFeedback = createYtFeedback({
  sendFeedbackRequest: async (token) => {
    if (!latestApiContext.context) {
      return { ok: false, status: 0 };
    }
    const keyPart = latestApiContext.api_key ? `?key=${encodeURIComponent(latestApiContext.api_key)}` : '';
    const res = await fetch(`https://www.youtube.com/youtubei/v1/feedback${keyPart}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: latestApiContext.context,
        feedbackTokens: [token],
      }),
    });
    return { ok: res.ok, status: res.status };
  },
});

/** @type {{ enabled: boolean, profile: Record<string, any> } | null} */
let cachedConfig = null;

async function refreshActiveConfig(ytProfile) {
  const stored = await browser.storage.local.get(STORAGE_KEY_ENABLED);
  const enabled = stored[STORAGE_KEY_ENABLED] !== false;
  const bundle = await ytProfile.list();
  const profile = bundle.profiles.find((pr) => pr.id === bundle.active_profile_id) || bundle.profiles[0];
  cachedConfig = { enabled, profile };
  return cachedConfig;
}

const sessionReadyPromise = (async () => {
  if (browser.storage?.session?.get) {
    try {
      const sess = await browser.storage.session.get([SESSION_KEY_SUMMARIES, SESSION_KEY_RUNTIME]);
      const savedSummaries = sess?.[SESSION_KEY_SUMMARIES];
      if (savedSummaries && typeof savedSummaries === 'object') {
        for (const [k, v] of Object.entries(savedSummaries)) {
          const tid = Number.parseInt(k, 10);
          if (Number.isFinite(tid) && tid >= 0) tabSummaries.set(tid, v);
        }
      }
      return sess?.[SESSION_KEY_RUNTIME] || null;
    } catch (err) {
      bgLog.error(`Failed to hydrate session storage: ${err?.message || err}`);
    }
  }
  return null;
})();

let netInterceptor = null;

const readyPromise = (async () => {
  const savedRuntime = await sessionReadyPromise;
  if (savedRuntime && netInterceptor) {
    netInterceptor.hydrateRuntimeState(savedRuntime);
  }
  const schemaMap = await loadSchemaMap();
  const profileSchema = schemaMap.get('yt.filter_profile.schema.json');
  const ytProfile = createYtProfile({ storagePort, profileSchema, schemaMap });
  const dispatcher = createRpcDispatcher({ schemaMap });
  await refreshActiveConfig(ytProfile);
  ytHistory.pruneExpired().catch(() => {});

  const hasYtPerm = browser.permissions?.contains
    ? await browser.permissions.contains({ origins: ['https://www.youtube.com/*'] }).catch(() => false)
    : true;
  bgLog.info('Background RPC2 dispatcher ready', { schemas: schemaMap.size, yt_host_perm: hasYtPerm });

  dispatcher.register('yt.profile.list', () => ytProfile.list());
  dispatcher.register('yt.profile.switchActive', async (p) => {
    const res = await ytProfile.switchActive(p);
    await refreshActiveConfig(ytProfile);
    return res;
  });
  dispatcher.register('yt.profile.upsert', async (p) => {
    const res = await ytProfile.upsert(p);
    await refreshActiveConfig(ytProfile);
    return res;
  });
  dispatcher.register('yt.profile.exportImport', async (p) => {
    const res = await ytProfile.exportImport(p);
    await refreshActiveConfig(ytProfile);
    return res;
  });

  dispatcher.register('yt.history.markPicked', (p) => ytHistory.markPicked(p));
  dispatcher.register('yt.history.queryState', (p) => ytHistory.queryState(p));
  dispatcher.register('yt.history.recordImpressions', (p) => ytHistory.recordImpressions(p));
  dispatcher.register('yt.history.pruneExpired', (p) => ytHistory.pruneExpired(p));

  dispatcher.register('yt.ui.setEnabled', async (p) => {
    await browser.storage.local.set({ [STORAGE_KEY_ENABLED]: Boolean(p.enabled) });
    await refreshActiveConfig(ytProfile);
    return { enabled: Boolean(p.enabled) };
  });

  dispatcher.register('yt.ui.getPageSummary', async (p) => {
    const cfg = cachedConfig || (await refreshActiveConfig(ytProfile));

    let tabId = typeof p?.tab_id === 'number' ? p.tab_id : null;
    if (tabId === null) {
      const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
      const activeSummary = activeTab?.id !== undefined ? tabSummaries.get(activeTab.id) : null;
      if (activeSummary && (activeSummary.batches_processed || 0) > 0) {
        tabId = activeTab.id;
      } else {
        // Prefer the most recently updated tab that actually processed batches; never let empty tabs hijack Debug.
        let latestActiveAt = -1;
        for (const [id, entry] of tabSummaries.entries()) {
          if ((entry.batches_processed || 0) <= 0) continue;
          const ts = entry.updated_at || 0;
          if (ts >= latestActiveAt) {
            latestActiveAt = ts;
            tabId = id;
          }
        }
        if (tabId === null && activeTab?.id !== undefined && activeSummary) {
          tabId = activeTab.id;
        } else if (tabId === null && tabSummaries.size > 0) {
          let latestAt = -1;
          for (const [id, entry] of tabSummaries.entries()) {
            const ts = entry.updated_at || 0;
            if (ts >= latestAt) {
              latestAt = ts;
              tabId = id;
            }
          }
        }
      }
    }

    const summary = (tabId !== null && tabSummaries.get(tabId)) || {
      scope: null,
      stats: { total: 0, kept: 0, excluded_duplicate: 0, excluded_history: 0, excluded_rules: 0 },
      batches_processed: 0,
      debug_entries: [],
      debug_logs: [],
    };

    const mergedLogs = [...bgLog.getLogs(), ...globalContentLogs, ...(summary.debug_logs || [])].slice(-80);

    return {
      enabled: cfg.enabled,
      scope: summary.scope,
      active_profile: cfg.profile,
      stats: summary.stats,
      batches_processed: summary.batches_processed ?? 0,
      debug_entries: summary.debug_entries || [],
      debug_logs: mergedLogs,
    };
  });

  return { dispatcher, ytProfile };
})();

netInterceptor = createNetInterceptor({
  ensureReady: async () => {
    await readyPromise;
  },
  getActiveConfig: async () => {
    const { ytProfile } = await readyPromise;
    return cachedConfig || refreshActiveConfig(ytProfile);
  },
  ytHistory,
  ytFeedback,
  onApiContext: (ctx) => {
    latestApiContext = {
      context: ctx.context || latestApiContext.context,
      api_key: ctx.api_key || latestApiContext.api_key,
    };
  },
  onRuntimeStateChanged: (snapshot) => {
    persistRuntimeState(snapshot);
  },
  getTabSummary: (tabId) => tabSummaries.get(tabId) || null,
  setTabSummary: (tabId, summary) => {
    tabSummaries.set(tabId, summary);
    persistTabSummaries();
  },
  notifyTabBatch: (tabId, payload) => {
    browser.tabs.sendMessage(tabId, payload).catch(() => {});
  },
  log: bgLog,
});

// Install webRequest listener synchronously at top-level during background startup
// so initial matching YouTube requests are intercepted deterministically.
netInterceptor.installWebRequestListener();

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes[STORAGE_KEY_PROFILES] || changes[STORAGE_KEY_ENABLED]) {
    readyPromise.then(({ ytProfile }) => refreshActiveConfig(ytProfile)).catch(() => {});
  }
});

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message !== 'object') return undefined;

  if (message.type === 'youryt_clear_debug') {
    return readyPromise.then(() => {
      for (const [id, entry] of tabSummaries.entries()) {
        tabSummaries.set(id, { ...entry, debug_entries: [], debug_logs: [] });
        browser.tabs.sendMessage(id, { type: 'youryt_reset_debug' }).catch(() => {});
      }
      globalContentLogs = [];
      bgLog.clear?.();
      flushTabSummaries();
      return { ok: true };
    });
  }

  if (message.type === 'youryt_append_log' && typeof message.line === 'string') {
    return readyPromise.then(() => {
      const tid = sender.tab?.id;
      const existing = tid !== undefined ? tabSummaries.get(tid) : null;
      if (existing) {
        existing.debug_logs.push(message.line);
        if (existing.debug_logs.length > 60) existing.debug_logs = existing.debug_logs.slice(-60);
        tabSummaries.set(tid, existing);
        persistTabSummaries();
      } else {
        // Never create all-zero tabSummaries rows from content logs (prevents hijacking options Debug).
        globalContentLogs.push(message.line);
        if (globalContentLogs.length > 60) globalContentLogs = globalContentLogs.slice(-60);
      }
      return { ok: true };
    });
  }

  if (message.jsonrpc === '2.0') {
    const isExtensionUiPage =
      typeof sender.url === 'string' &&
      (sender.url.includes('/options.html') || sender.url.includes('/panel.html'));
    const rpcMsg =
      message.method === 'yt.ui.getPageSummary' &&
      !isExtensionUiPage &&
      sender.tab?.id !== undefined &&
      message.params?.tab_id === undefined
        ? { ...message, params: { ...(message.params || {}), tab_id: sender.tab.id } }
        : message;
    return readyPromise.then(({ dispatcher }) => dispatcher.handleRpc(rpcMsg));
  }
  return undefined;
});

browser.tabs.onRemoved.addListener((tabId) => {
  void readyPromise.then(() => {
    netInterceptor.removeTab(tabId);
    tabSummaries.delete(tabId);
    persistTabSummaries();
  });
});
