/**
 * @fileoverview `yt.history` domain object (`class YtHistory`).
 * Owns VideoRecord lifecycle, atomic persistence port delegation,
 * dual-counter updates (API receipt vs viewport display), search/filter listing, and JSON export/import.
 */

import { VideoRecord } from './video-record.mjs';

/**
 * Filter unique non-empty video IDs preserving order.
 * @param {unknown[]} ids
 * @returns {string[]}
 */
function uniqueVideoIds(ids) {
  const out = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Stateful `yt.history` domain class backed by an atomic persistence port.
 */
export class YtHistory {
  /** @type {{
   *   getMany: (videoIds: string[]) => Promise<Record<string, Record<string, unknown>>>,
   *   updateMany: (
   *     videoIds: string[],
   *     mutator: (existing: Record<string, Record<string, unknown>>) => Record<string, Record<string, unknown>>
   *   ) => Promise<Record<string, Record<string, unknown>>>,
   *   putMany?: (records: Record<string, unknown>[]) => Promise<number>,
   *   listAll?: () => Promise<Record<string, unknown>[]>,
   *   deleteKeys?: (videoIds: string[]) => Promise<number>,
   *   clearAll?: () => Promise<number>,
   *   pruneExpired: (nowMs: number) => Promise<number>
   * }} */
  #persistencePort;
  /** @type {() => number} */
  #nowFn;
  /** @type {() => number} */
  #getTtlHours;

  /**
   * @param {{
   *   persistencePort: {
   *     getMany: (videoIds: string[]) => Promise<Record<string, Record<string, unknown>>>,
   *     updateMany: (
   *       videoIds: string[],
   *       mutator: (existing: Record<string, Record<string, unknown>>) => Record<string, Record<string, unknown>>
   *     ) => Promise<Record<string, Record<string, unknown>>>,
   *     putMany?: (records: Record<string, unknown>[]) => Promise<number>,
   *     listAll?: () => Promise<Record<string, unknown>[]>,
   *     deleteKeys?: (videoIds: string[]) => Promise<number>,
   *     clearAll?: () => Promise<number>,
   *     pruneExpired: (nowMs: number) => Promise<number>
   *   },
   *   nowFn?: () => number,
   *   getTtlHours?: () => number
   * }} deps
   */
  constructor({ persistencePort, nowFn = () => Date.now(), getTtlHours = () => 168 }) {
    if (!persistencePort || typeof persistencePort.getMany !== 'function' || typeof persistencePort.updateMany !== 'function') {
      throw new Error('YtHistory requires persistencePort with getMany and updateMany');
    }
    this.#persistencePort = persistencePort;
    this.#nowFn = nowFn;
    this.#getTtlHours = getTtlHours;
  }

  #resolveTtl(override) {
    const raw = typeof override === 'number' && Number.isFinite(override) ? override : this.#getTtlHours();
    return Math.max(1, Math.min(720, Math.round(raw || 168)));
  }

  /**
   * Read active non-expired VideoRecord state for a batch of video IDs.
   * @param {{ video_ids: string[] }} params
   */
  async queryState({ video_ids }) {
    const now = this.#nowFn();
    const ttl = this.#resolveTtl();
    const ids = uniqueVideoIds(video_ids);
    if (ids.length === 0) return { records: {} };

    const rawMap = await this.#persistencePort.getMany(ids);
    /** @type {Record<string, ReturnType<VideoRecord['toJSON']>>} */
    const records = {};
    for (const id of ids) {
      const raw = rawMap?.[id];
      if (!raw) continue;
      const rec = VideoRecord.fromJSON(id, raw, now, ttl);
      if (!rec.isExpired(now)) {
        records[id] = rec.toJSON();
      }
    }
    return { records };
  }

  /**
   * Atomically persist a batch of evaluated VideoRecord deltas in one transaction.
   * @param {{ records: Record<string, unknown>[], ttl_hours?: number }} params
   */
  async recordBatch({ records, ttl_hours }) {
    const now = this.#nowFn();
    const ttl = this.#resolveTtl(ttl_hours);
    const incomingMap = new Map();
    for (const raw of Array.isArray(records) ? records : []) {
      if (!raw || typeof raw.video_id !== 'string' || !raw.video_id.trim()) continue;
      const rec = VideoRecord.fromJSON(raw.video_id, raw, now, ttl);
      incomingMap.set(rec.video_id, rec);
    }
    const ids = [...incomingMap.keys()];
    if (ids.length === 0) return { updated: 0 };

    await this.#persistencePort.updateMany(ids, (existingMap) => {
      /** @type {Record<string, ReturnType<VideoRecord['toJSON']>>} */
      const next = {};
      for (const id of ids) {
        const incoming = incomingMap.get(id);
        const existing = existingMap?.[id] ?? null;
        next[id] = VideoRecord.mergeConcurrent(existing, incoming, now, ttl).toJSON();
      }
      return next;
    });

    return { updated: ids.length };
  }

  /**
   * Increment `shown_count` for cards genuinely confirmed visible in the viewport.
   * @param {{ video_ids: string[], scope?: string, ttl_hours?: number }} params
   */
  async markShown({ video_ids, ttl_hours }) {
    const now = this.#nowFn();
    const ttl = this.#resolveTtl(ttl_hours);
    const ids = uniqueVideoIds(video_ids);
    if (ids.length === 0) return { updated: 0, shown_counts: {} };

    const written = await this.#persistencePort.updateMany(ids, (existingMap) => {
      /** @type {Record<string, ReturnType<VideoRecord['toJSON']>>} */
      const next = {};
      for (const id of ids) {
        const existing = existingMap?.[id];
        const base = existing && !(existing.expires_at > 0 && existing.expires_at <= now)
          ? VideoRecord.fromJSON(id, existing, now, ttl)
          : new VideoRecord(id, now, ttl);
        base.markShown({ nowMs: now, ttlHours: ttl });
        next[id] = base.toJSON();
      }
      return next;
    });

    /** @type {Record<string, number>} */
    const shownCounts = {};
    for (const id of ids) {
      shownCounts[id] = typeof written?.[id]?.shown_count === 'number' ? written[id].shown_count : 1;
    }
    return { updated: ids.length, shown_counts: shownCounts };
  }

  /**
   * Mark a video as clicked/picked atomically without fabricating API or shown counts.
   * @param {{ video_id: string, ttl_hours?: number }} params
   */
  async markPicked({ video_id, ttl_hours }) {
    const now = this.#nowFn();
    const ttl = this.#resolveTtl(ttl_hours);
    const id = typeof video_id === 'string' ? video_id.trim() : '';
    if (!id) throw new Error('markPicked requires non-empty video_id');

    const written = await this.#persistencePort.updateMany([id], (existingMap) => {
      const existing = existingMap?.[id];
      const rec = existing && !(existing.expires_at > 0 && existing.expires_at <= now)
        ? VideoRecord.fromJSON(id, existing, now, ttl)
        : new VideoRecord(id, now, ttl);
      rec.markPicked({ nowMs: now, ttlHours: ttl });
      return { [id]: rec.toJSON() };
    });

    const out = written?.[id] || new VideoRecord(id, now, ttl).markPicked({ nowMs: now, ttlHours: ttl }).toJSON();
    return {
      video_id: id,
      picked: Boolean(out.picked),
      picked_at: Number(out.picked_at || now),
      expires_at: Number(out.expires_at),
    };
  }

  /**
   * Mark watched progress atomically using monotonic max progress and active TTL.
   * @param {{ video_id: string, watched_percent: number, ttl_hours?: number }} params
   */
  async markWatched({ video_id, watched_percent, ttl_hours }) {
    const now = this.#nowFn();
    const ttl = this.#resolveTtl(ttl_hours);
    const id = typeof video_id === 'string' ? video_id.trim() : '';
    if (!id) throw new Error('markWatched requires non-empty video_id');

    const written = await this.#persistencePort.updateMany([id], (existingMap) => {
      const existing = existingMap?.[id];
      const rec = existing && !(existing.expires_at > 0 && existing.expires_at <= now)
        ? VideoRecord.fromJSON(id, existing, now, ttl)
        : new VideoRecord(id, now, ttl);
      rec.markWatched({ watched_percent, nowMs: now, ttlHours: ttl });
      return { [id]: rec.toJSON() };
    });

    const out = written?.[id];
    return {
      video_id: id,
      watched_percent: Number(out?.watched_percent ?? Math.max(0, Math.min(100, Math.round(watched_percent || 0)))),
      watched_at: Number(out?.watched_at ?? now),
      expires_at: Number(out?.expires_at ?? (now + ttl * 3600_000)),
    };
  }

  /**
   * Mark explicit user block / negative feedback atomically using active TTL.
   * @param {{ video_id: string, blocked?: boolean, ttl_hours?: number }} params
   */
  async markBlocked({ video_id, blocked = true, ttl_hours }) {
    const now = this.#nowFn();
    const ttl = this.#resolveTtl(ttl_hours);
    const id = typeof video_id === 'string' ? video_id.trim() : '';
    if (!id) throw new Error('markBlocked requires non-empty video_id');

    const written = await this.#persistencePort.updateMany([id], (existingMap) => {
      const existing = existingMap?.[id];
      const rec = existing && !(existing.expires_at > 0 && existing.expires_at <= now)
        ? VideoRecord.fromJSON(id, existing, now, ttl)
        : new VideoRecord(id, now, ttl);
      rec.markBlocked({ blocked, nowMs: now, ttlHours: ttl });
      return { [id]: rec.toJSON() };
    });

    const out = written?.[id];
    return {
      video_id: id,
      blocked: Boolean(out?.blocked ?? blocked),
      blocked_at: Number(out?.blocked_at ?? (blocked ? now : 0)),
      expires_at: Number(out?.expires_at ?? (now + ttl * 3600_000)),
    };
  }

  /**
   * Query persistent VideoRecords for Tab 4 History view.
   * @param {{
   *   search?: string,
   *   filter?: 'all' | 'shown' | 'api_loaded' | 'picked' | 'watched' | 'blocked' | 'dropped',
   *   sort?: 'last_seen_desc' | 'shown_desc' | 'api_desc' | 'dropped_desc',
   *   limit?: number,
   *   offset?: number
   * }} [params]
   */
  async listRecords(params = {}) {
    const now = this.#nowFn();
    const ttl = this.#resolveTtl();
    const allRaw = typeof this.#persistencePort.listAll === 'function'
      ? await this.#persistencePort.listAll()
      : [];
    const search = typeof params.search === 'string' ? params.search.trim().toLowerCase() : '';
    const filter = params.filter || 'all';
    const sort = params.sort || 'last_seen_desc';
    const limit = Math.max(1, Math.min(500, Number(params.limit ?? 200)));
    const offset = Math.max(0, Number(params.offset ?? 0));

    const items = [];
    for (const raw of allRaw) {
      if (!raw || typeof raw.video_id !== 'string' || !raw.video_id) continue;
      const rec = VideoRecord.fromJSON(raw.video_id, raw, now, ttl);
      if (rec.isExpired(now)) continue;

      if (filter === 'shown' && rec.shown_count <= 0) continue;
      if (filter === 'api_loaded' && rec.api_count <= 0) continue;
      if (filter === 'picked' && !rec.picked) continue;
      if (filter === 'watched' && rec.watched_percent <= 0) continue;
      if (filter === 'blocked' && !rec.blocked) continue;
      if (filter === 'dropped' && rec.last_action !== 'dropped' && rec.dropped_count <= 0) continue;

      if (search) {
        const hay = `${rec.video_id}\n${rec.title}\n${rec.channel_name}\n${rec.last_rules.join(' ')}`.toLowerCase();
        if (!hay.includes(search)) continue;
      }
      items.push(rec.toJSON());
    }

    items.sort((a, b) => {
      if (sort === 'shown_desc') return (b.shown_count - a.shown_count) || (b.last_seen_at - a.last_seen_at);
      if (sort === 'api_desc') return (b.api_count - a.api_count) || (b.last_seen_at - a.last_seen_at);
      if (sort === 'dropped_desc') return (b.dropped_count - a.dropped_count) || (b.last_seen_at - a.last_seen_at);
      return (b.last_seen_at - a.last_seen_at) || (b.shown_count - a.shown_count);
    });

    return {
      total: items.length,
      records: items.slice(offset, offset + limit),
    };
  }

  /**
   * Remove records by mode ('all' | 'expired' | 'single').
   * @param {{ mode: 'all' | 'expired' | 'single', video_id?: string }} params
   */
  async clearRecords({ mode, video_id }) {
    const now = this.#nowFn();
    if (mode === 'expired') {
      const removed = await this.#persistencePort.pruneExpired(now);
      return { removed };
    }
    if (mode === 'single') {
      const id = typeof video_id === 'string' ? video_id.trim() : '';
      if (!id || typeof this.#persistencePort.deleteKeys !== 'function') return { removed: 0 };
      const removed = await this.#persistencePort.deleteKeys([id]);
      return { removed };
    }
    if (mode === 'all') {
      if (typeof this.#persistencePort.clearAll === 'function') {
        const removed = await this.#persistencePort.clearAll();
        return { removed };
      }
      const list = typeof this.#persistencePort.listAll === 'function'
        ? await this.#persistencePort.listAll()
        : [];
      const keys = list.map((r) => r?.video_id).filter((x) => typeof x === 'string' && x);
      const removed = keys.length > 0 && typeof this.#persistencePort.deleteKeys === 'function'
        ? await this.#persistencePort.deleteKeys(keys)
        : 0;
      return { removed };
    }
    throw new Error(`Unsupported clearRecords mode: ${mode}`);
  }

  /**
   * Export or import full VideoRecord history JSON.
   * @param {{ op: 'export' | 'import', data?: { records: Record<string, unknown>[] }, merge?: boolean }} params
   */
  async exportImport({ op, data, merge = true }) {
    const now = this.#nowFn();
    const ttl = this.#resolveTtl();
    if (op === 'export') {
      const allRaw = typeof this.#persistencePort.listAll === 'function'
        ? await this.#persistencePort.listAll()
        : [];
      const records = [];
      for (const raw of allRaw) {
        if (!raw || typeof raw.video_id !== 'string' || !raw.video_id) continue;
        const rec = VideoRecord.fromJSON(raw.video_id, raw, now, ttl);
        if (!rec.isExpired(now)) records.push(rec.toJSON());
      }
      records.sort((a, b) => b.last_seen_at - a.last_seen_at);
      return { records };
    }

    if (op === 'import') {
      const rawList = Array.isArray(data?.records) ? data.records : [];
      if (!merge && typeof this.#persistencePort.clearAll === 'function') {
        await this.#persistencePort.clearAll();
      }
      const byId = new Map();
      for (const raw of rawList) {
        if (!raw || typeof raw.video_id !== 'string' || !raw.video_id.trim()) continue;
        const rec = VideoRecord.fromJSON(raw.video_id, raw, now, ttl);
        if (!rec.isExpired(now)) {
          byId.set(rec.video_id, rec);
        }
      }
      const ids = [...byId.keys()];
      if (ids.length === 0) return { imported: 0 };

      await this.#persistencePort.updateMany(ids, (existingMap) => {
        /** @type {Record<string, ReturnType<VideoRecord['toJSON']>>} */
        const next = {};
        for (const id of ids) {
          const inc = byId.get(id);
          const rawCur = merge ? existingMap?.[id] : null;
          const cur = rawCur && !(rawCur.expires_at > 0 && rawCur.expires_at <= now) ? rawCur : null;
          if (!cur) {
            next[id] = inc.toJSON();
            continue;
          }
          const base = VideoRecord.fromJSON(id, cur, now, ttl);
          next[id] = new VideoRecord(id, now, ttl, {
            video_id: id,
            title: inc.title || base.title,
            channel_name: inc.channel_name || base.channel_name,
            api_count: Math.max(base.api_count, inc.api_count),
            shown_count: Math.max(base.shown_count, inc.shown_count),
            first_seen_at: Math.min(base.first_seen_at, inc.first_seen_at),
            last_seen_at: Math.max(base.last_seen_at, inc.last_seen_at),
            last_shown_at: Math.max(base.last_shown_at, inc.last_shown_at),
            expires_at: Math.max(base.expires_at, inc.expires_at),
            picked: base.picked || inc.picked,
            picked_at: Math.max(base.picked_at, inc.picked_at),
            watched_percent: Math.max(base.watched_percent, inc.watched_percent),
            watched_at: Math.max(base.watched_at, inc.watched_at),
            blocked: base.blocked || inc.blocked,
            blocked_at: Math.max(base.blocked_at, inc.blocked_at),
            last_action: inc.last_seen_at >= base.last_seen_at ? inc.last_action : base.last_action,
            last_weight: inc.last_seen_at >= base.last_seen_at ? inc.last_weight : base.last_weight,
            last_rules: inc.last_seen_at >= base.last_seen_at ? inc.last_rules : base.last_rules,
            dropped_count: Math.max(base.dropped_count, inc.dropped_count),
          }).toJSON();
        }
        return next;
      });
      return { imported: ids.length };
    }

    throw new Error(`Unsupported exportImport op: ${op}`);
  }

  /**
   * Prune expired records using PersistencePort index range deletion.
   * @param {{ now_ms?: number }} [params]
   */
  async pruneExpired(params = {}) {
    const now = typeof params?.now_ms === 'number' && Number.isFinite(params.now_ms) ? params.now_ms : this.#nowFn();
    const removed = await this.#persistencePort.pruneExpired(now);
    return { removed: Math.max(0, Number(removed || 0)) };
  }
}

/**
 * Factory helper preserving `createYtHistory` compatibility.
 * @param {ConstructorParameters<typeof YtHistory>[0]} deps
 */
export function createYtHistory(deps) {
  return new YtHistory(deps);
}
