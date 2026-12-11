import { initI18n, t } from './i18n.mjs';
import { initTheme, refreshThemeLabels } from './theme-manager.mjs';

let seq = 1;
/** @type {Record<string, any> | null} */
let activeProfile = null;
/** @type {Record<string, any> | null} */
let lastSummary = null;
let refreshSeq = 0;
let suppressStorageSyncUntil = 0;

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
    }),
  ]);
}

async function rpc(method, params) {
  const res = await withTimeout(
    browser.runtime.sendMessage({
      jsonrpc: '2.0',
      id: `ui_${seq++}`,
      method,
      params,
    }),
    5000,
    method,
  );
  if (res?.error) throw new Error(res.error.message || 'RPC error');
  return res?.result;
}

function $(id) {
  return document.getElementById(id);
}

function setViewState(viewState, errorMsg) {
  $('state-loading').hidden = viewState !== 'loading';
  $('state-error').hidden = viewState !== 'error';
  $('state-data').hidden = viewState !== 'data';
  if (viewState === 'error' && errorMsg) {
    $('error-text').textContent = t('load_failed', { msg: errorMsg });
  }
}

function findRuleEnabled(profile, ruleId, fallbackBool) {
  const row = Array.isArray(profile?.rule_table)
    ? profile.rule_table.find((r) => r && r.id === ruleId)
    : null;
  return row ? Boolean(row.enabled) : Boolean(fallbackBool);
}

function updateToggleCounters() {
  const scopeInputs = [...document.querySelectorAll('input[data-scope]')];
  const scopeChecked = scopeInputs.filter((el) => el.checked).length;
  $('scope-count').textContent = `${scopeChecked}/${scopeInputs.length}`;

  const filterInputs = [...document.querySelectorAll('input[data-filter], input[data-ranking]')];
  const filterChecked = filterInputs.filter((el) => el.checked).length;
  $('filter-count').textContent = `${filterChecked}/${filterInputs.length}`;
}

function populateQuickForm(profile) {
  if (!profile) return;
  $('scope-home').checked = Boolean(profile.scopes?.home);
  $('scope-watch').checked = Boolean(profile.scopes?.watch_next);
  $('scope-search').checked = Boolean(profile.scopes?.search);
  $('scope-subs').checked = Boolean(profile.scopes?.subscriptions);

  $('rule-shorts').checked = findRuleEnabled(profile, 'default_hide_shorts', profile.rules?.hide_shorts);
  $('rule-ads').checked = findRuleEnabled(profile, 'default_hide_ads', profile.rules?.hide_ads);
  $('rule-mix').checked = findRuleEnabled(profile, 'default_hide_mix', profile.rules?.hide_mix);
  $('rule-live').checked = findRuleEnabled(profile, 'default_hide_live', profile.rules?.hide_live);
  $('rule-members').checked = findRuleEnabled(profile, 'default_hide_members', profile.rules?.hide_members_only);
  $('ranking-enabled').checked = Boolean(profile.ranking?.enabled);
  updateToggleCounters();
}

function updateMasterUi(enabled) {
  $('enabled-toggle').checked = enabled;
  $('master-label').textContent = enabled ? t('enabled') : t('paused');
  $('enabled-toggle').closest('.master-wrap')?.classList.toggle('paused', !enabled);
}

function renderSummary(summary) {
  lastSummary = summary;
  activeProfile = summary.active_profile;

  const scopeName = summary.scope || 'idle';
  $('status-text').textContent = scopeName;
  $('status-badge').classList.toggle('active', Boolean(summary.enabled && summary.scope));
  updateMasterUi(Boolean(summary.enabled));

  const st = summary.stats || {};
  const total = st.total ?? 0;
  const kept = st.kept ?? 0;
  const dedup = st.excluded_duplicate ?? 0;
  const cooldown = st.excluded_history ?? 0;
  const excluded = st.excluded_rules ?? 0;

  $('stat-total').textContent = String(total);
  $('stat-kept').textContent = String(kept);
  $('stat-dedup').textContent = String(dedup);
  $('stat-cooldown').textContent = String(cooldown);
  $('stat-excluded').textContent = String(excluded);
  $('stat-refill').textContent = String(summary.batches_processed ?? 0);

  if (total > 0) {
    const pct = (n) => `${Math.round((n / total) * 100)}%`;
    $('retention-text').textContent = t('retention', { pct: pct(kept) });
    $('bar-kept').style.width = pct(kept);
    $('bar-dedup').style.width = pct(dedup);
    $('bar-cooldown').style.width = pct(cooldown);
    $('bar-excluded').style.width = pct(excluded);
    $('stats-hint').textContent = t('stats_applied_hint', {
      name: activeProfile?.name || 'Default',
      scope: scopeName,
    });
  } else {
    $('retention-text').textContent = t('idle');
    $('bar-kept').style.width = '0%';
    $('bar-dedup').style.width = '0%';
    $('bar-cooldown').style.width = '0%';
    $('bar-excluded').style.width = '0%';
    $('stats-hint').textContent = t('stats_empty_hint');
  }

  populateQuickForm(activeProfile);
}

async function checkHostPermission() {
  try {
    if (!browser.permissions?.contains) return true;
    const granted = await withTimeout(
      browser.permissions.contains({ origins: ['https://www.youtube.com/*'] }),
      1500,
      'permissions.contains',
    );
    $('perm-banner').hidden = granted;
    return granted;
  } catch {
    return true;
  }
}

async function refresh(opts = {}) {
  const mySeq = ++refreshSeq;
  if (!opts.silent) {
    setViewState('loading');
  }
  try {
    await checkHostPermission();
    const [summary, listRes] = await Promise.all([
      rpc('yt.ui.getPageSummary', {}),
      rpc('yt.profile.list', {}),
    ]);
    if (mySeq !== refreshSeq) return;

    const select = $('profile-select');
    while (select.firstChild) select.removeChild(select.firstChild);
    for (const p of listRes.profiles || []) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      opt.selected = p.id === listRes.active_profile_id;
      select.appendChild(opt);
    }

    renderSummary(summary);
    setViewState('data');
  } catch (err) {
    if (mySeq !== refreshSeq) return;
    setViewState('error', err?.message || t('unknown_error'));
  }
}

async function saveQuickProfileChanges(revertEl) {
  if (!activeProfile) return;
  updateToggleCounters();
  const toggleMap = {
    default_hide_shorts: $('rule-shorts').checked,
    default_hide_ads: $('rule-ads').checked,
    default_hide_mix: $('rule-mix').checked,
    default_hide_live: $('rule-live').checked,
    default_hide_members: $('rule-members').checked,
  };
  const nextRuleTable = (Array.isArray(activeProfile.rule_table) ? activeProfile.rule_table : []).map((r) =>
    r && Object.hasOwn(toggleMap, r.id) ? { ...r, enabled: toggleMap[r.id] } : r,
  );
  const updated = {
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
    rules: {
      ...(activeProfile.rules || {}),
      hide_shorts: toggleMap.default_hide_shorts,
      hide_ads: toggleMap.default_hide_ads,
      hide_mix: toggleMap.default_hide_mix,
      hide_live: toggleMap.default_hide_live,
      hide_members_only: toggleMap.default_hide_members,
    },
  };
  try {
    suppressStorageSyncUntil = Date.now() + 800;
    const saved = await rpc('yt.profile.upsert', { profile: updated });
    activeProfile = saved?.profile || updated;
    if (lastSummary) lastSummary.active_profile = activeProfile;
    $('stats-hint').textContent = t('saved_instant_hint');
  } catch (err) {
    if (revertEl) revertEl.checked = !revertEl.checked;
    updateToggleCounters();
    $('stats-hint').textContent = t('save_failed', { msg: err.message });
  }
}

for (const el of document.querySelectorAll('input[data-scope], input[data-filter], input[data-ranking]')) {
  el.addEventListener('change', (e) => {
    void saveQuickProfileChanges(/** @type {HTMLInputElement} */ (e.target));
  });
}

$('retry-btn').addEventListener('click', () => refresh());
$('grant-perm-btn').addEventListener('click', async () => {
  try {
    const granted = await browser.permissions.request({ origins: ['https://www.youtube.com/*'] });
    $('perm-banner').hidden = granted;
    $('stats-hint').textContent = granted ? t('perm_granted_hint') : t('perm_denied_hint');
  } catch (err) {
    $('stats-hint').textContent = t('perm_failed_hint', { msg: err.message });
  }
});

$('open-options-btn').addEventListener('click', async () => {
  try {
    await browser.runtime.openOptionsPage();
  } catch {
    window.open(browser.runtime.getURL('src/extension/options.html'), '_blank');
  }
});

$('enabled-toggle').addEventListener('change', async (e) => {
  const enabled = Boolean(e.target.checked);
  try {
    suppressStorageSyncUntil = Date.now() + 800;
    await rpc('yt.ui.setEnabled', { enabled });
    updateMasterUi(enabled);
    $('status-badge').classList.toggle('active', Boolean(enabled && lastSummary?.scope));
    $('stats-hint').textContent = enabled ? t('msg_resumed') : t('msg_paused');
  } catch (err) {
    updateMasterUi(!enabled);
    $('stats-hint').textContent = t('switch_failed', { msg: err.message });
  }
});

$('profile-select').addEventListener('change', async (e) => {
  try {
    suppressStorageSyncUntil = Date.now() + 800;
    await rpc('yt.profile.switchActive', { profile_id: e.target.value });
    await refresh({ silent: true });
  } catch (err) {
    $('stats-hint').textContent = t('profile_switch_failed', { msg: err.message });
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && window.parent !== window) {
    window.parent.postMessage({ channel: 'yourYT_bridge', direction: 'ui_close_panel' }, '*');
  }
});

if (browser?.storage?.onChanged) {
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && (changes.youryt_profiles_bundle || changes.youryt_enabled)) {
      if (Date.now() < suppressStorageSyncUntil) return;
      void refresh({ silent: true });
    } else if (areaName === 'session' && changes.youryt_tab_summaries) {
      void refresh({ silent: true });
    }
  });
}

void (async () => {
  await initI18n(null, () => {
    refreshThemeLabels(/** @type {HTMLSelectElement | null} */ ($('theme-select')));
    if (lastSummary) renderSummary(lastSummary);
  });
  await initTheme(/** @type {HTMLSelectElement | null} */ ($('theme-select')));
  await refresh();
})();
