/**
 * @fileoverview Modular Settings & History Coordinator (`options.mjs`).
 * Orchestrates profile loading/switching, tab switching, external storage sync,
 * and delegates rendering/logic cleanly to `options/{rules,settings,debug,history}-view.mjs`.
 * Strictly zero `src/yt/` direct imports — every domain operation goes via `rpc2`.
 */

import { initI18n, t } from './i18n.mjs';
import { createDebugView } from './options/debug-view.mjs';
import { createHistoryView } from './options/history-view.mjs';
import { createRulesView } from './options/rules-view.mjs';
import { createSettingsView } from './options/settings-view.mjs';
import { clearChildren, createEl } from './shared/ui-metadata.mjs';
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
let activeProfileId = 'default';
let activeTab = 'rules';
let syncEpoch = 0;
let saveChain = Promise.resolve();

function showState(mode, errMsg = '') {
  $('state-loading').hidden = mode !== 'loading';
  $('state-error').hidden = mode !== 'error';
  $('state-data').hidden = mode !== 'data';
  if (mode === 'error') {
    $('error-text').textContent = errMsg || t('unknown_error');
  }
}

let noticeTimer = null;
function showNotice(msg, isError = false) {
  const toast = $('toast-notice');
  const txt = $('toast-text');
  if (!toast || !txt) return;
  txt.textContent = msg;
  toast.classList.toggle('danger', Boolean(isError));
  toast.hidden = false;
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    toast.hidden = true;
    noticeTimer = null;
  }, 4200);
}

function setStatus(msg) {
  const el = $('status-msg');
  if (el) el.textContent = msg || '';
}

function renderProfileSelect() {
  const sel = $('profile-select');
  clearChildren(sel);
  for (const p of allProfiles) {
    const opt = createEl('option', { value: p.id, textContent: p.name || p.id });
    if (p.id === activeProfileId) opt.selected = true;
    sel.appendChild(opt);
  }
}

function renderAllViews() {
  renderProfileSelect();
  rulesView.render();
  settingsView.render();
  if (activeTab === 'debug') void debugView.refresh();
  if (activeTab === 'history') void historyView.refresh();
}

async function saveProfileSerialized(nextProfile) {
  const targetEpoch = syncEpoch;
  activeProfile = nextProfile;
  const idx = allProfiles.findIndex((p) => p.id === nextProfile.id);
  if (idx >= 0) allProfiles[idx] = nextProfile;

  const task = saveChain.then(async () => {
    const res = await saveProfileRpc(nextProfile);
    if (targetEpoch === syncEpoch) {
      activeProfile = res.profile;
      const i2 = allProfiles.findIndex((p) => p.id === res.profile.id);
      if (i2 >= 0) allProfiles[i2] = res.profile;
      rulesView.render();
      settingsView.render();
    }
  });
  saveChain = task.catch(() => {});
  return task;
}

const rulesView = createRulesView({
  getActiveProfile: () => activeProfile,
  saveProfile: saveProfileSerialized,
  showNotice,
  setStatus,
});

const settingsView = createSettingsView({
  getActiveProfile: () => activeProfile,
  saveProfile: saveProfileSerialized,
  showNotice,
  setStatus,
});

const debugView = createDebugView({ showNotice });
const historyView = createHistoryView({ showNotice });

async function loadAll() {
  const loadEpoch = ++syncEpoch;
  showState('loading');
  try {
    const hasPerm = await withTimeout(hasYoutubeHostPermission(), 1500, 'permissions.contains');
    $('perm-banner').hidden = Boolean(hasPerm);

    const [profRes, sumRes] = await Promise.all([
      rpc('yt.profile.list', {}),
      rpc('yt.ui.getPageSummary', {}),
    ]);
    if (loadEpoch !== syncEpoch) return;

    allProfiles = profRes.profiles || [];
    activeProfileId = profRes.active_profile_id || allProfiles[0]?.id || 'default';
    activeProfile = allProfiles.find((p) => p.id === activeProfileId) || allProfiles[0] || null;

    const master = $('master-enabled');
    if (master) master.checked = Boolean(sumRes.enabled);
    $('enabled-label').textContent = sumRes.enabled ? t('enabled') : t('paused');
    if ($('scope-badge')) $('scope-badge').textContent = sumRes.scope || 'options';

    showState('data');
    renderAllViews();
    debugView.renderSummary(sumRes);
  } catch (err) {
    showState('error', t('load_failed', { msg: err instanceof Error ? err.message : String(err) }));
  }
}

function switchTab(nextTab) {
  activeTab = nextTab;
  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.classList.toggle('active', btn.dataset.tab === nextTab);
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.hidden = panel.id !== `tab-${nextTab}`;
  }
  if (nextTab === 'debug') void debugView.refresh();
  if (nextTab === 'history') void historyView.refresh();
}

function bindGlobalEvents() {
  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab) switchTab(btn.dataset.tab);
    });
  }

  $('toast-close-btn')?.addEventListener('click', () => {
    $('toast-notice').hidden = true;
  });

  $('retry-btn')?.addEventListener('click', () => void loadAll());

  $('grant-perm-btn')?.addEventListener('click', async () => {
    try {
      const granted = await requestYoutubeHostPermission();
      $('perm-banner').hidden = granted;
      showNotice(granted ? t('perm_granted_hint') : t('perm_denied_hint'), !granted);
    } catch (err) {
      showNotice(err.message, true);
    }
  });

  $('master-enabled')?.addEventListener('change', async (e) => {
    const val = /** @type {HTMLInputElement} */ (e.target).checked;
    try {
      await rpc('yt.ui.setEnabled', { enabled: val });
      $('enabled-label').textContent = val ? t('enabled') : t('paused');
    } catch (err) {
      showNotice(err.message, true);
    }
  });

  $('profile-select')?.addEventListener('change', async (e) => {
    const pid = /** @type {HTMLSelectElement} */ (e.target).value;
    settingsView.cancelPendingSave();
    rulesView.clearEditing();
    syncEpoch += 1;
    try {
      await saveChain;
      const res = await rpc('yt.profile.switchActive', { profile_id: pid });
      activeProfileId = res.active_profile_id;
      activeProfile = res.active_profile;
      const idx = allProfiles.findIndex((p) => p.id === activeProfileId);
      if (idx >= 0) allProfiles[idx] = activeProfile;
      renderAllViews();
      setStatus(t('saved_instant_hint'));
    } catch (err) {
      showNotice(err.message, true);
      void loadAll();
    }
  });

  $('new-profile-btn')?.addEventListener('click', async () => {
    const name = window.prompt(t('prompt_new_profile'), t('default_new_profile_name'));
    if (!name || !name.trim()) return;
    settingsView.cancelPendingSave();
    try {
      await saveChain;
      const defs = await rpc('yt.profile.getDefaults', { scope: 'profile' });
      const newId = `prof_${Date.now().toString(36)}`;
      const cloned = {
        ...defs.default_profile,
        id: newId,
        name: name.trim(),
      };
      await rpc('yt.profile.upsert', { profile: cloned });
      await rpc('yt.profile.switchActive', { profile_id: newId });
      await loadAll();
    } catch (err) {
      showNotice(err.message, true);
    }
  });

  $('export-btn')?.addEventListener('click', async () => {
    try {
      const data = await rpc('yt.profile.exportImport', { op: 'export' });
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = createEl('a', { href: url, download: 'yourYT-profiles.json' });
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      showNotice(err.message, true);
    }
  });

  $('import-btn')?.addEventListener('click', () => {
    $('import-file')?.click();
  });

  $('import-file')?.addEventListener('change', async (e) => {
    const file = /** @type {HTMLInputElement} */ (e.target).files?.[0];
    if (!file) return;
    settingsView.cancelPendingSave();
    try {
      await saveChain;
      const parsed = JSON.parse(await file.text());
      const rawProfiles = Array.isArray(parsed?.profiles)
        ? parsed.profiles
        : parsed?.id
          ? [parsed]
          : [];
      if (rawProfiles.length === 0) throw new Error(t('err_no_profiles_json'));

      // Align completely with `needsLegacyMigration()` in `legacy-migrator.mjs` (`[R-07]`)
      const hasLegacy = rawProfiles.some(
        (r) =>
          r &&
          ('rules' in r ||
            !Array.isArray(r.rule_table) ||
            r.history_cache?.max_impressions !== undefined ||
            r.history_cache?.exclude_picked !== undefined ||
            r.ranking?.weights?.tags !== undefined ||
            r.ranking?.params?.preferred_tags !== undefined ||
            r.ranking?.params?.bait_keywords !== undefined ||
            r.rule_table?.some(
              (x) =>
                !x ||
                x.action === 'pin' ||
                'soft' in x ||
                x.field === 'history.loaded' ||
                x.field === 'spam.title_bait',
            )),
      );

      if (hasLegacy) {
        await rpc('yt.profile.legacyImport', {
          raw_profiles: rawProfiles,
          active_profile_id: parsed.active_profile_id,
          activate: true,
        });
      } else {
        await rpc('yt.profile.exportImport', {
          op: 'import',
          data: {
            active_profile_id: parsed.active_profile_id || rawProfiles[0].id,
            profiles: rawProfiles,
          },
        });
      }
      showNotice(t('msg_imported'));
      await loadAll();
    } catch (err) {
      showNotice(err.message, true);
    } finally {
      /** @type {HTMLInputElement} */ (e.target).value = '';
    }
  });

  // Sync cleanly if another window (e.g. popup) alters storage (`[F-13]` epoch-safe)
  browser.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes.youryt_profiles_v2) return;
    const next = changes.youryt_profiles_v2.newValue;
    if (!next || !Array.isArray(next.profiles)) return;
    allProfiles = next.profiles;
    activeProfileId = next.active_profile_id || activeProfileId;
    activeProfile = allProfiles.find((p) => p.id === activeProfileId) || allProfiles[0] || null;
    renderAllViews();
  });
}

async function init() {
  bindGlobalEvents();
  rulesView.bindEvents();
  settingsView.bindEvents();
  debugView.bindEvents();
  historyView.bindEvents();

  // Initialize theme before i18n/RPC to eliminate FOUC
  await initTheme($('theme-select'));
  await initI18n($('lang-select'), () => {
    refreshThemeLabels($('theme-select'));
    rulesView.refreshLabels();
    if (activeTab === 'history') void historyView.refresh();
  });
  refreshThemeLabels($('theme-select'));
  await loadAll();
}

void init();
