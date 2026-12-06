const MS_PER_HOUR = 3600 * 1000;
const DEFAULT_TTL_HOURS = 168;

/**
 * `yt.history` domain node: sliding-window impression & picked cache over an
 * injected persistence port (`{ getMany, putMany, getAll, deleteMany }`).
 *
 * @param {{
 *   persistencePort: {
 *     getMany: (ids: string[]) => Promise<Record<string, any>>,
 *     putMany: (entries: Array<Record<string, any>>) => Promise<void>,
 *     getAll: () => Promise<Array<Record<string, any>>>,
 *     deleteMany: (ids: string[]) => Promise<void>
 *   }
 * }} deps
 */
export function createYtHistory({ persistencePort }) {
  /**
   * @param {{ video_ids: string[], ttl_hours: number, now_ms?: number }} payload
   */
  async function recordImpressions(payload) {
    const now = typeof payload.now_ms === 'number' ? payload.now_ms : Date.now();
    const expiresAt = now + payload.ttl_hours * MS_PER_HOUR;
    const uniqueIds = [...new Set(payload.video_ids)];
    if (uniqueIds.length === 0) return { updated_count: 0 };

    const existing = await persistencePort.getMany(uniqueIds);
    const toPut = uniqueIds.map((id) => {
      const prev = existing[id];
      const active = prev && prev.expires_at > now ? prev : null;
      return {
        video_id: id,
        seen_count: active ? active.seen_count + 1 : 1,
        picked: active ? Boolean(active.picked) : false,
        last_seen_at: now,
        expires_at: expiresAt,
      };
    });

    await persistencePort.putMany(toPut);
    return { updated_count: toPut.length };
  }

  /**
   * @param {{ video_id: string, ttl_hours?: number, now_ms?: number }} payload
   */
  async function markPicked(payload) {
    const now = typeof payload.now_ms === 'number' ? payload.now_ms : Date.now();
    const ttlHours = typeof payload.ttl_hours === 'number' ? payload.ttl_hours : DEFAULT_TTL_HOURS;
    const expiresAt = now + ttlHours * MS_PER_HOUR;

    const existing = await persistencePort.getMany([payload.video_id]);
    const prev = existing[payload.video_id];
    const active = prev && prev.expires_at > now ? prev : null;

    await persistencePort.putMany([
      {
        video_id: payload.video_id,
        seen_count: active ? active.seen_count : 1,
        picked: true,
        last_seen_at: now,
        expires_at: expiresAt,
      },
    ]);

    return { video_id: payload.video_id, picked: true };
  }

  /**
   * @param {{ video_ids: string[], now_ms?: number }} payload
   */
  async function queryState(payload) {
    const now = typeof payload.now_ms === 'number' ? payload.now_ms : Date.now();
    const uniqueIds = [...new Set(payload.video_ids)];
    if (uniqueIds.length === 0) return { entries: {} };

    const raw = await persistencePort.getMany(uniqueIds);
    /** @type {Record<string, any>} */
    const entries = {};
    for (const [id, entry] of Object.entries(raw)) {
      if (entry && entry.expires_at > now) {
        entries[id] = entry;
      }
    }
    return { entries };
  }

  /**
   * @param {{ now_ms?: number }} [payload]
   */
  async function pruneExpired(payload = {}) {
    const now = typeof payload.now_ms === 'number' ? payload.now_ms : Date.now();
    const all = await persistencePort.getAll();
    const expiredIds = all.filter((e) => e.expires_at <= now).map((e) => e.video_id);
    if (expiredIds.length > 0) {
      await persistencePort.deleteMany(expiredIds);
    }
    return { pruned_count: expiredIds.length };
  }

  /**
   * Compute the compact `exclude_video_ids` list for the Main World synchronous mirror.
   * @param {{ max_impressions: number, exclude_picked: boolean, now_ms?: number }} opts
   * @returns {Promise<string[]>}
   */
  async function getExcludeIds(opts) {
    const now = typeof opts.now_ms === 'number' ? opts.now_ms : Date.now();
    const all = await persistencePort.getAll();
    return all
      .filter((e) => e.expires_at > now && ((opts.exclude_picked && e.picked) || (!e.picked && e.seen_count >= opts.max_impressions)))
      .map((e) => e.video_id);
  }

  return Object.freeze({
    recordImpressions,
    markPicked,
    queryState,
    pruneExpired,
    getExcludeIds,
  });
}
