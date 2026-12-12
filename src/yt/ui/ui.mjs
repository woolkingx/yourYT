/**
 * @fileoverview `yt.ui` domain object (`class YtUi`).
 * Purely encapsulates `#enabled`, `#tabScopes` (routing truth, never wiped by Debug clear),
 * `#tabSummaries` (session telemetry), `#activeYouTubeTabId` (owned solely by `YtUi`),
 * `#closedTabs` (tombstone guard), and `#debugLogs`.
 */

const MAX_DEBUG_LOGS = 200;
const MAX_RPC_DECISIONS = 150;
const MAX_CLOSED_TOMBSTONES = 500;

/**
 * Stateful `yt.ui` domain class.
 */
export class YtUi {
  /** @type {() => { active_profile_id: string, active_profile?: Record<string, unknown> }} */
  #getActiveProfileState;
  /** @type {((enabled: boolean) => Promise<void> | void) | null} */
  #onEnabledChanged;
  /** @type {() => number} */
  #nowFn;
  /** @type {boolean} */
  #enabled = true;
  /** @type {number | undefined} */
  #activeYouTubeTabId = undefined;
  /** @type {Map<number, string>} */
  #tabScopes = new Map();
  /** @type {Map<number, { scope?: string, stats: Record<string, unknown>, updated_at: number, rpc_decisions: Record<string, unknown>[] }>} */
  #tabSummaries = new Map();
  /** @type {string[]} */
  #debugLogs = [];
  /** @type {Set<number>} */
  #closedTabs = new Set();

  /**
   * @param {{
   *   getActiveProfileState: () => { active_profile_id: string, active_profile?: Record<string, unknown> },
   *   onEnabledChanged?: (enabled: boolean) => Promise<void> | void,
   *   nowFn?: () => number
   * }} deps
   */
  constructor({
    getActiveProfileState,
    onEnabledChanged = null,
    nowFn = () => Date.now(),
  }) {
    this.#getActiveProfileState = getActiveProfileState;
    this.#onEnabledChanged = onEnabledChanged;
    this.#nowFn = nowFn;
  }

  #formatLog(level, scope, line, ts) {
    const trimmed = String(line || '').trim();
    if (/^\[\d{2}:\d{2}:\d{2}(?:\.\d{3})?\]/.test(trimmed)) {
      return trimmed;
    }
    const stamp = new Date(ts ?? this.#nowFn()).toISOString().slice(11, 23);
    const prefix = scope ? `[${scope}]` : '';
    return `${stamp} [${String(level || 'info').toUpperCase()}]${prefix} ${trimmed}`;
  }

  /**
   * Append a session log line (`yt.ui.appendLog`).
   * @param {{ level: 'info' | 'warn' | 'error' | 'debug', scope?: string, line: string, ts?: number }} params
   */
  appendLog({ level, scope, line, ts }) {
    if (!line || !String(line).trim()) return { appended: false };
    this.#debugLogs.push(this.#formatLog(level, scope, line, ts));
    if (this.#debugLogs.length > MAX_DEBUG_LOGS) {
      this.#debugLogs = this.#debugLogs.slice(this.#debugLogs.length - MAX_DEBUG_LOGS);
    }
    return { appended: true };
  }

  /**
   * Mark a tab active on `main_frame` navigation, resetting stale summary if switching/reloading (`[R-04]`).
   * @param {number} tabId
   * @param {{ clearSummary?: boolean, scope?: string }} [opts]
   */
  markTabActive(tabId, opts = {}) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    this.#closedTabs.delete(tabId);
    if (opts.scope) {
      this.#tabScopes.set(tabId, opts.scope);
    } else if (opts.clearSummary !== false) {
      this.#tabScopes.delete(tabId);
    }
    if (opts.clearSummary !== false) {
      this.#tabSummaries.delete(tabId);
    }
  }

  /**
   * Update active YouTube feed tab only if that tab actually holds a recorded feed summary.
   * Ignores Options and unrelated non-YouTube tabs cleanly.
   * @param {number} tabId
   */
  onTabActivated(tabId) {
    if (typeof tabId === 'number' && tabId >= 0 && this.#tabSummaries.has(tabId)) {
      this.#activeYouTubeTabId = tabId;
    }
  }

  /**
   * Clear telemetry & scope when entering a disabled or non-target page (`[R-04]`).
   * @param {number} tabId
   */
  clearTabSummary(tabId) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    this.#tabSummaries.delete(tabId);
    this.#tabScopes.delete(tabId);
    if (this.#activeYouTubeTabId === tabId) {
      this.#activeYouTubeTabId = undefined;
    }
  }

  /**
   * Tombstone and purge tab state on tab close (`[F-03]`).
   * @param {number} tabId
   */
  markTabClosed(tabId) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    this.#tabSummaries.delete(tabId);
    this.#tabScopes.delete(tabId);
    if (this.#activeYouTubeTabId === tabId) {
      this.#activeYouTubeTabId = undefined;
    }
    if (this.#closedTabs.size >= MAX_CLOSED_TOMBSTONES) {
      const oldest = this.#closedTabs.values().next().value;
      if (oldest !== undefined) this.#closedTabs.delete(oldest);
    }
    this.#closedTabs.add(tabId);
  }

  isTabClosed(tabId) {
    return this.#closedTabs.has(tabId);
  }

  /**
   * Record batch statistics & Rule-Table-aligned decisions for a tab.
   * @param {{
   *   tab_id: number,
   *   scope: string,
   *   is_continuation?: boolean,
   *   is_reload_command?: boolean,
   *   stats: { received: number, kept: number, ranked?: number, filtered: number, boosted?: number, demoted?: number, by_rule: Record<string, number> },
   *   decisions: Record<string, unknown>[]
   * }} batch
   */
  recordTabBatch(batch) {
    const tabId = batch.tab_id;
    if (typeof tabId !== 'number' || tabId < 0 || this.#closedTabs.has(tabId)) return;

    this.#tabScopes.set(tabId, batch.scope);
    this.#activeYouTubeTabId = tabId;

    const reset = !batch.is_continuation || Boolean(batch.is_reload_command);
    const existing = !reset ? this.#tabSummaries.get(tabId) : null;

    const mergedByRule = { ...(existing?.stats?.by_rule || {}) };
    for (const [k, v] of Object.entries(batch.stats?.by_rule || {})) {
      mergedByRule[k] = (mergedByRule[k] || 0) + Number(v || 0);
    }

    const nextStats = {
      received: (existing?.stats?.received || 0) + Number(batch.stats?.received || 0),
      kept: (existing?.stats?.kept || 0) + Number(batch.stats?.kept || 0),
      ranked: (existing?.stats?.ranked || 0) + Number(batch.stats?.ranked || 0),
      filtered: (existing?.stats?.filtered || 0) + Number(batch.stats?.filtered || 0),
      boosted: (existing?.stats?.boosted || 0) + Number(batch.stats?.boosted || 0),
      demoted: (existing?.stats?.demoted || 0) + Number(batch.stats?.demoted || 0),
      by_rule: mergedByRule,
    };

    const incomingDecisions = Array.isArray(batch.decisions) ? batch.decisions : [];
    const combinedDecisions = reset
      ? incomingDecisions.slice(0, MAX_RPC_DECISIONS)
      : [...(existing?.rpc_decisions || []), ...incomingDecisions].slice(-MAX_RPC_DECISIONS);

    this.#tabSummaries.set(tabId, {
      scope: batch.scope,
      stats: nextStats,
      updated_at: this.#nowFn(),
      rpc_decisions: combinedDecisions,
    });
  }

  /**
   * Lookup cached tab navigation scope (preserved independently of `clearDebug`).
   * @param {number} tabId
   * @returns {string | null}
   */
  getTabScope(tabId) {
    return this.#tabScopes.get(tabId) || null;
  }

  /**
   * Read summary & session debug telemetry (`yt.ui.getPageSummary`).
   * @param {{ tab_id?: number }} [params]
   */
  getPageSummary(params = {}) {
    let targetTabId = typeof params?.tab_id === 'number' && params.tab_id >= 0 ? params.tab_id : undefined;

    if (targetTabId === undefined) {
      if (this.#activeYouTubeTabId !== undefined && this.#tabSummaries.has(this.#activeYouTubeTabId)) {
        targetTabId = this.#activeYouTubeTabId;
      }
    }

    if (targetTabId === undefined && this.#tabSummaries.size > 0) {
      let latestTime = -1;
      for (const [tid, entry] of this.#tabSummaries.entries()) {
        if ((entry.updated_at || 0) >= latestTime) {
          latestTime = entry.updated_at || 0;
          targetTabId = tid;
        }
      }
    }

    const entry = targetTabId !== undefined ? this.#tabSummaries.get(targetTabId) : null;
    const pState = this.#getActiveProfileState();

    return {
      enabled: this.#enabled,
      ...(targetTabId !== undefined ? { tab_id: targetTabId } : {}),
      ...(entry?.scope ? { scope: entry.scope } : {}),
      ...(entry?.stats ? { stats: entry.stats } : {}),
      active_profile_id: pState.active_profile_id || 'default',
      ...(pState.active_profile ? { active_profile: pState.active_profile } : {}),
      debug_logs: [...this.#debugLogs],
      rpc_decisions: entry ? [...entry.rpc_decisions] : [],
    };
  }

  /**
   * Toggle global extension filtering (`yt.ui.setEnabled`).
   * @param {{ enabled: boolean }} params
   */
  async setEnabled(params) {
    this.#enabled = Boolean(params?.enabled);
    if (typeof this.#onEnabledChanged === 'function') {
      await this.#onEnabledChanged(this.#enabled);
    }
    return { enabled: this.#enabled };
  }

  /**
   * Clear session-scoped Debug telemetry WITHOUT wiping `#tabScopes` routing state.
   * @param {{ tab_id?: number }} [params]
   */
  clearDebug(params = {}) {
    this.#debugLogs = [];
    if (typeof params?.tab_id === 'number' && params.tab_id >= 0) {
      this.#tabSummaries.delete(params.tab_id);
      if (this.#activeYouTubeTabId === params.tab_id) this.#activeYouTubeTabId = undefined;
    } else {
      this.#tabSummaries.clear();
      this.#activeYouTubeTabId = undefined;
    }
    return { cleared: true };
  }

  hydrateEnabled(val) {
    this.#enabled = Boolean(val);
  }

  isEnabled() {
    return this.#enabled;
  }
}

export { YtUi as YtUiStore };

/**
 * Factory helper preserving `createYtUi` compatibility.
 * @param {ConstructorParameters<typeof YtUi>[0]} deps
 */
export function createYtUi(deps) {
  return new YtUi(deps);
}
