/**
 * `yt.feedback` node: honest, rate-limited negative feedback queue for YouTube
 * (`/youtubei/v1/feedback`). Triggered only by explicit block actions or
 * configured filter rules, never by impression cooling or `picked` state.
 */

const ONE_MINUTE_MS = 60 * 1000;
const BACKOFF_MS = 5 * 60 * 1000;

/**
 * @param {{
 *   sendFeedbackRequest: (feedbackToken: string) => Promise<{ ok: boolean, status: number }>,
 *   nowFn?: () => number
 * }} deps
 */
export function createYtFeedback({ sendFeedbackRequest, nowFn = Date.now }) {
  /** @type {Array<{ key: string, token: string, kind: 'not_interested' | 'block_channel' }>} */
  const queue = [];
  const sentKeys = new Set();
  /** @type {number[]} */
  const recentTimestamps = [];
  let backoffUntil = 0;
  let lastSentAt = 0;
  let sentCount = 0;

  /**
   * @param {{ video_id: string, feedback_token?: string | null }} payload
   */
  function sendNotInterested(payload) {
    const key = `video:${payload.video_id}`;
    if (!payload.feedback_token || sentKeys.has(key) || queue.some((q) => q.key === key)) {
      return { video_id: payload.video_id, queued: false };
    }
    queue.push({ key, token: payload.feedback_token, kind: 'not_interested' });
    return { video_id: payload.video_id, queued: true };
  }

  /**
   * @param {{ channel_id: string, channel_name?: string | null, feedback_token?: string | null }} payload
   */
  function blockChannel(payload) {
    const key = `channel:${payload.channel_id}`;
    if (!payload.feedback_token || sentKeys.has(key) || queue.some((q) => q.key === key)) {
      return { channel_id: payload.channel_id, blocked: false };
    }
    queue.push({ key, token: payload.feedback_token, kind: 'block_channel' });
    return { channel_id: payload.channel_id, blocked: true };
  }

  /**
   * Drain at most one eligible queued feedback item respecting interval, per-minute cap, and 429/403 backoff.
   * @param {{ min_interval_ms?: number, max_per_minute?: number }} [opts]
   * @returns {Promise<{ dispatched: boolean, remaining: number, backed_off: boolean }>}
   */
  async function flushNext(opts = {}) {
    const now = nowFn();
    if (now < backoffUntil) {
      return { dispatched: false, remaining: queue.length, backed_off: true };
    }
    if (queue.length === 0) {
      return { dispatched: false, remaining: 0, backed_off: false };
    }

    const minInterval = typeof opts.min_interval_ms === 'number' ? opts.min_interval_ms : 4000;
    const maxPerMinute = typeof opts.max_per_minute === 'number' ? opts.max_per_minute : 5;

    if (now - lastSentAt < minInterval) {
      return { dispatched: false, remaining: queue.length, backed_off: false };
    }

    while (recentTimestamps.length > 0 && now - recentTimestamps[0] >= ONE_MINUTE_MS) {
      recentTimestamps.shift();
    }
    if (recentTimestamps.length >= maxPerMinute) {
      return { dispatched: false, remaining: queue.length, backed_off: false };
    }

    const next = queue.shift();
    if (!next) {
      return { dispatched: false, remaining: 0, backed_off: false };
    }

    const res = await sendFeedbackRequest(next.token);
    if (res.status === 429 || res.status === 403) {
      backoffUntil = now + BACKOFF_MS;
      return { dispatched: false, remaining: queue.length, backed_off: true };
    }

    if (res.ok) {
      sentKeys.add(next.key);
      recentTimestamps.push(now);
      lastSentAt = now;
      sentCount += 1;
    }

    return { dispatched: res.ok, remaining: queue.length, backed_off: false };
  }

  function getStats() {
    return {
      queued: queue.length,
      sent_count: sentCount,
      backed_off: nowFn() < backoffUntil,
    };
  }

  return Object.freeze({
    sendNotInterested,
    blockChannel,
    flushNext,
    getStats,
  });
}
