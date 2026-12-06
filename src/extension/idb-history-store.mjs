/**
 * IndexedDB persistence adapter for `yt.history`.
 */

const DB_NAME = 'yourYT_history_db';
const DB_VERSION = 1;
const STORE_NAME = 'videos';

/**
 * Open or upgrade the IndexedDB database.
 * @returns {Promise<IDBDatabase>}
 */
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'video_id' });
        store.createIndex('expires_at', 'expires_at', { unique: false });
      }
    };
    req.onblocked = () => reject(new Error('IndexedDB open blocked by another connection'));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

/**
 * Create a persistence port compatible with `createYtHistory`.
 */
export function createIdbHistoryPort() {
  /** @type {Promise<IDBDatabase> | null} */
  let dbPromise = null;

  function getDb() {
    if (!dbPromise) {
      dbPromise = openDb()
        .then((db) => {
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          db.onclose = () => {
            dbPromise = null;
          };
          return db;
        })
        .catch((err) => {
          dbPromise = null;
          throw err;
        });
    }
    return dbPromise;
  }

  /**
   * @param {string[]} ids
   * @returns {Promise<Record<string, any>>}
   */
  async function getMany(ids) {
    if (ids.length === 0) return {};
    const db = await getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      /** @type {Record<string, any>} */
      const out = {};
      for (const id of ids) {
        const req = store.get(id);
        req.onsuccess = () => {
          if (req.result) out[id] = req.result;
        };
      }
      tx.oncomplete = () => resolve(out);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB getMany aborted'));
      tx.onerror = () => reject(tx.error || new Error('IndexedDB getMany failed'));
    });
  }

  /**
   * @param {Array<Record<string, any>>} entries
   * @returns {Promise<void>}
   */
  async function putMany(entries) {
    if (entries.length === 0) return;
    const db = await getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const entry of entries) {
        store.put(entry);
      }
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error('IndexedDB putMany aborted'));
      tx.onerror = () => reject(tx.error || new Error('IndexedDB putMany failed'));
    });
  }

  /**
   * @returns {Promise<Array<Record<string, any>>>}
   */
  async function getAll() {
    const db = await getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      /** @type {Array<Record<string, any>>} */
      let rows = [];
      req.onsuccess = () => {
        rows = Array.isArray(req.result) ? req.result : [];
      };
      req.onerror = () => reject(req.error || new Error('IndexedDB getAll request failed'));
      tx.oncomplete = () => resolve(rows);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB getAll aborted'));
      tx.onerror = () => reject(tx.error || new Error('IndexedDB getAll failed'));
    });
  }

  /**
   * @param {string[]} ids
   * @returns {Promise<void>}
   */
  async function deleteMany(ids) {
    if (ids.length === 0) return;
    const db = await getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const id of ids) {
        store.delete(id);
      }
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error('IndexedDB deleteMany aborted'));
      tx.onerror = () => reject(tx.error || new Error('IndexedDB deleteMany failed'));
    });
  }

  return Object.freeze({
    getMany,
    putMany,
    getAll,
    deleteMany,
  });
}
