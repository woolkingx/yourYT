/**
 * @fileoverview Stateful VideoRecord domain entity (`yt.history`).
 * Separates API/HTML feed receipt (`api_count`) from verified viewport display (`shown_count`)
 * and owns all legal behavioral & disposition state transitions.
 */

const VALID_ACTIONS = new Set(['kept', 'boosted', 'demoted', 'dropped']);
const HOUR_MS = 3600_000;

/**
 * Clamp numeric value to finite bounded range.
 * @param {unknown} v
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampNumber(v, min, max, fallback) {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * Clamp non-negative integer.
 * @param {unknown} v
 * @param {number} [fallback]
 * @returns {number}
 */
function clampInt(v, fallback = 0) {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.max(0, n);
}

/**
 * Compute sliding expiration timestamp.
 * @param {number} nowMs
 * @param {number} ttlHours
 * @returns {number}
 */
export function computeExpiresAt(nowMs, ttlHours = 168) {
  const safeHours = clampNumber(ttlHours, 1, 720, 168);
  return Math.max(0, Math.floor(nowMs) + safeHours * HOUR_MS);
}

/**
 * Stateful VideoRecord entity.
 */
export class VideoRecord {
  /**
   * @param {string} videoId
   * @param {number} [nowMs]
   * @param {number} [ttlHours]
   * @param {Record<string, unknown> | null} [raw]
   */
  constructor(videoId, nowMs = Date.now(), ttlHours = 168, raw = null) {
    if (typeof videoId !== 'string' || !videoId.trim()) {
      throw new Error('VideoRecord requires non-empty video_id');
    }
    const r = raw && typeof raw === 'object' ? raw : {};
    const now = clampInt(nowMs, Date.now());
    const legacySeen = r.seen_count !== undefined && r.api_count === undefined ? clampInt(r.seen_count) : 0;

    this.video_id = videoId.trim();
    this.title = typeof r.title === 'string' ? r.title : '';
    this.channel_name = typeof r.channel_name === 'string' ? r.channel_name : '';
    this.api_count = r.api_count !== undefined ? clampInt(r.api_count) : legacySeen;
    this.shown_count = clampInt(r.shown_count, 0);
    this.first_seen_at = clampInt(r.first_seen_at, now) || now;
    this.last_seen_at = clampInt(r.last_seen_at, now) || now;
    this.last_shown_at = clampInt(r.last_shown_at, 0);
    this.expires_at = clampInt(r.expires_at, 0) || computeExpiresAt(now, ttlHours);
    this.picked = Boolean(r.picked);
    this.picked_at = clampInt(r.picked_at, 0);
    this.watched_percent = Math.round(clampNumber(r.watched_percent, 0, 100, 0));
    this.watched_at = clampInt(r.watched_at, 0);
    this.blocked = Boolean(r.blocked);
    this.blocked_at = clampInt(r.blocked_at, 0);
    this.last_action = VALID_ACTIONS.has(String(r.last_action)) ? String(r.last_action) : 'kept';
    this.last_weight = clampNumber(r.last_weight, 10, 300, 100);
    this.last_rules = Array.isArray(r.last_rules)
      ? r.last_rules.filter((x) => typeof x === 'string' && x.length > 0)
      : [];
    this.dropped_count = clampInt(r.dropped_count, 0);
  }

  /**
   * Reconstruct a VideoRecord from stored or imported raw data.
   * @param {string} videoId
   * @param {Record<string, unknown> | null | undefined} raw
   * @param {number} [nowMs]
   * @param {number} [ttlHours]
   * @returns {VideoRecord}
   */
  static fromJSON(videoId, raw, nowMs = Date.now(), ttlHours = 168) {
    return new VideoRecord(videoId, nowMs, ttlHours, raw ?? null);
  }

  /**
   * Check whether the record has expired as of `nowMs`.
   * @param {number} [nowMs]
   * @returns {boolean}
   */
  isExpired(nowMs = Date.now()) {
    return this.expires_at > 0 && this.expires_at <= nowMs;
  }

  /**
   * Refresh sliding TTL without altering counters.
   * @param {number} nowMs
   * @param {number} [ttlHours]
   */
  refreshTtl(nowMs, ttlHours = 168) {
    const safeNow = clampInt(nowMs, Date.now());
    this.last_seen_at = Math.max(this.last_seen_at, safeNow);
    this.expires_at = Math.max(this.expires_at, computeExpiresAt(safeNow, ttlHours));
  }

  /**
   * Apply a non-ad API/HTML batch receipt & filter disposition.
   * Increments `api_count`, refreshes TTL, and updates last outcome WITHOUT incrementing `shown_count`.
   *
   * @param {{
   *   title?: string,
   *   channel_name?: string,
   *   action?: 'kept' | 'boosted' | 'demoted' | 'dropped',
   *   weight?: number,
   *   matched_rules?: string[],
   *   nowMs?: number,
   *   ttlHours?: number
   * }} input
   * @returns {this}
   */
  applyApiReceipt(input = {}) {
    const now = clampInt(input.nowMs, Date.now());
    const ttl = input.ttlHours ?? 168;
    const action = VALID_ACTIONS.has(String(input.action)) ? String(input.action) : 'kept';

    if (typeof input.title === 'string' && input.title.trim()) {
      this.title = input.title.trim();
    }
    if (typeof input.channel_name === 'string' && input.channel_name.trim()) {
      this.channel_name = input.channel_name.trim();
    }

    this.api_count += 1;
    this.first_seen_at = this.first_seen_at > 0 ? Math.min(this.first_seen_at, now) : now;
    this.last_seen_at = Math.max(this.last_seen_at, now);
    this.expires_at = Math.max(this.expires_at, computeExpiresAt(now, ttl));
    this.last_action = action;
    this.last_weight = clampNumber(input.weight, 10, 300, 100);
    this.last_rules = Array.isArray(input.matched_rules)
      ? input.matched_rules.filter((x) => typeof x === 'string' && x.length > 0)
      : [];
    if (action === 'dropped') {
      this.dropped_count += 1;
    }
    return this;
  }

  /**
   * Record confirmed viewport screen display (`IntersectionObserver >= 50%` dwell).
   * @param {{ nowMs?: number, ttlHours?: number }} [input]
   * @returns {this}
   */
  markShown(input = {}) {
    const now = clampInt(input.nowMs, Date.now());
    const ttl = input.ttlHours ?? 168;
    this.shown_count += 1;
    this.last_shown_at = Math.max(this.last_shown_at, now);
    this.refreshTtl(now, ttl);
    return this;
  }

  /**
   * Mark video as picked by the user (normal left-click, middle-click, or modifier-click).
   * Never fabricates API or screen counts when record did not exist prior to pick.
   * @param {{ nowMs?: number, ttlHours?: number }} [input]
   * @returns {this}
   */
  markPicked(input = {}) {
    const now = clampInt(input.nowMs, Date.now());
    const ttl = input.ttlHours ?? 168;
    this.picked = true;
    this.picked_at = Math.max(this.picked_at, now);
    this.refreshTtl(now, ttl);
    return this;
  }

  /**
   * Record playback or resume-bar watched progress (monotonic max).
   * @param {{ watched_percent: number, nowMs?: number, ttlHours?: number }} input
   * @returns {this}
   */
  markWatched(input) {
    const now = clampInt(input?.nowMs, Date.now());
    const ttl = input?.ttlHours ?? 168;
    const pct = Math.round(clampNumber(input?.watched_percent, 0, 100, 0));
    this.watched_percent = Math.max(this.watched_percent, pct);
    this.watched_at = Math.max(this.watched_at, now);
    this.refreshTtl(now, ttl);
    return this;
  }

  /**
   * Mark or unmark video as explicitly blocked / negative feedback sent.
   * @param {{ blocked?: boolean, nowMs?: number, ttlHours?: number }} [input]
   * @returns {this}
   */
  markBlocked(input = {}) {
    const now = clampInt(input.nowMs, Date.now());
    const ttl = input.ttlHours ?? 168;
    const blocked = input.blocked !== undefined ? Boolean(input.blocked) : true;
    this.blocked = blocked;
    this.blocked_at = blocked ? Math.max(this.blocked_at, now) : 0;
    this.refreshTtl(now, ttl);
    return this;
  }

  /**
   * Concurrency-safe merge of a batch-evaluated record over live DB state.
   * Preserves concurrent viewport impressions, picks, watches, blocks, and monotonic counts.
   *
   * @param {VideoRecord | Record<string, unknown> | null | undefined} liveExisting
   * @param {VideoRecord} incoming
   * @param {number} [nowMs]
   * @param {number} [ttlHours]
   * @returns {VideoRecord}
   */
  static mergeConcurrent(liveExisting, incoming, nowMs = Date.now(), ttlHours = 168) {
    if (!liveExisting || (typeof liveExisting.expires_at === 'number' && liveExisting.expires_at <= nowMs && liveExisting.expires_at > 0)) {
      return VideoRecord.fromJSON(incoming.video_id, incoming.toJSON(), nowMs, ttlHours);
    }
    const base = liveExisting instanceof VideoRecord
      ? liveExisting
      : VideoRecord.fromJSON(incoming.video_id, liveExisting, nowMs, ttlHours);

    return new VideoRecord(incoming.video_id, nowMs, ttlHours, {
      video_id: incoming.video_id,
      title: incoming.title || base.title,
      channel_name: incoming.channel_name || base.channel_name,
      api_count: Math.max(base.api_count + 1, incoming.api_count),
      shown_count: Math.max(base.shown_count, incoming.shown_count),
      first_seen_at: Math.min(base.first_seen_at || nowMs, incoming.first_seen_at || nowMs),
      last_seen_at: Math.max(base.last_seen_at, incoming.last_seen_at, nowMs),
      last_shown_at: Math.max(base.last_shown_at, incoming.last_shown_at),
      expires_at: Math.max(base.expires_at, incoming.expires_at, computeExpiresAt(nowMs, ttlHours)),
      picked: base.picked || incoming.picked,
      picked_at: Math.max(base.picked_at, incoming.picked_at),
      watched_percent: Math.max(base.watched_percent, incoming.watched_percent),
      watched_at: Math.max(base.watched_at, incoming.watched_at),
      blocked: base.blocked || incoming.blocked,
      blocked_at: Math.max(base.blocked_at, incoming.blocked_at),
      last_action: incoming.last_action,
      last_weight: incoming.last_weight,
      last_rules: incoming.last_rules,
      dropped_count: Math.max(
        base.dropped_count + (incoming.last_action === 'dropped' ? 1 : 0),
        incoming.dropped_count,
      ),
    });
  }

  /**
   * Export validated plain object matching `yt.history.schema.json#/definitions/videoRecord`.
   * @returns {{
   *   video_id: string,
   *   title: string,
   *   channel_name: string,
   *   api_count: number,
   *   shown_count: number,
   *   first_seen_at: number,
   *   last_seen_at: number,
   *   last_shown_at: number,
   *   expires_at: number,
   *   picked: boolean,
   *   picked_at: number,
   *   watched_percent: number,
   *   watched_at: number,
   *   blocked: boolean,
   *   blocked_at: number,
   *   last_action: string,
   *   last_weight: number,
   *   last_rules: string[],
   *   dropped_count: number
   * }}
   */
  toJSON() {
    return {
      video_id: this.video_id,
      title: this.title,
      channel_name: this.channel_name,
      api_count: this.api_count,
      shown_count: this.shown_count,
      first_seen_at: this.first_seen_at,
      last_seen_at: this.last_seen_at,
      last_shown_at: this.last_shown_at,
      expires_at: this.expires_at,
      picked: this.picked,
      picked_at: this.picked_at,
      watched_percent: this.watched_percent,
      watched_at: this.watched_at,
      blocked: this.blocked,
      blocked_at: this.blocked_at,
      last_action: this.last_action,
      last_weight: this.last_weight,
      last_rules: [...this.last_rules],
      dropped_count: this.dropped_count,
    };
  }
}
