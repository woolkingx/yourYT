/**
 * @fileoverview Intra-page video_id deduplication tracker (`class PageDedupTracker`, `yt.filter`).
 */

/**
 * Stateful intra-page deduplication tracker keyed by tab_id.
 */
export class PageDedupTracker {
  /** @type {number} */
  #maxTabs;
  /** @type {Map<number, Set<string>>} */
  #byTab = new Map();

  /**
   * @param {number} [maxTabs]
   */
  constructor(maxTabs = 100) {
    this.#maxTabs = maxTabs;
  }

  #touchTab(tabId) {
    let set = this.#byTab.get(tabId);
    if (!set) {
      if (this.#byTab.size >= this.#maxTabs) {
        const oldestKey = this.#byTab.keys().next().value;
        if (oldestKey !== undefined) this.#byTab.delete(oldestKey);
      }
      set = new Set();
      this.#byTab.set(tabId, set);
    }
    return set;
  }

  resetPage(tabId) {
    this.#byTab.set(tabId, new Set());
    return { reset: true };
  }

  hasSeen(tabId, videoId) {
    const set = this.#byTab.get(tabId);
    return Boolean(set && set.has(videoId));
  }

  markSeen(tabId, videoId) {
    if (!videoId) return;
    const set = this.#touchTab(tabId);
    set.add(videoId);
  }

  exportState(tabId) {
    if (typeof tabId === 'number') {
      const set = this.#byTab.get(tabId);
      return { tabs: set ? { [String(tabId)]: [...set] } : {} };
    }
    /** @type {Record<string, string[]>} */
    const tabs = {};
    for (const [tid, set] of this.#byTab.entries()) {
      tabs[String(tid)] = [...set];
    }
    return { tabs };
  }

  hydrateState(tabsObj) {
    let hydrated = 0;
    if (!tabsObj || typeof tabsObj !== 'object') return { hydrated: 0 };
    for (const [k, list] of Object.entries(tabsObj)) {
      const tid = Number(k);
      if (!Number.isInteger(tid) || !Array.isArray(list)) continue;
      this.#byTab.set(
        tid,
        new Set(list.filter((x) => typeof x === 'string' && x.length > 0)),
      );
      hydrated += 1;
    }
    return { hydrated };
  }
}

/**
 * Factory helper preserving `createPageDedupTracker` compatibility.
 * @param {number} [maxTabs]
 */
export function createPageDedupTracker(maxTabs = 100) {
  return new PageDedupTracker(maxTabs);
}
