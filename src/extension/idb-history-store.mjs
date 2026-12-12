/**
 * @fileoverview Single-transaction Atomic IndexedDB persistence adapter (`class IdbHistoryStore`)
 * for `yt.history` (`VideoRecord`). Restores `'videos'` store with `DB_VERSION = 2` for clean
 * v0.3 upgrade, enforces single-tx `updateMany`, and uses `'expires_at'` index range pruning.
 */

const DB_NAME = 'yourYT_history_db';
const DB_VERSION = 2;
const STORE_NAME = 'videos';
const EXPIRES_INDEX = 'expires_at';

/**
 * Open (or lazily upgrade v1 -> v2) IndexedDB instance preserving v0.3 `videos` store.
 * @returns {Promise<IDBDatabase>}
 */
function openHistoryDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      let store;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        store = db.createObjectStore(STORE_NAME, { keyPath: 'video_id' });
      } else {
        store = req.transaction.objectStore(STORE_NAME);
      }
      if (!store.indexNames.contains(EXPIRES_INDEX)) {
        store.createIndex(EXPIRES_INDEX, EXPIRES_INDEX, { unique: false });
      }
    };
    req.onblocked = () => reject(new Error('IndexedDB open blocked by another connection'));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

/**
 * Encapsulated IndexedDB persistence port class for `YtHistory`.
 */
export class IdbHistoryStore {
  /** @type {Promise<IDBDatabase> | null} */
  #dbPromise = null;

  #getDb() {
    if (!this.#dbPromise) {
      this.#dbPromise = openHistoryDb()
        .then((db) => {
          db.onversionchange = () => {
            db.close();
            this.#dbPromise = null;
          };
          db.onclose = () => {
            this.#dbPromise = null;
          };
          return db;
        })
        .catch((err) => {
          this.#dbPromise = null;
          throw err;
        });
    }
    return this.#dbPromise;
  }

  /**
   * Batch read records by video_id list inside one `'readonly'` transaction.
   * @param {string[]} videoIds
   * @returns {Promise<Record<string, Record<string, unknown>>>}
   */
  async getMany(videoIds) {
    const ids = Array.isArray(videoIds) ? videoIds.filter(Boolean) : [];
    if (ids.length === 0) return {};
    const db = await this.#getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      /** @type {Record<string, Record<string, unknown>>} */
      const out = {};

      for (const id of ids) {
        const req = store.get(id);
        req.onsuccess = () => {
          if (req.result) out[id] = req.result;
        };
      }
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error || new Error('IDB getMany transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IDB getMany transaction aborted'));
    });
  }

  /**
   * Atomic single-transaction read-modify-write across a batch of `video_id` keys (`[F-01]`).
   * @param {string[]} videoIds
   * @param {(existing: Record<string, Record<string, unknown>>) => Record<string, Record<string, unknown>>} mutatorFn
   * @returns {Promise<Record<string, Record<string, unknown>>>}
   */
  async updateMany(videoIds, mutatorFn) {
    const ids = [...new Set((Array.isArray(videoIds) ? videoIds : []).filter(Boolean))];
    if (ids.length === 0) return {};
    const db = await this.#getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      /** @type {Record<string, Record<string, unknown>>} */
      const existing = {};
      let pendingReads = ids.length;
      /** @type {Record<string, Record<string, unknown>>} */
      let written = {};

      const applyWrites = () => {
        try {
          written = mutatorFn(existing) || {};
          for (const rec of Object.values(written)) {
            if (rec && typeof rec.video_id === 'string' && rec.video_id) {
              store.put(rec);
            }
          }
        } catch (err) {
          tx.abort();
          reject(err);
        }
      };

      for (const id of ids) {
        const req = store.get(id);
        req.onsuccess = () => {
          if (req.result) existing[id] = req.result;
          pendingReads -= 1;
          if (pendingReads === 0) applyWrites();
        };
        req.onerror = () => {
          pendingReads -= 1;
          if (pendingReads === 0) applyWrites();
        };
      }

      tx.oncomplete = () => resolve(written);
      tx.onerror = () => reject(tx.error || new Error('IDB updateMany transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IDB updateMany transaction aborted'));
    });
  }

  /**
   * Bulk write normalized records inside a single `'readwrite'` transaction.
   * @param {Record<string, unknown>[]} records
   * @returns {Promise<number>}
   */
  async putMany(records) {
    const list = Array.isArray(records) ? records.filter((r) => r && r.video_id) : [];
    if (list.length === 0) return 0;
    const db = await this.#getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const rec of list) store.put(rec);
      tx.oncomplete = () => resolve(list.length);
      tx.onerror = () => reject(tx.error || new Error('IDB putMany failed'));
      tx.onabort = () => reject(tx.error || new Error('IDB putMany aborted'));
    });
  }

  /**
   * List all stored records for History UI inspection & JSON export.
   * @returns {Promise<Record<string, unknown>[]>}
   */
  async listAll() {
    const db = await this.#getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      tx.onerror = () => reject(tx.error || new Error('IDB listAll failed'));
      tx.onabort = () => reject(tx.error || new Error('IDB listAll aborted'));
    });
  }

  /**
   * Delete specific keys inside one `'readwrite'` transaction.
   * @param {string[]} videoIds
   * @returns {Promise<number>}
   */
  async deleteKeys(videoIds) {
    const ids = [...new Set((Array.isArray(videoIds) ? videoIds : []).filter(Boolean))];
    if (ids.length === 0) return 0;
    const db = await this.#getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const id of ids) store.delete(id);
      tx.oncomplete = () => resolve(ids.length);
      tx.onerror = () => reject(tx.error || new Error('IDB deleteKeys failed'));
      tx.onabort = () => reject(tx.error || new Error('IDB deleteKeys aborted'));
    });
  }

  /**
   * Clear all history records cleanly, returning prior count.
   * @returns {Promise<number>}
   */
  async clearAll() {
    const db = await this.#getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      let countBefore = 0;
      const countReq = store.count();
      countReq.onsuccess = () => {
        countBefore = Number(countReq.result || 0);
        store.clear();
      };
      tx.oncomplete = () => resolve(countBefore);
      tx.onerror = () => reject(tx.error || new Error('IDB clearAll failed'));
      tx.onabort = () => reject(tx.error || new Error('IDB clearAll aborted'));
    });
  }

  /**
   * Delete expired records using `expires_at` index range cursor (`IDBKeyRange.upperBound(nowMs)`).
   * @param {number} [nowMs]
   * @returns {Promise<number>}
   */
  async pruneExpired(nowMs = Date.now()) {
    const db = await this.#getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index(EXPIRES_INDEX);
      const range = IDBKeyRange.upperBound(nowMs);
      let removed = 0;

      const cursorReq = index.openCursor(range);
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const val = cursor.value;
        if (val && typeof val.expires_at === 'number' && val.expires_at > 0) {
          cursor.delete();
          removed += 1;
        }
        cursor.continue();
      };

      tx.oncomplete = () => resolve(removed);
      tx.onerror = () => reject(tx.error || new Error('IDB pruneExpired failed'));
      tx.onabort = () => reject(tx.error || new Error('IDB pruneExpired aborted'));
    });
  }
}

/**
 * Factory helper preserving `createIdbHistoryStore` compatibility.
 */
export function createIdbHistoryStore() {
  return new IdbHistoryStore();
}
