/**
 * @fileoverview Compact toolbar popup controller (`panel.html`).
 * Strictly communicates via `rpc2` (`shared/ui-rpc.mjs`), zero direct `src/yt/` imports,
 * and closes popup cleanly (`window.close()`) when launching Full Options (`[INV-04]`).
 */

import { initI18n, t } from './i18n.mjs';
import {
  hasYoutubeHostPermission,
  requestYoutubeHostPermission,
  rpc,
  saveProfileRpc,
  withTimeout,
} from './shared/ui-rpc.mjs';
import { initTheme, refreshThemeLabels } from './theme-manager.mjs';

const $ = (id) => document.getElementById(id);

let activeProfile = null;
let allProfiles = [];
let cachedSummary = null;
let saveQueue = Promise.resolve();

function enqueueSave(taskFn) {
  saveQueue = saveQueue.then(taskFn, taskFn);
  return saveQueue;
}

function showView(mode, errorMessage = '') {
  $('state-loading').hidden = mode !== 'loading';
  $('state-error').hidden = mode !== 'error';
  $('state-data').hidden = mode !== 'data';
  if (mode === 'error') {
    $('error-text').textContent = errorMessage || t('unknown_error');
  }
}

function setToggleChecked(id, val) {
  const el = $(id);
  if (el) el.checked = Boolean(val);
}

function findRuleEnabled(profile, id, fallback = false) {
  const hit = (profile?.rule_table || []).find((r) => r && r.id === id);
  return hit ? Boolean(hit.enabled) : Boolean(fallback);
}

function renderProfileOptions(profiles, activeId) {
  const sel = $('profile-select');
  while (sel.firstChild) sel.removeChild(sel.firstChild);
  for (const p of profiles) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name || p.id;
    if (p.id === activeId) opt.selected = true;
    sel.appendChild(opt);
  }
}

function syncSwitches(profile) {
  if (!profile) return;
  const s = profile.scopes || {};
  setToggleChecked('scope-home', s.home);
  setToggleChecked('scope-watch', s.watch_next);
  setToggleChecked('scope-search', s.search);
  setToggleChecked('scope-subs', s.subscriptions);

  const count = [s.home, s.watch_next, s.search, s.subscriptions].filter(Boolean).length;
  $('scope-count').textContent = `${count}/4`;

  const shortsOn = findRuleEnabled(profile, 'default_hide_shorts', true);
  const adsOn = findRuleEnabled(profile, 'default_hide_ads', true);
  const mixOn = findRuleEnabled(profile, 'default_hide_mix', true);
  const liveOn = findRuleEnabled(profile, 'default_hide_live', false);
  const membersOn = findRuleEnabled(profile, 'default_hide_members', true);
  const rankOn = Boolean(profile.ranking?.enabled ?? true);

  setToggleChecked('rule-shorts', shortsOn);
  setToggleChecked('rule-ads', adsOn);
  setToggleChecked('rule-mix', mixOn);
  setToggleChecked('rule-live', liveOn);
  setToggleChecked('rule-members', membersOn);
  setToggleChecked('ranking-enabled', rankOn);

  const filterCountEl = $('filter-count');
  if (filterCountEl) {
    const activeQuick = [shortsOn, adsOn, mixOn, liveOn, membersOn, rankOn].filter(Boolean).length;
    filterCountEl.textContent = `${activeQuick}/6`;
  }
}

function renderStats(summary) {
  const enabled = Boolean(summary?.enabled);
  const badge = $('status-badge');
  badge.classList.toggle('active', enabled);
  $('status-text').textContent = summary?.scope ? summary.scope : enabled ? t('enabled') : t('paused');
  $('enabled-toggle').checked = enabled;
  $('master-label').textContent = enabled ? t('enabled') : t('paused');
  $('master-label').closest('.master-wrap')?.classList.toggle('paused', !enabled);

  const st = summary?.stats;
  if (!st || st.received === 0) {
    $('retention-text').textContent = t('idle');
    $('stat-total').textContent = '0';
    $('stat-kept').textContent = '0';
    $('stat-dedup').textContent = '0';
    $('stat-cooldown').textContent = '0';
    $('stat-excluded').textContent = '0';
    $('stat-refill').textContent = '0';
    $('bar-kept').style.width = '0%';
    $('bar-dedup').style.width = '0%';
    $('bar-cooldown').style.width = '0%';
    $('bar-excluded').style.width = '0%';
    $('stats-hint').textContent = t('stats_empty_hint');
    return;
  }

  const total = st.received || 0;
  const kept = st.kept || 0;
  const byRule = st.by_rule || {};
  const dedup = byRule.intra_page_dedup || 0;
  const cooldown = (byRule.default_history_max_drop || 0) + (byRule.default_exclude_picked || 0);
  const otherRules = Math.max(0, (st.filtered || 0) - dedup - cooldown);
  const ranked = st.ranked || 0;
  const pct = total > 0 ? `${Math.round((kept / total) * 100)}%` : '0%';

  $('retention-text').textContent = t('retention', { pct });
  $('stat-total').textContent = String(total);
  $('stat-kept').textContent = String(kept);
  $('stat-dedup').textContent = String(dedup);
  $('stat-cooldown').textContent = String(cooldown);
  $('stat-excluded').textContent = String(otherRules);
  $('stat-refill').textContent = String(ranked);

  const w = (v) => `${total > 0 ? ((v / total) * 100).toFixed(1) : 0}%`;
  $('bar-kept').style.width = w(kept);
  $('bar-dedup').style.width = w(dedup);
  $('bar-cooldown').style.width = w(cooldown);
  $('bar-excluded').style.width = w(otherRules);
  $('stats-hint').textContent = t('stats_applied_hint', {
    name: activeProfile?.name || summary.active_profile_id || 'default',
    scope: summary.scope || 'feed',
  });
}

async function resolveCurrentTabId() {
  try {
    const tabs = await withTimeout(
      browser.tabs.query({ active: true, currentWindow: true }),
      1200,
      'tabs.query',
    );
    const id = tabs[0]?.id;
    return typeof id === 'number' && id >= 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

async function loadState() {
  showView('loading');
  try {
    const tabId = await resolveCurrentTabId();
    const hasPerm = await withTimeout(hasYoutubeHostPermission(), 1500, 'permissions.contains');
    $('perm-banner').hidden = Boolean(hasPerm);

    const [profileState, summary] = await Promise.all([
      rpc('yt.profile.list', {}),
      rpc('yt.ui.getPageSummary', tabId !== undefined ? { tab_id: tabId } : {}),
    ]);

    allProfiles = profileState.profiles || [];
    activeProfile =
      allProfiles.find((p) => p.id === profileState.active_profile_id) ||
      summary.active_profile ||
      allProfiles[0];
    cachedSummary = summary;

    renderProfileOptions(allProfiles, activeProfile?.id || profileState.active_profile_id);
    syncSwitches(activeProfile);
    renderStats(cachedSummary);
    showView('data');
  } catch (err) {
    showView('error', t('load_failed', { msg: err instanceof Error ? err.message : String(err) }));
  }
}

function readUiIntoProfile() {
  if (!activeProfile) return null;
  const toggleMap = {
    default_hide_shorts: $('rule-shorts').checked,
    default_hide_ads: $('rule-ads').checked,
    default_hide_mix: $('rule-mix').checked,
    default_hide_live: $('rule-live').checked,
    default_hide_members: $('rule-members').checked,
  };

  const existingTable = Array.isArray(activeProfile.rule_table) ? activeProfile.rule_table : [];
  const nextRuleTable = existingTable.map((r) => {
    if (r && Object.hasOwn(toggleMap, r.id)) {
      return { ...r, enabled: toggleMap[r.id] };
    }
    return r;
  });

  return {
    ...activeProfile,
    scopes: {
      home: $('scope-home').checked,
      watch_next: $('scope-watch').checked,
      search: $('scope-search').checked,
      subscriptions: $('scope-subs').checked,
    },
    ranking: {
      ...(activeProfile.ranking || {}),
      enabled: $('ranking-enabled').checked,
    },
    rule_table: nextRuleTable,
  };
}

function bindEvents() {
  $('retry-btn').addEventListener('click', () => void loadState());

  $('grant-perm-btn').addEventListener('click', async () => {
    try {
      const granted = await requestYoutubeHostPermission();
      $('perm-banner').hidden = granted;
      $('stats-hint').textContent = granted ? t('perm_granted_hint') : t('perm_denied_hint');
    } catch (err) {
      $('stats-hint').textContent = t('perm_failed_hint', { msg: err.message });
    }
  });

  // `[INV-04]`: Popup "More Settings" MUST open Options and close Popup immediately
  $('open-options-btn').addEventListener('click', async () => {
    try {
      await browser.runtime.openOptionsPage();
    } catch {
      window.open(browser.runtime.getURL('src/extension/options.html'), '_blank');
    }
    window.close();
  });

  $('enabled-toggle').addEventListener('change', (e) => {
    const val = /** @type {HTMLInputElement} */ (e.target).checked;
    void enqueueSave(async () => {
      try {
        await rpc('yt.ui.setEnabled', { enabled: val });
        if (cachedSummary) {
          cachedSummary.enabled = val;
          renderStats(cachedSummary);
        }
      } catch (err) {
        $('stats-hint').textContent = t('switch_failed', { msg: err.message });
        void loadState();
      }
    });
  });

  $('profile-select').addEventListener('change', (e) => {
    const profileId = /** @type {HTMLSelectElement} */ (e.target).value;
    void enqueueSave(async () => {
      try {
        const res = await rpc('yt.profile.switchActive', { profile_id: profileId });
        activeProfile = res.active_profile;
        syncSwitches(activeProfile);
        if (cachedSummary) {
          cachedSummary.active_profile_id = res.active_profile_id;
          cachedSummary.active_profile = activeProfile;
          renderStats(cachedSummary);
        }
      } catch (err) {
        $('stats-hint').textContent = t('profile_switch_failed', { msg: err.message });
        void loadState();
      }
    });
  });

  for (const input of document.querySelectorAll('[data-scope], [data-filter], [data-ranking]')) {
    input.addEventListener('change', () => {
      const next = readUiIntoProfile();
      if (!next) return;
      activeProfile = next;
      syncSwitches(activeProfile);
      void enqueueSave(async () => {
        try {
          const saved = await saveProfileRpc(next);
          activeProfile = saved.profile;
          syncSwitches(activeProfile);
          $('stats-hint').textContent = t('saved_instant_hint');
        } catch (err) {
          $('stats-hint').textContent = t('save_failed', { msg: err.message });
          void loadState();
        }
      });
    });
  }
}

async function init() {
  bindEvents();
  // Init theme first to minimize dark/light FOUC before async RPC fetches
  await initTheme($('theme-select'));
  await initI18n(null, () => {
    refreshThemeLabels($('theme-select'));
    if (cachedSummary) renderStats(cachedSummary);
  });
  refreshThemeLabels($('theme-select'));
  await loadState();
}

void init();
