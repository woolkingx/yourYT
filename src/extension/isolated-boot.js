/**
 * Isolated World bootstrap (`document_start`).
 * Dynamically loads the ESM module `isolated-world.mjs`.
 */
(() => {
  const url = browser.runtime.getURL('src/extension/isolated-world.mjs');
  import(url).catch((err) => {
    console.error('[yourYT] Failed to load isolated-world.mjs', err);
  });
})();
