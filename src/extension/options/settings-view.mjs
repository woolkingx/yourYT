/**
 * @fileoverview Tab 2: Base & Environment Settings view
 * (Scopes, 5-Feature 100% Weights, Half-life/MMR/Channel Throttle, History TTL, Scroll Floor, Feedback).
 * Protects actively focused inputs during external sync (`[F-13]`) and cleans timers on profile switch.
 */

import { t } from '../i18n.mjs';

const SYSTEM_FIELD_IDS = [
  'rank-enabled',
  'scope-home', 'rscope-home',
  'scope-watch', 'rscope-watch',
  'scope-search', 'rscope-search',
  'scope-subs', 'rscope-subs',
  'w-views', 'w-velocity', 'w-engagement', 'w-recency', 'w-duration',
  'p-half-life', 'p-mmr', 'p-max-ch', 'p-dur-min', 'p-dur-max',
  'history-enabled', 'history-ttl',
  'scroll-floor-enabled', 'scroll-floor-min', 'scroll-floor-max',
  'fb-enabled', 'fb-block', 'fb-rules',
];

/**
 * Create Tab 2 Settings & Scoring controller.
 * @param {{
 *   getActiveProfile: () => Record<string, unknown> | null,
 *   saveProfile: (nextProfile: Record<string, unknown>) => Promise<void>,
 *   showNotice: (msg: string, isError?: boolean) => void,
 *   setStatus: (msg: string) => void
 * }} ctx
 */
export function createSettingsView({ getActiveProfile, saveProfile, showNotice, setStatus }) {
  const $ = (id) => document.getElementById(id);

  let sysSaveTimer = null;

  function cancelPendingSave() {
    if (sysSaveTimer !== null) {
      clearTimeout(sysSaveTimer);
      sysSaveTimer = null;
    }
  }

  function setIfNotFocused(id, value, isBool = false) {
    const el = $(id);
    if (!el || document.activeElement === el) return;
    if (isBool) el.checked = Boolean(value);
    else el.value = String(value);
  }

  function updateWeightTotalBadge() {
    const sum = ['w-views', 'w-velocity', 'w-engagement', 'w-recency', 'w-duration']
      .map((id) => Number($(id)?.value || 0))
      .reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
    const badge = $('weights-total-badge');
    if (badge) {
      badge.textContent = `${Math.round(sum)}%`;
      badge.classList.toggle('warn-badge', Math.abs(sum - 100) > 0.5);
    }
  }

  function render() {
    const p = getActiveProfile();
    if (!p) return;

    const s = p.scopes || {};
    const rk = p.ranking || {};
    const rs = rk.scopes || {};
    const rw = rk.weights || {};
    const rp = rk.params || {};
    const hc = p.history_cache || {};
    const ns = p.native_scroll || {};
    const fb = p.feedback || {};

    setIfNotFocused('rank-enabled', rk.enabled ?? true, true);
    setIfNotFocused('scope-home', s.home ?? true, true);
    setIfNotFocused('scope-watch', s.watch_next ?? true, true);
    setIfNotFocused('scope-search', s.search ?? false, true);
    setIfNotFocused('scope-subs', s.subscriptions ?? false, true);

    setIfNotFocused('rscope-home', rs.home ?? true, true);
    setIfNotFocused('rscope-watch', rs.watch_next ?? true, true);
    setIfNotFocused('rscope-search', rs.search ?? false, true);
    setIfNotFocused('rscope-subs', rs.subscriptions ?? false, true);

    setIfNotFocused('w-views', rw.views ?? 20);
    setIfNotFocused('w-velocity', rw.velocity ?? 35);
    setIfNotFocused('w-engagement', rw.engagement ?? 15);
    setIfNotFocused('w-recency', rw.recency ?? 20);
    setIfNotFocused('w-duration', rw.duration ?? 10);

    setIfNotFocused('p-half-life', rp.half_life_hours ?? 72);
    setIfNotFocused('p-mmr', rp.mmr_lambda ?? 70);
    setIfNotFocused('p-max-ch', rp.max_consecutive_channel ?? 2);
    setIfNotFocused('p-dur-min', rp.duration_min_sec ?? 480);
    setIfNotFocused('p-dur-max', rp.duration_max_sec ?? 2700);

    setIfNotFocused('history-enabled', hc.enabled ?? true, true);
    setIfNotFocused('history-ttl', hc.ttl_hours ?? 168);

    setIfNotFocused('scroll-floor-enabled', ns.enabled ?? true, true);
    setIfNotFocused('scroll-floor-min', ns.min_visible_cards ?? 12);
    setIfNotFocused('scroll-floor-max', ns.max_auto_loads ?? 5);

    setIfNotFocused('fb-enabled', fb.enabled ?? false, true);
    setIfNotFocused('fb-block', fb.on_block_channel ?? true, true);
    setIfNotFocused('fb-rules', fb.on_filter_rules ?? false, true);

    updateWeightTotalBadge();
  }

  function readIntoProfile() {
    const p = getActiveProfile();
    if (!p) return null;

    const clampInt = (id, min, max, fb) => {
      const v = Number($(id)?.value);
      return Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fb;
    };

    const durMin = clampInt('p-dur-min', 0, 14400, 480);
    const durMax = Math.max(durMin + 60, clampInt('p-dur-max', 60, 28800, 2700));

    return {
      ...p,
      scopes: {
        home: Boolean($('scope-home')?.checked),
        watch_next: Boolean($('scope-watch')?.checked),
        search: Boolean($('scope-search')?.checked),
        subscriptions: Boolean($('scope-subs')?.checked),
      },
      history_cache: {
        enabled: Boolean($('history-enabled')?.checked),
        ttl_hours: clampInt('history-ttl', 1, 720, 168),
      },
      native_scroll: {
        enabled: Boolean($('scroll-floor-enabled')?.checked),
        min_visible_cards: clampInt('scroll-floor-min', 1, 60, 12),
        max_auto_loads: clampInt('scroll-floor-max', 0, 20, 5),
      },
      ranking: {
        enabled: Boolean($('rank-enabled')?.checked),
        scopes: {
          home: Boolean($('rscope-home')?.checked),
          watch_next: Boolean($('rscope-watch')?.checked),
          search: Boolean($('rscope-search')?.checked),
          subscriptions: Boolean($('rscope-subs')?.checked),
        },
        weights: {
          views: clampInt('w-views', 0, 100, 20),
          velocity: clampInt('w-velocity', 0, 100, 35),
          engagement: clampInt('w-engagement', 0, 100, 15),
          recency: clampInt('w-recency', 0, 100, 20),
          duration: clampInt('w-duration', 0, 100, 10),
        },
        params: {
          half_life_hours: clampInt('p-half-life', 1, 720, 72),
          mmr_lambda: clampInt('p-mmr', 0, 100, 70),
          max_consecutive_channel: clampInt('p-max-ch', 1, 10, 2),
          duration_min_sec: durMin,
          duration_max_sec: durMax,
        },
      },
      feedback: {
        ...(p.feedback || {}),
        enabled: Boolean($('fb-enabled')?.checked),
        on_block_channel: Boolean($('fb-block')?.checked),
        on_filter_rules: Boolean($('fb-rules')?.checked),
      },
    };
  }

  async function commitNow() {
    cancelPendingSave();
    const next = readIntoProfile();
    if (!next) return;
    try {
      await saveProfile(next);
      setStatus(t('saved_instant_hint'));
    } catch (err) {
      showNotice(err.message, true);
    }
  }

  function scheduleSave(delayMs = 260) {
    cancelPendingSave();
    updateWeightTotalBadge();
    sysSaveTimer = setTimeout(() => {
      sysSaveTimer = null;
      void commitNow();
    }, delayMs);
  }

  function bindEvents() {
    for (const id of SYSTEM_FIELD_IDS) {
      const el = $(id);
      if (!el) continue;
      if (el.type === 'checkbox') {
        el.addEventListener('change', () => void commitNow());
      } else {
        el.addEventListener('input', () => scheduleSave(300));
        el.addEventListener('change', () => void commitNow());
      }
    }

    $('normalize-weights-btn')?.addEventListener('click', () => {
      const ids = ['w-views', 'w-velocity', 'w-engagement', 'w-recency', 'w-duration'];
      const vals = ids.map((id) => Math.max(0, Number($(id)?.value || 0)));
      const total = vals.reduce((a, b) => a + b, 0);
      if (total <= 0) {
        const defaults = [20, 35, 15, 20, 10];
        ids.forEach((id, i) => {
          const el = $(id);
          if (el) el.value = String(defaults[i]);
        });
      } else {
        let running = 0;
        const scaled = vals.map((v, idx) => {
          if (idx === vals.length - 1) return Math.max(0, 100 - running);
          const s = Math.round((v / total) * 100);
          running += s;
          return s;
        });
        ids.forEach((id, i) => {
          const el = $(id);
          if (el) el.value = String(scaled[i]);
        });
      }
      updateWeightTotalBadge();
      void commitNow();
    });
  }

  return {
    bindEvents,
    render,
    cancelPendingSave,
  };
}
