/**
 * @fileoverview `yt.feedback` domain object (`class YtFeedback`).
 * Encapsulates rate-limited negative feedback queue, API context state (`setApiContext`),
 * single-flight lock, transient failure & 429/403 retry/backoff, and timer drain (`[F-09]`).
 */

const MAX_RETRIES = 3;
const DEFAULT_MIN_INTERVAL_MS = 4000;
const DEFAULT_MAX_PER_MINUTE = 5;
const BACKOFF_429_MS = 60_000;

/**
 * Stateful `yt.feedback` domain class.
 */
export class YtFeedback {
  #fetchPort;
  #storagePort;
  #timerPort;
  #onBlockedVideo;
  #getConfig;
  #nowFn;
  /** @type {Array<{ type: 'not_interested' | 'dont_recommend_channel', video_id: string, channel_id?: string, feedback_token: string, reason?: string, api_context?: Record<string, unknown>, attempts: number }>} */
  #queue = [];
  /** @type {number[]} */
  #recentSentTimestamps = [];
  #sentCount = 0;
  #failedCount = 0;
  #droppedRetries = 0;
  #inFlight = false;
  #backoffUntil = 0;
  #lastError = '';
  #lastSentAt = 0;
  #drainTimer = null;
  #initialized = false;
  /** @type {Record<string, unknown> | null} */
  #apiContext = null;

  /**
   * @param {{
   *   fetchPort: (url: string, init: Record<string, unknown>) => Promise<{ ok: boolean, status: number }>,
   *   storagePort?: {
   *     loadState: () => Promise<Record<string, unknown> | null>,
   *     saveState: (state: Record<string, unknown>) => Promise<void>
   *   } | null,
   *   timerPort?: {
   *     setTimeout: (fn: () => void, ms: number) => unknown,
   *     clearTimeout: (handle: unknown) => void
   *   } | null,
   *   onBlockedVideo?: ((videoId: string) => Promise<void>) | null,
   *   getConfig?: () => { enabled?: boolean, min_interval_ms?: number, max_per_minute?: number },
   *   initialApiContext?: Record<string, unknown> | null,
   *   nowFn?: () => number
   * }} deps
   */
  constructor({
    fetchPort,
    storagePort = null,
    timerPort = null,
    onBlockedVideo = null,
    getConfig = () => ({ enabled: false, min_interval_ms: DEFAULT_MIN_INTERVAL_MS, max_per_minute: DEFAULT_MAX_PER_MINUTE }),
    initialApiContext = null,
    nowFn = () => Date.now(),
  }) {
    this.#fetchPort = fetchPort;
    this.#storagePort = storagePort;
    this.#timerPort = timerPort;
    this.#onBlockedVideo = onBlockedVideo;
    this.#getConfig = getConfig;
    this.#apiContext = initialApiContext && initialApiContext.context ? initialApiContext : null;
    this.#nowFn = nowFn;
  }

  /**
   * Store the latest observed InnerTube client API context inside `YtFeedback`.
   * @param {Record<string, unknown> | null} ctx
   */
  setApiContext(ctx) {
    if (ctx && typeof ctx === 'object' && ctx.context) {
      this.#apiContext = ctx;
    }
  }

  async #ensureLoaded() {
    if (this.#initialized) return;
    this.#initialized = true;
    if (!this.#storagePort || typeof this.#storagePort.loadState !== 'function') return;
    try {
      const saved = await this.#storagePort.loadState();
      if (saved && typeof saved === 'object') {
        if (Array.isArray(saved.queue)) this.#queue = saved.queue;
        if (Array.isArray(saved.recent_sent_timestamps)) this.#recentSentTimestamps = saved.recent_sent_timestamps;
        if (typeof saved.sent_count === 'number') this.#sentCount = saved.sent_count;
        if (typeof saved.failed_count === 'number') this.#failedCount = saved.failed_count;
        if (typeof saved.dropped_retries === 'number') this.#droppedRetries = saved.dropped_retries;
        if (typeof saved.backoff_until === 'number') this.#backoffUntil = saved.backoff_until;
        if (typeof saved.last_sent_at === 'number') this.#lastSentAt = saved.last_sent_at;
        if (typeof saved.last_error === 'string') this.#lastError = saved.last_error;
      }
    } catch {
      // Non-fatal fallback to empty queue.
    }
  }

  async #persist() {
    if (!this.#storagePort || typeof this.#storagePort.saveState !== 'function') return;
    try {
      await this.#storagePort.saveState({
        queue: this.#queue,
        recent_sent_timestamps: this.#recentSentTimestamps,
        sent_count: this.#sentCount,
        failed_count: this.#failedCount,
        dropped_retries: this.#droppedRetries,
        backoff_until: this.#backoffUntil,
        last_sent_at: this.#lastSentAt,
        last_error: this.#lastError,
      });
    } catch {
      // Ignore transient storage errors.
    }
  }

  #scheduleDrain(delayMs) {
    if (!this.#timerPort || typeof this.#timerPort.setTimeout !== 'function') return;
    if (this.#queue.length === 0) return;
    if (this.#drainTimer !== null && typeof this.#timerPort.clearTimeout === 'function') {
      this.#timerPort.clearTimeout(this.#drainTimer);
      this.#drainTimer = null;
    }
    this.#drainTimer = this.#timerPort.setTimeout(() => {
      this.#drainTimer = null;
      void this.flushNext({ force: false });
    }, Math.max(50, delayMs));
  }

  #pruneMinuteWindow(now) {
    this.#recentSentTimestamps = this.#recentSentTimestamps.filter((ts) => now - ts < 60_000);
  }

  async #enqueueItem(item) {
    await this.#ensureLoaded();
    const dup = this.#queue.some(
      (q) => q.feedback_token === item.feedback_token && q.video_id === item.video_id,
    );
    if (!dup) {
      this.#queue.push({ ...item, attempts: 0 });
      await this.#persist();
    }
    const flushRes = await this.flushNext({ force: false });
    return {
      queued: !dup,
      sent: flushRes.sent,
      deferred: flushRes.deferred,
      queue_length: this.#queue.length,
    };
  }

  /**
   * Enqueue and attempt to flush a `not_interested` feedback action.
   * @param {{ video_id: string, feedback_token: string, reason?: string, api_context?: Record<string, unknown> }} params
   */
  sendNotInterested(params) {
    return this.#enqueueItem({
      type: 'not_interested',
      video_id: params.video_id,
      feedback_token: params.feedback_token,
      reason: params.reason || 'not_interested',
      api_context: params.api_context,
    });
  }

  /**
   * Enqueue and attempt to flush a `dont_recommend_channel` feedback action.
   * @param {{ channel_id: string, video_id?: string, feedback_token: string, reason?: string, api_context?: Record<string, unknown> }} params
   */
  blockChannel(params) {
    return this.#enqueueItem({
      type: 'dont_recommend_channel',
      channel_id: params.channel_id,
      video_id: params.video_id || '',
      feedback_token: params.feedback_token,
      reason: params.reason || 'block_channel',
      api_context: params.api_context,
    });
  }

  /**
   * Flush the next queued feedback item respecting single-flight lock,
   * enabled config (`[R-10]`), min interval, per-minute cap, and 429/403 backoff.
   * @param {{ force?: boolean }} [params]
   */
  async flushNext(params = {}) {
    await this.#ensureLoaded();
    const force = Boolean(params?.force);

    if (this.#queue.length === 0) {
      return { flushed: false, sent: false, deferred: false, queue_length: 0, backoff_until: this.#backoffUntil };
    }
    if (this.#inFlight) {
      return { flushed: false, sent: false, deferred: true, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
    }

    const now = this.#nowFn();
    const cfg = this.#getConfig() || {};
    if (!force && cfg.enabled === false) {
      return { flushed: false, sent: false, deferred: false, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
    }
    const minInterval = Math.max(1000, Number(cfg.min_interval_ms ?? DEFAULT_MIN_INTERVAL_MS));
    const maxPerMinute = Math.max(1, Math.min(15, Number(cfg.max_per_minute ?? DEFAULT_MAX_PER_MINUTE)));

    if (!force && this.#backoffUntil > now) {
      this.#scheduleDrain(this.#backoffUntil - now);
      return { flushed: false, sent: false, deferred: true, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
    }

    if (!force && this.#lastSentAt > 0 && now - this.#lastSentAt < minInterval) {
      this.#scheduleDrain(minInterval - (now - this.#lastSentAt));
      return { flushed: false, sent: false, deferred: true, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
    }

    this.#pruneMinuteWindow(now);
    if (!force && this.#recentSentTimestamps.length >= maxPerMinute) {
      const waitMs = Math.max(1000, 60_000 - (now - this.#recentSentTimestamps[0]));
      this.#scheduleDrain(waitMs);
      return { flushed: false, sent: false, deferred: true, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
    }

    const item = this.#queue.shift();
    const ctx = item.api_context || this.#apiContext;
    if (!ctx || !ctx.context) {
      this.#queue.unshift(item);
      this.#lastError = 'Missing InnerTube API context';
      await this.#persist();
      this.#scheduleDrain(minInterval);
      return { flushed: false, sent: false, deferred: true, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
    }

    this.#inFlight = true;
    try {
      const origin = typeof ctx.origin === 'string' && ctx.origin ? ctx.origin : 'https://www.youtube.com';
      const apiKey = ctx.api_key || ctx.innertubeApiKey || '';
      const url = apiKey
        ? `${origin}/youtubei/v1/feedback?key=${encodeURIComponent(String(apiKey))}`
        : `${origin}/youtubei/v1/feedback`;

      const res = await this.#fetchPort(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: ctx.context,
          feedbackTokens: [item.feedback_token],
          isFeedbackTokenUnencrypted: false,
          shouldMerge: false,
        }),
      });

      const doneNow = this.#nowFn();
      if (res && res.ok) {
        this.#sentCount += 1;
        this.#lastSentAt = doneNow;
        this.#recentSentTimestamps.push(doneNow);
        this.#lastError = '';
        await this.#persist();
        if (item.video_id && typeof this.#onBlockedVideo === 'function') {
          try {
            await this.#onBlockedVideo(item.video_id);
          } catch {
            // Best-effort history mark.
          }
        }
        if (this.#queue.length > 0) this.#scheduleDrain(minInterval);
        return { flushed: true, sent: true, deferred: false, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
      }

      const status = res?.status ?? 0;
      this.#failedCount += 1;
      this.#lastError = `HTTP ${status}`;
      const isBackoffStatus = status === 429 || status === 403 || status >= 500;
      if (isBackoffStatus) {
        this.#backoffUntil = doneNow + (status === 429 || status === 403 ? BACKOFF_429_MS : minInterval * 2);
      }
      if (item.attempts + 1 < MAX_RETRIES) {
        this.#queue.unshift({ ...item, attempts: item.attempts + 1 });
        await this.#persist();
        this.#scheduleDrain(Math.max(minInterval, this.#backoffUntil - doneNow));
        return { flushed: true, sent: false, deferred: true, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
      }

      this.#droppedRetries += 1;
      await this.#persist();
      if (this.#queue.length > 0) this.#scheduleDrain(minInterval);
      return { flushed: true, sent: false, deferred: false, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
    } catch (err) {
      this.#failedCount += 1;
      this.#lastError = err instanceof Error ? err.message : String(err);
      if (item.attempts + 1 < MAX_RETRIES) {
        this.#queue.unshift({ ...item, attempts: item.attempts + 1 });
        await this.#persist();
        this.#scheduleDrain(minInterval * 2);
        return { flushed: true, sent: false, deferred: true, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
      }
      this.#droppedRetries += 1;
      await this.#persist();
      if (this.#queue.length > 0) this.#scheduleDrain(minInterval);
      return { flushed: true, sent: false, deferred: false, queue_length: this.#queue.length, backoff_until: this.#backoffUntil };
    } finally {
      this.#inFlight = false;
    }
  }

  /**
   * Inspect feedback queue metrics.
   */
  async getStats() {
    await this.#ensureLoaded();
    return {
      queue_length: this.#queue.length,
      sent_count: this.#sentCount,
      failed_count: this.#failedCount,
      dropped_retries: this.#droppedRetries,
      in_flight: this.#inFlight,
      backoff_until: this.#backoffUntil,
      last_error: this.#lastError,
    };
  }
}

/**
 * Factory helper preserving `createYtFeedback` compatibility.
 * @param {ConstructorParameters<typeof YtFeedback>[0]} deps
 */
export function createYtFeedback(deps) {
  return new YtFeedback(deps);
}
