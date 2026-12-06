/**
 * Shared switchable theme manager for popup (`panel.html`) and options (`options.html`).
 */

import { t } from './i18n.mjs';

const STORAGE_KEY = 'youryt_ui_theme';

export const THEME_OPTIONS = Object.freeze([
  { id: 'auto', key: 'theme_auto' },
  { id: 'dark', key: 'theme_dark' },
  { id: 'light', key: 'theme_light' },
  { id: 'youtube', key: 'theme_youtube' },
]);

/**
 * Populate or refresh theme `<select>` option labels in the active language.
 * @param {HTMLSelectElement | null} selectEl
 */
export function refreshThemeLabels(selectEl) {
  if (!selectEl) return;
  const currentVal = selectEl.value;
  while (selectEl.firstChild) selectEl.removeChild(selectEl.firstChild);
  for (const opt of THEME_OPTIONS) {
    const el = document.createElement('option');
    el.value = opt.id;
    el.textContent = t(opt.key);
    selectEl.appendChild(el);
  }
  if (currentVal && THEME_OPTIONS.some((o) => o.id === currentVal)) {
    selectEl.value = currentVal;
  }
}

/**
 * Apply theme id to `<html>`. `'auto'` removes `data-theme` so CSS `prefers-color-scheme` applies.
 * @param {string} themeId
 */
export function applyTheme(themeId) {
  const valid = THEME_OPTIONS.some((opt) => opt.id === themeId) ? themeId : 'auto';
  if (valid === 'auto') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', valid);
  }
}

/**
 * Initialize theme from `browser.storage.local` and bind an optional `<select>` element.
 * @param {HTMLSelectElement | null} selectEl
 * @returns {Promise<string>}
 */
export async function initTheme(selectEl) {
  refreshThemeLabels(selectEl);

  let current = 'auto';
  try {
    const stored = await browser.storage.local.get(STORAGE_KEY);
    if (typeof stored?.[STORAGE_KEY] === 'string') {
      current = stored[STORAGE_KEY];
    }
  } catch {
    // Ignore storage read failure in constrained preview contexts.
  }

  applyTheme(current);
  if (selectEl) {
    selectEl.value = current;
    selectEl.addEventListener('change', async (e) => {
      const next = /** @type {HTMLSelectElement} */ (e.target).value;
      applyTheme(next);
      try {
        await browser.storage.local.set({ [STORAGE_KEY]: next });
      } catch {
        // Ignore storage write failure.
      }
    });
  }

  if (browser?.storage?.onChanged) {
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
      const next = changes[STORAGE_KEY].newValue || 'auto';
      applyTheme(next);
      if (selectEl && selectEl.value !== next) {
        selectEl.value = next;
      }
    });
  }

  return current;
}
