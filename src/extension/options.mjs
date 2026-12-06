import { formatPatternRule, parsePatternRule, validatePatternRule } from '../domain/yt-filter.mjs';
import { initI18n, t } from './i18n.mjs';
import { initTheme, refreshThemeLabels } from './theme-manager.mjs';
import { generateRegexFromSamples, testRegexSamples } from './regex-helper.mjs';

let seq = 1;
/** @type {Record<string, any> | null} */
let activeProfile = null;
/** @type {Record<string, any> | null} */
let lastSummary = null;
let refreshSeq = 0;
let suppressStorageSyncUntil = 0;
let shouldFocusEditInput = false;
/** @type {string[]} */
let draftRules = [];
/** @type {string | null} */
let editingRule = null;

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
      id: `opt_${seq++}`,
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

let statusTimer = 0;

function setStatus(text, autoClearMs = 1200) {
  const el = $('status-msg');
  if (!el) return;
  el.textContent = text;
  if (statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = 0;
  }
  if (text && autoClearMs > 0) {
    statusTimer = setTimeout(() => {
      if ($('status-msg')?.textContent === text) {
        $('status-msg').textContent = '';
      }
    }, autoClearMs);
  }
}

function setViewState(viewState, errorMsg) {
  $('state-loading').hidden = viewState !== 'loading';
  $('state-error').hidden = viewState !== 'error';
  $('state-data').hidden = viewState !== 'data';
  if (viewState === 'error' && errorMsg) {
    $('error-text').textContent = t('load_failed', { msg: errorMsg });
  }
}

function parseLines(text) {
  const seen = new Set();
  const out = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

function parseOptionalInt(id) {
  const raw = $(id).value.trim();
  if (!raw) return null;
  const num = Number.parseInt(raw, 10);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function escapeRegexLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatRuleError(err) {
  if (err?.message === 'KEYWORD_SLASH_CONFLICT') return t('msg_keyword_slash_err');
  return t('msg_regex_syntax_err', { msg: err?.message || 'error' });
}

function getTargetLabel(target) {
  if (target === 'title') return t('target_title');
  if (target === 'channel') return t('target_channel');
  return t('target_any');
}

async function persistRulesNow(statusText) {
  if (!activeProfile) return;
  for (const rule of draftRules) validatePatternRule(rule);
  const updated = {
    ...activeProfile,
    rules: {
      ...(activeProfile.rules || {}),
      block_patterns: [...draftRules],
      block_channel_ids: [],
      block_title_keywords: [],
      block_title_regex: [],
    },
  };
  suppressStorageSyncUntil = Date.now() + 800;
  const saved = await rpc('yt.profile.upsert', { profile: updated });
  activeProfile = saved?.profile || updated;
  if (lastSummary) lastSummary.active_profile = activeProfile;
  setStatus(statusText);
}

function renderRuleTable() {
  const tbody = $('rules-tbody');
  while (tbody.firstChild) tbody.removeChild(tbody.firstChild);

  const query = ($('rule-search')?.value || '').trim().toLowerCase();
  const kindFilter = $('rule-kind-filter')?.value || 'all';
  const filtered = draftRules.filter((rule) => {
    const { kind } = parsePatternRule(rule);
    if (kindFilter !== 'all' && kind !== kindFilter) return false;
    if (query && !rule.toLowerCase().includes(query)) return false;
    return true;
  });

  $('rule-list-heading').textContent = t('rule_list_title', { count: draftRules.length });
  $('rules-empty').hidden = filtered.length > 0;

  for (const rule of filtered) {
    const tr = document.createElement('tr');
    const { target, kind, body } = parsePatternRule(rule);

    const tdKind = document.createElement('td');
    const tdTarget = document.createElement('td');
    const tdVal = document.createElement('td');
    tdVal.className = 'mono';

    const tdAct = document.createElement('td');
    const actWrap = document.createElement('div');
    actWrap.className = 'row';

    if (editingRule === rule) {
      const modeSel = document.createElement('select');
      for (const [val, lbl] of [
        ['keyword', t('mode_keyword')],
        ['regex', t('mode_regex')],
      ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = lbl;
        opt.selected = kind === val;
        modeSel.appendChild(opt);
      }
      tdKind.appendChild(modeSel);

      const targetSel = document.createElement('select');
      for (const [val, lbl] of [
        ['any', t('target_any')],
        ['title', t('target_title')],
        ['channel', t('target_channel')],
      ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = lbl;
        opt.selected = target === val;
        targetSel.appendChild(opt);
      }
      tdTarget.appendChild(targetSel);

      const editInput = document.createElement('input');
      editInput.type = 'text';
      editInput.value = body;
      editInput.style.width = '100%';

      const commitEdit = async () => {
        let next = '';
        try {
          let rawVal = editInput.value.trim();
          if (!rawVal) {
            setStatus(t('msg_rule_empty'), 0);
            return;
          }
          if (modeSel.value === 'keyword') {
            const parsedInner = parsePatternRule(rawVal);
            if (parsedInner.kind === 'regex') rawVal = parsedInner.pattern;
          }
          next = formatPatternRule(
            /** @type {'keyword' | 'regex'} */ (modeSel.value),
            /** @type {'any' | 'title' | 'channel'} */ (targetSel.value),
            rawVal,
          );
        } catch (err) {
          setStatus(formatRuleError(err), 0);
          return;
        }
        if (next !== rule && draftRules.includes(next)) {
          setStatus(t('msg_rule_exists'), 0);
          return;
        }
        const prevRules = [...draftRules];
        const idx = draftRules.indexOf(rule);
        if (idx !== -1) draftRules[idx] = next;
        editingRule = null;
        renderRuleTable();
        if (next !== rule) {
          try {
            await persistRulesNow(t('msg_rule_updated'));
          } catch (err) {
            draftRules = prevRules;
            renderRuleTable();
            setStatus(t('save_failed', { msg: err.message }), 0);
          }
        }
      };

      editInput.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          void commitEdit();
        } else if (e.key === 'Escape') {
          editingRule = null;
          renderRuleTable();
        }
      });
      tdVal.appendChild(editInput);

      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'btn primary';
      okBtn.textContent = t('btn_apply');
      okBtn.addEventListener('click', () => void commitEdit());

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn';
      cancelBtn.textContent = t('btn_cancel');
      cancelBtn.addEventListener('click', () => {
        editingRule = null;
        renderRuleTable();
      });

      actWrap.appendChild(okBtn);
      actWrap.appendChild(cancelBtn);
      if (shouldFocusEditInput) {
        shouldFocusEditInput = false;
        queueMicrotask(() => {
          editInput.focus();
          editInput.select();
        });
      }
    } else {
      const kindBadge = document.createElement('span');
      kindBadge.className = 'badge';
      kindBadge.textContent = kind === 'regex' ? t('mode_regex') : t('mode_keyword');
      tdKind.appendChild(kindBadge);

      const targetBadge = document.createElement('span');
      targetBadge.className = 'badge';
      targetBadge.textContent = getTargetLabel(target);
      tdTarget.appendChild(targetBadge);

      tdVal.textContent = body;

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn';
      editBtn.textContent = t('btn_edit');
      editBtn.addEventListener('click', () => {
        editingRule = rule;
        shouldFocusEditInput = true;
        renderRuleTable();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn';
      delBtn.textContent = t('btn_delete');
      delBtn.addEventListener('click', async () => {
        const prevRules = [...draftRules];
        draftRules = draftRules.filter((r) => r !== rule);
        if (editingRule === rule) editingRule = null;
        renderRuleTable();
        try {
          await persistRulesNow(t('msg_rule_deleted'));
        } catch (err) {
          draftRules = prevRules;
          renderRuleTable();
          setStatus(t('save_failed', { msg: err.message }), 0);
        }
      });

      actWrap.appendChild(editBtn);
      actWrap.appendChild(delBtn);
    }

    tdAct.appendChild(actWrap);

    tr.appendChild(tdKind);
    tr.appendChild(tdTarget);
    tr.appendChild(tdVal);
    tr.appendChild(tdAct);
    tbody.appendChild(tr);
  }
}

function addRuleItem(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  validatePatternRule(trimmed);
  if (draftRules.includes(trimmed)) {
    return false;
  }
  draftRules.push(trimmed);
  return true;
}

function populateFormFromProfile(profile) {
  if (!profile) return;
  $('scope-home').checked = Boolean(profile.scopes?.home);
  $('scope-watch').checked = Boolean(profile.scopes?.watch_next);
  $('scope-search').checked = Boolean(profile.scopes?.search);
  $('scope-subs').checked = Boolean(profile.scopes?.subscriptions);

  $('history-enabled').checked = Boolean(profile.history_cache?.enabled);
  $('history-picked').checked = Boolean(profile.history_cache?.exclude_picked);
  $('history-ttl').value = String(profile.history_cache?.ttl_hours ?? 168);
  $('history-max-imp').value = String(profile.history_cache?.max_impressions ?? 2);

  $('scroll-floor-enabled').checked = Boolean(profile.native_scroll?.enabled !== false);
  $('scroll-floor-min').value = String(profile.native_scroll?.min_visible_cards ?? 12);
  $('scroll-floor-max').value = String(profile.native_scroll?.max_auto_loads ?? 5);

  $('rule-shorts').checked = Boolean(profile.rules?.hide_shorts);
  $('rule-ads').checked = Boolean(profile.rules?.hide_ads);
  $('rule-mix').checked = Boolean(profile.rules?.hide_mix);
  $('rule-live').checked = Boolean(profile.rules?.hide_live);
  $('rule-members').checked = Boolean(profile.rules?.hide_members_only);
  $('rule-max-watched').value = String(profile.rules?.max_watched_percent ?? 80);
  $('rule-min-views').value = profile.rules?.min_views ?? '';
  $('rule-min-dur').value = profile.rules?.min_duration_sec ?? '';
  $('rule-max-dur').value = profile.rules?.max_duration_sec ?? '';
  const maxAgeHours = profile.rules?.max_age_hours;
  if (typeof maxAgeHours === 'number' && maxAgeHours > 0) {
    const unitCandidates = [8760, 720, 168, 24, 1];
    const pickedUnit = unitCandidates.find((u) => maxAgeHours % u === 0) || 1;
    $('rule-max-age').value = String(maxAgeHours / pickedUnit);
    $('rule-max-age-unit').value = String(pickedUnit);
  } else {
    $('rule-max-age').value = '';
    $('rule-max-age-unit').value = '24';
  }

  editingRule = null;
  draftRules = [];
  for (const entry of profile.rules?.block_patterns || []) {
    const raw = typeof entry === 'string' ? entry.trim() : entry?.pattern?.trim();
    if (raw && !draftRules.includes(raw)) {
      draftRules.push(raw);
    }
  }
  // Migrate any legacy split rule arrays into unified block_patterns strings.
  for (const kw of profile.rules?.block_title_keywords || []) {
    const raw = String(kw || '').trim();
    if (raw && !draftRules.includes(raw)) {
      draftRules.push(raw);
    }
  }
  for (const pat of profile.rules?.block_title_regex || []) {
    const trimmed = String(pat || '').trim();
    if (!trimmed) continue;
    const parsed = parsePatternRule(trimmed);
    const raw = parsed.kind === 'regex' ? trimmed : `/${trimmed}/`;
    if (!draftRules.includes(raw)) {
      draftRules.push(raw);
    }
  }
  for (const ch of profile.rules?.block_channel_ids || []) {
    const trimmed = String(ch || '').trim();
    if (!trimmed) continue;
    const raw = `/^${escapeRegexLiteral(trimmed)}$/`;
    if (!draftRules.includes(raw)) {
      draftRules.push(raw);
    }
  }
  renderRuleTable();

  $('fb-enabled').checked = Boolean(profile.feedback?.enabled);
  $('fb-block').checked = Boolean(profile.feedback?.on_block_channel);
  $('fb-rules').checked = Boolean(profile.feedback?.on_filter_rules);
}

function renderDebugEntries(entries) {
  const listEl = $('debug-list');
  while (listEl.firstChild) listEl.removeChild(listEl.firstChild);

  const items = Array.isArray(entries) ? entries : [];
  $('debug-empty').hidden = items.length > 0;

  for (const item of [...items].reverse()) {
    const row = document.createElement('div');
    row.className = 'debug-row';

    const tag = document.createElement('span');
    tag.className = `debug-tag ${item.outcome}`;
    tag.textContent = `${item.outcome}:${item.detail}`;

    const vid = document.createElement('span');
    vid.textContent = item.video_id;

    const title = document.createElement('span');
    title.className = 'debug-title';
    title.textContent = item.title || '(no title)';

    row.appendChild(tag);
    row.appendChild(vid);
    row.appendChild(title);
    listEl.appendChild(row);
  }
}

function renderDebugSection(summary) {
  lastSummary = summary;
  const st = summary.stats || {};
  const total = st.total ?? 0;
  const kept = st.kept ?? 0;
  $('debug-stats-heading').textContent = t('debug_stats_title', { scope: summary.scope || 'idle' });
  $('dbg-stat-total').textContent = String(total);
  $('dbg-stat-kept').textContent = String(kept);
  $('dbg-stat-dedup').textContent = String(st.excluded_duplicate ?? 0);
  $('dbg-stat-cooldown').textContent = String(st.excluded_history ?? 0);
  $('dbg-stat-excluded').textContent = String(st.excluded_rules ?? 0);
  $('dbg-stat-refill').textContent = String(summary.batches_processed ?? 0);
  $('debug-retention').textContent = total > 0 ? t('retention', { pct: `${Math.round((kept / total) * 100)}%` }) : t('idle');

  renderDebugEntries(summary.debug_entries || []);
  const logsEl = $('debug-logs');
  const logLines = Array.isArray(summary.debug_logs) ? summary.debug_logs : [];
  logsEl.textContent = logLines.length > 0 ? logLines.join('\n') : t('no_logs');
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

async function refreshDebugSummaryOnly() {
  try {
    const summary = await rpc('yt.ui.getPageSummary', {});
    renderDebugSection(summary);
  } catch (err) {
    setStatus(t('load_failed', { msg: err?.message || 'RPC error' }), 2500);
  }
}

function renderSummary(summary) {
  activeProfile = summary.active_profile;
  const scopeName = summary.scope || 'options';
  $('scope-badge').textContent = scopeName;
  $('master-enabled').checked = Boolean(summary.enabled);
  $('enabled-label').textContent = summary.enabled ? t('enabled') : t('paused');

  renderDebugSection(summary);
  populateFormFromProfile(activeProfile);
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
    setViewState('error', err?.message || '未知錯誤');
  }
}

for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => {
    const target = btn.getAttribute('data-tab');
    for (const b of document.querySelectorAll('.tab-btn')) {
      b.classList.toggle('active', b === btn);
    }
    for (const panel of document.querySelectorAll('.tab-panel')) {
      panel.hidden = panel.id !== `tab-${target}`;
    }
    if (target === 'debug') {
      void refreshDebugSummaryOnly();
    }
  });
}

let formSaveTimer = 0;

async function saveFormNow() {
  if (!activeProfile) return;
  if (formSaveTimer) {
    clearTimeout(formSaveTimer);
    formSaveTimer = 0;
  }

  try {
    for (const rule of draftRules) validatePatternRule(rule);
  } catch (err) {
    setStatus(formatRuleError(err), 0);
    return;
  }

  const maxWatched = Number.parseInt($('rule-max-watched').value, 10);
  const maxAutoLoads = Number.parseInt($('scroll-floor-max').value, 10);
  const minVisible = Number.parseInt($('scroll-floor-min').value, 10);
  const updated = {
    ...activeProfile,
    scopes: {
      home: $('scope-home').checked,
      watch_next: $('scope-watch').checked,
      search: $('scope-search').checked,
      subscriptions: $('scope-subs').checked,
    },
    history_cache: {
      enabled: $('history-enabled').checked,
      exclude_picked: $('history-picked').checked,
      ttl_hours: Number.parseInt($('history-ttl').value, 10) || 168,
      max_impressions: Number.parseInt($('history-max-imp').value, 10) || 2,
    },
    native_scroll: {
      enabled: $('scroll-floor-enabled').checked,
      min_visible_cards: Number.isFinite(minVisible) && minVisible >= 1 ? Math.min(60, minVisible) : 12,
      max_auto_loads: Number.isFinite(maxAutoLoads) && maxAutoLoads >= 0 ? Math.min(20, maxAutoLoads) : 5,
    },
    rules: {
      ...(activeProfile.rules || {}),
      hide_shorts: $('rule-shorts').checked,
      hide_ads: $('rule-ads').checked,
      hide_mix: $('rule-mix').checked,
      hide_live: $('rule-live').checked,
      hide_members_only: $('rule-members').checked,
      max_watched_percent: Number.isFinite(maxWatched) ? maxWatched : 80,
      min_views: parseOptionalInt('rule-min-views'),
      min_duration_sec: parseOptionalInt('rule-min-dur'),
      max_duration_sec: parseOptionalInt('rule-max-dur'),
      max_age_hours: (() => {
        const val = parseOptionalInt('rule-max-age');
        if (val === null) return null;
        const unitHours = Number.parseInt($('rule-max-age-unit').value, 10) || 1;
        return val * unitHours;
      })(),
      block_patterns: [...draftRules],
      block_channel_ids: [],
      block_title_keywords: [],
      block_title_regex: [],
    },
    feedback: {
      ...(activeProfile.feedback || {}),
      enabled: $('fb-enabled').checked,
      on_block_channel: $('fb-block').checked,
      on_filter_rules: $('fb-rules').checked,
    },
  };

  try {
    suppressStorageSyncUntil = Date.now() + 800;
    const saved = await rpc('yt.profile.upsert', { profile: updated });
    activeProfile = saved?.profile || updated;
    if (lastSummary) lastSummary.active_profile = activeProfile;
    setStatus(t('msg_saved'), 1200);
  } catch (err) {
    setStatus(t('save_failed', { msg: err.message }), 0);
  }
}

for (const el of document.querySelectorAll('[data-draft="true"]')) {
  if (el.tagName === 'INPUT' && /** @type {HTMLInputElement} */ (el).type === 'number') {
    el.addEventListener('input', () => {
      if (formSaveTimer) clearTimeout(formSaveTimer);
      formSaveTimer = setTimeout(() => void saveFormNow(), 350);
    });
    el.addEventListener('change', () => void saveFormNow());
  } else {
    el.addEventListener('change', () => void saveFormNow());
  }
}

$('add-rule-btn').addEventListener('click', async () => {
  const input = $('add-rule-value');
  const mode = /** @type {'keyword' | 'regex'} */ ($('add-rule-mode').value);
  const target = /** @type {'any' | 'title' | 'channel'} */ ($('add-rule-target').value);
  const prevRules = [...draftRules];
  try {
    const built = formatPatternRule(mode, target, input.value);
    if (!built) return;
    if (addRuleItem(built)) {
      renderRuleTable();
      await persistRulesNow(t('msg_rule_added'));
      input.value = '';
    } else {
      setStatus(t('msg_rule_exists'));
    }
  } catch (err) {
    draftRules = prevRules;
    renderRuleTable();
    setStatus(formatRuleError(err), 0);
  }
});

$('add-rule-value').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    $('add-rule-btn').click();
  }
});

$('bulk-toggle-btn').addEventListener('click', () => {
  $('bulk-box').hidden = !$('bulk-box').hidden;
});

$('bulk-cancel-btn').addEventListener('click', () => {
  $('bulk-box').hidden = true;
});

$('bulk-apply-btn').addEventListener('click', async () => {
  const lines = parseLines($('bulk-text').value);
  const mode = /** @type {'keyword' | 'regex'} */ ($('add-rule-mode').value);
  const target = /** @type {'any' | 'title' | 'channel'} */ ($('add-rule-target').value);
  const prevRules = [...draftRules];
  let added = 0;
  try {
    for (const line of lines) {
      const built = formatPatternRule(mode, target, line);
      if (built && addRuleItem(built)) added += 1;
    }
    renderRuleTable();
    if (added > 0) {
      await persistRulesNow(t('msg_bulk_added', { count: added }));
      $('bulk-text').value = '';
      $('bulk-box').hidden = true;
    } else {
      setStatus(t('msg_bulk_none'));
    }
  } catch (err) {
    draftRules = prevRules;
    renderRuleTable();
    setStatus(formatRuleError(err), 0);
  }
});

$('rule-search').addEventListener('input', () => renderRuleTable());
$('rule-kind-filter').addEventListener('change', () => renderRuleTable());

$('retry-btn').addEventListener('click', () => refresh());
$('grant-perm-btn').addEventListener('click', async () => {
  try {
    const granted = await browser.permissions.request({ origins: ['https://www.youtube.com/*'] });
    $('perm-banner').hidden = granted;
    setStatus(granted ? t('perm_granted_hint') : t('perm_denied_hint'), 2500);
  } catch (err) {
    setStatus(t('perm_failed_hint', { msg: err?.message || '' }), 0);
  }
});
$('debug-refresh-btn').addEventListener('click', () => void refreshDebugSummaryOnly());
$('debug-clear-btn').addEventListener('click', async () => {
  try {
    await browser.runtime.sendMessage({ type: 'youryt_clear_debug' });
    await refreshDebugSummaryOnly();
    setStatus(t('msg_cleared_debug'));
  } catch (err) {
    setStatus(t('save_failed', { msg: err.message }), 0);
  }
});

$('debug-copy-btn').addEventListener('click', async () => {
  try {
    const payload = {
      scope: lastSummary?.scope || null,
      enabled: lastSummary?.enabled ?? true,
      stats: lastSummary?.stats || {},
      batches_processed: lastSummary?.batches_processed ?? 0,
      debug_logs: lastSummary?.debug_logs || [],
      debug_entries: lastSummary?.debug_entries || [],
    };
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    setStatus(t('msg_copied_json'));
  } catch (err) {
    setStatus(t('save_failed', { msg: err.message }), 0);
  }
});

$('master-enabled').addEventListener('change', async (e) => {
  const enabled = Boolean(e.target.checked);
  try {
    await rpc('yt.ui.setEnabled', { enabled });
    $('enabled-label').textContent = enabled ? t('enabled') : t('paused');
    setStatus(enabled ? t('msg_resumed') : t('msg_paused'));
  } catch (err) {
    e.target.checked = !enabled;
    setStatus(t('switch_failed', { msg: err.message }), 0);
  }
});

$('profile-select').addEventListener('change', async (e) => {
  try {
    await rpc('yt.profile.switchActive', { profile_id: e.target.value });
    await refresh();
    setStatus(t('msg_profile_switched'));
  } catch (err) {
    setStatus(t('profile_switch_failed', { msg: err.message }), 0);
  }
});

$('new-profile-btn').addEventListener('click', async () => {
  if (!activeProfile) return;
  const id = `profile_${Date.now()}`;
  const created = {
    ...structuredClone(activeProfile),
    id,
    name: `Profile ${id.slice(-4)}`,
  };
  try {
    await rpc('yt.profile.upsert', { profile: created });
    await rpc('yt.profile.switchActive', { profile_id: id });
    await refresh();
    setStatus(t('msg_profile_created', { name: created.name }));
  } catch (err) {
    setStatus(t('save_failed', { msg: err.message }), 0);
  }
});

$('export-btn').addEventListener('click', async () => {
  try {
    const bundle = await rpc('yt.profile.exportImport', { mode: 'export' });
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'youryt-profiles.json';
    a.click();
    URL.revokeObjectURL(url);
    setStatus(t('msg_exported'));
  } catch (err) {
    setStatus(t('save_failed', { msg: err.message }), 0);
  }
});

$('import-btn').addEventListener('click', () => {
  $('import-file').click();
});

$('import-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const bundle = JSON.parse(await file.text());
    await rpc('yt.profile.exportImport', { mode: 'import', bundle });
    await refresh();
    setStatus(t('msg_imported'));
  } catch (err) {
    setStatus(t('save_failed', { msg: err.message }), 0);
  } finally {
    e.target.value = '';
  }
});

if (browser?.storage?.onChanged) {
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && (changes.youryt_profiles_bundle || changes.youryt_enabled)) {
      if (Date.now() < suppressStorageSyncUntil) return;
      void refresh({ silent: true });
    } else if (areaName === 'session' && changes.youryt_tab_summaries) {
      void refreshDebugSummaryOnly();
    }
  });
}

// Regex calculator modal wiring
function renderRegexPreview() {
  const preview = $('rx-preview');
  while (preview.firstChild) preview.removeChild(preview.firstChild);

  const rawRegex = $('rx-output').value;
  const posLines = $('rx-samples').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const negLines = $('rx-negatives').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  if (!rawRegex.trim()) {
    const empty = document.createElement('span');
    empty.className = 'empty-hint';
    empty.textContent = t('rx_preview_empty');
    preview.appendChild(empty);
    return;
  }

  const posRes = testRegexSamples(rawRegex, posLines);
  if (!posRes.valid) {
    const err = document.createElement('span');
    err.className = 'rx-miss';
    err.textContent = t('msg_regex_syntax_err', { msg: posRes.error || '' });
    preview.appendChild(err);
    return;
  }

  for (const item of posRes.results) {
    const row = document.createElement('div');
    row.className = 'rx-item';
    const badge = document.createElement('span');
    badge.className = item.matched ? 'rx-hit' : 'rx-miss';
    badge.textContent = item.matched ? t('rx_pos_hit') : t('rx_pos_miss');
    const txt = document.createElement('span');
    txt.textContent = item.line;
    row.appendChild(badge);
    row.appendChild(txt);
    preview.appendChild(row);
  }

  const negRes = testRegexSamples(rawRegex, negLines);
  for (const item of negRes.results) {
    const row = document.createElement('div');
    row.className = 'rx-item';
    const badge = document.createElement('span');
    badge.className = item.matched ? 'rx-miss' : 'rx-hit';
    badge.textContent = item.matched ? t('rx_neg_hit') : t('rx_neg_safe');
    const txt = document.createElement('span');
    txt.textContent = item.line;
    row.appendChild(badge);
    row.appendChild(txt);
    preview.appendChild(row);
  }
}

function recalculateRegexHelper() {
  const generated = generateRegexFromSamples({
    samples: $('rx-samples').value.split(/\r?\n/),
    mode: /** @type {'any_of' | 'digits' | 'affix' | 'exact'} */ ($('rx-mode').value),
    anchorStart: $('rx-anchor-start').checked,
    anchorEnd: $('rx-anchor-end').checked,
    ignoreCase: $('rx-ignore-case').checked,
  });
  $('rx-output').value = generated;
  renderRegexPreview();
}

function closeRegexModal() {
  $('regex-modal').hidden = true;
}

$('regex-helper-btn').addEventListener('click', () => {
  const currentInput = $('add-rule-value').value.trim();
  if (currentInput && !$('rx-samples').value.trim()) {
    $('rx-samples').value = currentInput;
  }
  $('regex-modal').hidden = false;
  recalculateRegexHelper();
  $('rx-samples').focus();
});

for (const id of ['rx-samples', 'rx-mode', 'rx-anchor-start', 'rx-anchor-end', 'rx-ignore-case']) {
  $(id).addEventListener('input', recalculateRegexHelper);
  $(id).addEventListener('change', recalculateRegexHelper);
}
$('rx-negatives').addEventListener('input', renderRegexPreview);
$('rx-output').addEventListener('input', renderRegexPreview);

$('rx-close-btn').addEventListener('click', closeRegexModal);
$('rx-cancel-btn').addEventListener('click', closeRegexModal);
$('regex-modal').addEventListener('click', (e) => {
  if (e.target === $('regex-modal')) closeRegexModal();
});
document.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Escape' && !$('regex-modal').hidden) {
    closeRegexModal();
  }
});

function showModalPreviewError(message) {
  const preview = $('rx-preview');
  while (preview.firstChild) preview.removeChild(preview.firstChild);
  const err = document.createElement('span');
  err.className = 'rx-miss';
  err.textContent = message;
  preview.appendChild(err);
}

$('rx-ok-btn').addEventListener('click', () => {
  const generated = $('rx-output').value.trim();
  if (!generated) {
    showModalPreviewError(t('msg_regex_empty_err'));
    return;
  }
  const check = testRegexSamples(generated, []);
  if (!check.valid) {
    showModalPreviewError(t('msg_regex_syntax_err', { msg: check.error || '' }));
    return;
  }
  const parsed = parsePatternRule(generated);
  const normalized = parsed.kind === 'regex' ? generated : `/${generated}/`;
  $('add-rule-mode').value = 'regex';
  $('add-rule-value').value = normalized;
  closeRegexModal();
  $('add-rule-value').focus();
  setStatus(t('msg_regex_filled'), 2000);
});

void (async () => {
  await initI18n(/** @type {HTMLSelectElement | null} */ ($('lang-select')), () => {
    refreshThemeLabels(/** @type {HTMLSelectElement | null} */ ($('theme-select')));
    renderRuleTable();
    if (lastSummary) renderSummary(lastSummary);
  });
  await initTheme(/** @type {HTMLSelectElement | null} */ ($('theme-select')));
  await refresh();
})();
