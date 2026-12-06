import { createSchemaRegistry } from '../core/schema-validator.mjs';
import { createRpcDispatcher } from '../core/rpc2.mjs';
import { createLogger } from '../core/logger.mjs';
import { createYtProfile } from '../domain/yt-profile.mjs';

const bgLog = createLogger('background');

const SCHEMA_PATHS = [
  'schemas/rpc2.schema.json',
  'schemas/video-card.schema.json',
  'schemas/filter-profile.schema.json',
  'schemas/methods/yt.adapter.schema.json',
  'schemas/methods/yt.history.schema.json',
  'schemas/methods/yt.profile.schema.json',
  'schemas/methods/yt.filter.schema.json',
  'schemas/methods/yt.backfill.schema.json',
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

/** @type {Map<number, { scope: string | null, stats: any, backfill_pages: number, debug_entries: any[], debug_logs: string[] }>} */
const tabSummaries = new Map();
const SESSION_KEY_SUMMARIES = 'youryt_tab_summaries';

function persistTabSummaries() {
  if (browser.storage?.session?.set) {
    browser.storage.session.set({ [SESSION_KEY_SUMMARIES]: Object.fromEntries(tabSummaries) }).catch(() => {});
  }
}

const sessionReadyPromise = (async () => {
  if (browser.storage?.session?.get) {
    try {
      const sess = await browser.storage.session.get(SESSION_KEY_SUMMARIES);
      const saved = sess?.[SESSION_KEY_SUMMARIES];
      if (saved && typeof saved === 'object') {
        for (const [k, v] of Object.entries(saved)) {
          const tid = Number.parseInt(k, 10);
          if (Number.isFinite(tid)) tabSummaries.set(tid, v);
        }
      }
    } catch {
      // Ignore session storage unavailability.
    }
  }
})();

const readyPromise = (async () => {
  await sessionReadyPromise;
  const schemaMap = await loadSchemaMap();
  const profileSchema = schemaMap.get('yt.filter_profile.schema.json');
  const ytProfile = createYtProfile({ storagePort, profileSchema, schemaMap });
  const dispatcher = createRpcDispatcher({ schemaMap });
  const hasYtPerm = browser.permissions?.contains
    ? await browser.permissions.contains({ origins: ['https://www.youtube.com/*'] }).catch(() => false)
    : true;
  bgLog.info('Background RPC2 dispatcher ready', { schemas: schemaMap.size, yt_host_perm: hasYtPerm });

  dispatcher.register('yt.profile.list', () => ytProfile.list());
  dispatcher.register('yt.profile.switchActive', (p) => ytProfile.switchActive(p));
  dispatcher.register('yt.profile.upsert', (p) => ytProfile.upsert(p));
  dispatcher.register('yt.profile.exportImport', (p) => ytProfile.exportImport(p));

  dispatcher.register('yt.ui.setEnabled', async (p) => {
    await browser.storage.local.set({ [STORAGE_KEY_ENABLED]: Boolean(p.enabled) });
    return { enabled: Boolean(p.enabled) };
  });

  dispatcher.register('yt.ui.getPageSummary', async (p) => {
    const stored = await browser.storage.local.get(STORAGE_KEY_ENABLED);
    const enabled = stored[STORAGE_KEY_ENABLED] !== false;
    const bundle = await ytProfile.list();
    const activeProfile = bundle.profiles.find((pr) => pr.id === bundle.active_profile_id) || bundle.profiles[0];

    let tabId = typeof p?.tab_id === 'number' ? p.tab_id : (typeof p?._sender_tab_id === 'number' ? p._sender_tab_id : null);
    if (tabId === null) {
      const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (activeTab?.id !== undefined && tabSummaries.has(activeTab.id)) {
        tabId = activeTab.id;
      } else if (tabSummaries.size > 0) {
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
    const summary = (tabId !== null && tabSummaries.get(tabId)) || {
      scope: null,
      stats: { total: 0, kept: 0, excluded_duplicate: 0, excluded_history: 0, excluded_rules: 0 },
      backfill_pages: 0,
      debug_entries: [],
      debug_logs: [],
    };

    const mergedLogs = [...bgLog.getLogs(), ...(summary.debug_logs || [])].slice(-80);

    return {
      enabled,
      scope: summary.scope,
      active_profile: activeProfile,
      stats: summary.stats,
      backfill_pages: summary.backfill_pages,
      debug_entries: summary.debug_entries || [],
      debug_logs: mergedLogs,
    };
  });

  return { dispatcher };
})();

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message !== 'object') return undefined;

  if (message.type === 'youryt_report_summary' && sender.tab?.id !== undefined) {
    return sessionReadyPromise.then(() => {
      const prev = tabSummaries.get(sender.tab.id);
      const mergedTabLogs = [
        ...(prev?.debug_logs || []),
        ...(Array.isArray(message.debug_logs) ? message.debug_logs : []),
      ];
      const dedupedLogs = [...new Set(mergedTabLogs)].slice(-60);
      tabSummaries.set(sender.tab.id, {
        scope: message.scope || null,
        stats: message.stats,
        backfill_pages: message.backfill_pages || 0,
        debug_entries: Array.isArray(message.debug_entries) ? message.debug_entries : [],
        debug_logs: dedupedLogs,
        updated_at: Date.now(),
      });
      persistTabSummaries();
      return { ok: true };
    });
  }

  if (message.type === 'youryt_clear_debug') {
    return sessionReadyPromise.then(() => {
      for (const [id, entry] of tabSummaries.entries()) {
        tabSummaries.set(id, { ...entry, debug_entries: [], debug_logs: [] });
        browser.tabs.sendMessage(id, { type: 'youryt_reset_debug' }).catch(() => {});
      }
      bgLog.clear?.();
      persistTabSummaries();
      return { ok: true };
    });
  }

  if (message.type === 'youryt_append_log' && sender.tab?.id !== undefined && typeof message.line === 'string') {
    return sessionReadyPromise.then(() => {
      const prev = tabSummaries.get(sender.tab.id) || {
        scope: null,
        stats: { total: 0, kept: 0, excluded_duplicate: 0, excluded_history: 0, excluded_rules: 0 },
        backfill_pages: 0,
        debug_entries: [],
        debug_logs: [],
      };
      prev.debug_logs.push(message.line);
      if (prev.debug_logs.length > 60) prev.debug_logs = prev.debug_logs.slice(-60);
      prev.updated_at = Date.now();
      tabSummaries.set(sender.tab.id, prev);
      persistTabSummaries();
      return { ok: true };
    });
  }

  if (message.jsonrpc === '2.0') {
    const isOptionsPage = typeof sender.url === 'string' && sender.url.includes('/options.html');
    const rpcMsg =
      message.method === 'yt.ui.getPageSummary' &&
      !isOptionsPage &&
      sender.tab?.id !== undefined &&
      message.params?.tab_id === undefined
        ? { ...message, params: { ...(message.params || {}), tab_id: sender.tab.id } }
        : message;
    return readyPromise.then(({ dispatcher }) => dispatcher.handleRpc(rpcMsg));
  }
  return undefined;
});

browser.tabs.onRemoved.addListener((tabId) => {
  void sessionReadyPromise.then(() => {
    tabSummaries.delete(tabId);
    persistTabSummaries();
  });
});
