/**
 * Standard `_locales/<lang>/messages.json` i18n loader & runtime service (`zh_TW` / `en`).
 * Keeps all translated copy strictly inside `_locales/` (single source of truth shared with `manifest.json`),
 * using native `browser.i18n` in `Auto` mode and deterministic `_locales` catalog fetch for explicit overrides.
 */

const STORAGE_KEY_LANG = 'youryt_ui_lang';
const FALLBACK_LOCALE = 'en';

export const LANG_OPTIONS = Object.freeze([
  { id: 'auto', label: '🌐 Auto' },
  { id: 'zh_TW', label: '繁體中文' },
  { id: 'en', label: 'English' },
]);

/**
 * Resolve effective locale id (`zh_TW` or `en`) from user preference and runtime UI language.
 * @param {string} pref
 * @returns {'zh_TW' | 'en'}
 */
export function resolveEffectiveLang(pref) {
  if (pref === 'zh_TW' || pref === 'en') return pref;
  try {
    const uiLang = (
      (typeof browser !== 'undefined' && browser.i18n?.getUILanguage?.()) ||
      (typeof navigator !== 'undefined' && navigator.language) ||
      'en'
    ).toLowerCase();
    return uiLang.startsWith('zh') ? 'zh_TW' : 'en';
  } catch {
    return FALLBACK_LOCALE;
  }
}

async function defaultFetchLocale(locale) {
  const url =
    typeof browser !== 'undefined' && typeof browser.runtime?.getURL === 'function'
      ? browser.runtime.getURL(`_locales/${locale}/messages.json`)
      : new URL(`../../_locales/${locale}/messages.json`, import.meta.url).href;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to load locale ${locale}: HTTP ${res.status}`);
  }
  return res.json();
}

export class I18nService {
  /** @type {(locale: string) => Promise<Record<string, { message: string, placeholders?: Record<string, { content: string }> }>>} */
  #loadLocaleFn;
  /** @type {'auto' | 'zh_TW' | 'en'} */
  #pref = 'auto';
  /** @type {'zh_TW' | 'en'} */
  #currentLang = FALLBACK_LOCALE;
  /** @type {Record<string, Record<string, { message: string, placeholders?: Record<string, { content: string }> }>>} */
  #catalogs = {};
  /** @type {Map<string, Promise<void>>} */
  #inFlight = new Map();
  /** @type {number} */
  #switchEpoch = 0;
  /** @type {boolean} */
  #storageBound = false;
  /** @type {HTMLSelectElement | null} */
  #boundSelect = null;
  /** @type {(() => void) | null} */
  #onChange = null;

  /**
   * @param {{ loadLocaleFn?: (locale: string) => Promise<Record<string, unknown>> }} [deps]
   */
  constructor({ loadLocaleFn = defaultFetchLocale } = {}) {
    this.#loadLocaleFn = loadLocaleFn;
  }

  async #ensureLoaded(locale) {
    if (this.#catalogs[locale]) return;
    if (!this.#inFlight.has(locale)) {
      const p = Promise.resolve()
        .then(() => this.#loadLocaleFn(locale))
        .then((dict) => {
          if (dict && typeof dict === 'object') {
            this.#catalogs[locale] = dict;
          }
        })
        .catch(() => {
          // Allow later fallback without crashing UI boot.
        })
        .finally(() => {
          this.#inFlight.delete(locale);
        });
      this.#inFlight.set(locale, p);
    }
    await this.#inFlight.get(locale);
  }

  #substituteVars(entry, vars) {
    let text = String(entry?.message ?? '');
    if (!vars) return text;
    if (text.includes('$')) {
      text = text.replace(/\$([A-Za-z0-9_]+)\$/g, (full, rawName) => {
        const lower = rawName.toLowerCase();
        if (Object.hasOwn(vars, lower)) return String(vars[lower]);
        if (Object.hasOwn(vars, rawName)) return String(vars[rawName]);
        return full;
      });
    }
    if (text.includes('{')) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  }

  getLang() {
    return this.#currentLang;
  }

  /**
   * Translate message key with optional named substitution variables.
   * @param {string} key
   * @param {Record<string, string | number>} [vars]
   * @returns {string}
   */
  t(key, vars) {
    const activeTable = this.#catalogs[this.#currentLang];
    const fallbackTable = this.#catalogs[FALLBACK_LOCALE];
    const entry = activeTable?.[key] ?? fallbackTable?.[key];
    if (entry && typeof entry.message === 'string') {
      return this.#substituteVars(entry, vars);
    }
    if (
      this.#pref === 'auto' &&
      !vars &&
      typeof browser !== 'undefined' &&
      typeof browser.i18n?.getMessage === 'function'
    ) {
      const nativeMsg = browser.i18n.getMessage(key);
      if (nativeMsg) return nativeMsg;
    }
    return key;
  }

  /**
   * Apply `data-i18n` and `data-i18n-placeholder` across the active DOM document.
   */
  applyDomI18n() {
    if (typeof document === 'undefined') return;
    document.documentElement.lang = this.#currentLang === 'zh_TW' ? 'zh-Hant' : 'en';
    for (const el of document.querySelectorAll('[data-i18n]')) {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = this.t(key);
    }
    for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
      const key = el.getAttribute('data-i18n-placeholder');
      if (key) el.setAttribute('placeholder', this.t(key));
    }
  }

  /**
   * Switch active language preference, preload `_locales` catalog JSON, and update DOM.
   * @param {'auto' | 'zh_TW' | 'en' | string} pref
   */
  async setPreference(pref) {
    const normalized = LANG_OPTIONS.some((o) => o.id === pref) ? pref : 'auto';
    const targetLang = resolveEffectiveLang(normalized);
    const epoch = ++this.#switchEpoch;

    await Promise.all([
      this.#ensureLoaded(FALLBACK_LOCALE),
      this.#ensureLoaded(targetLang),
    ]);
    if (epoch !== this.#switchEpoch) return;

    this.#pref = /** @type {'auto' | 'zh_TW' | 'en'} */ (normalized);
    this.#currentLang = targetLang;
    this.applyDomI18n();
  }

  /**
   * Initialize i18n from `browser.storage.local`, preload `_locales` catalog, bind optional `<select>`, and listen for sync updates.
   * @param {HTMLSelectElement | null} selectEl
   * @param {(() => void) | null} [onChange]
   */
  async init(selectEl, onChange = null) {
    this.#boundSelect = selectEl || null;
    this.#onChange = typeof onChange === 'function' ? onChange : null;

    let pref = 'auto';
    try {
      if (typeof browser !== 'undefined' && browser.storage?.local) {
        const stored = await browser.storage.local.get(STORAGE_KEY_LANG);
        if (LANG_OPTIONS.some((o) => o.id === stored[STORAGE_KEY_LANG])) {
          pref = stored[STORAGE_KEY_LANG];
        }
      }
    } catch {
      // Non-fatal fallback.
    }

    await this.setPreference(pref);

    if (selectEl) {
      while (selectEl.firstChild) selectEl.removeChild(selectEl.firstChild);
      for (const optDef of LANG_OPTIONS) {
        const opt = document.createElement('option');
        opt.value = optDef.id;
        opt.textContent = optDef.label;
        opt.selected = optDef.id === this.#pref;
        selectEl.appendChild(opt);
      }
      selectEl.addEventListener('change', async () => {
        const nextPref = selectEl.value;
        await this.setPreference(nextPref);
        this.#onChange?.();
        try {
          if (typeof browser !== 'undefined' && browser.storage?.local) {
            await browser.storage.local.set({ [STORAGE_KEY_LANG]: nextPref });
          }
        } catch {
          // Non-fatal.
        }
      });
    }

    if (!this.#storageBound && typeof browser !== 'undefined' && browser.storage?.onChanged) {
      this.#storageBound = true;
      browser.storage.onChanged.addListener(async (changes, areaName) => {
        if (areaName !== 'local' || !changes[STORAGE_KEY_LANG]) return;
        const nextPref = changes[STORAGE_KEY_LANG].newValue || 'auto';
        await this.setPreference(nextPref);
        if (this.#boundSelect) this.#boundSelect.value = this.#pref;
        this.#onChange?.();
      });
    }
  }
}

const defaultI18nService = new I18nService();

export function getLang() {
  return defaultI18nService.getLang();
}

export function t(key, vars) {
  return defaultI18nService.t(key, vars);
}

export function applyDomI18n() {
  defaultI18nService.applyDomI18n();
}

export async function initI18n(selectEl, onChange = null) {
  return defaultI18nService.init(selectEl, onChange);
}
