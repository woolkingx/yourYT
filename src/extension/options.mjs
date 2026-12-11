import {
  detectRuleConflicts,
  RULE_NUM_RANGES,
  validateRuleEntry,
} from '../domain/yt-filter.mjs';
import { buildDefaultRuleTable } from '../domain/yt-profile.mjs';
import { initI18n, t } from './i18n.mjs';
import { initTheme, refreshThemeLabels } from './theme-manager.mjs';

let seq = 1;
/** @type {Record<string, any> | null} */
let activeProfile = null;
/** @type {Record<string, any> | null} */
let lastSummary = null;
let refreshSeq = 0;
let suppressStorageSyncUntil = 0;
let sysSaveTimer = 0;
/** @type {string | null} */
let editingRuleId = null;
/** @type {Record<string, any> | null} */
let editDraft = null;

/** @type {Array<{ id: string, kind: 'bool' | 'num' | 'text', labelKey: string, defaultVal: boolean | number | string }>} */
const FIELD_DEFS = [
  { id: 'title', kind: 'text', labelKey: 'f_title', defaultVal: '' },
  { id: 'channel', kind: 'text', labelKey: 'f_channel', defaultVal: '' },
  { id: 'any', kind: 'text', labelKey: 'f_any', defaultVal: '' },
  { id: 'tag', kind: 'text', labelKey: 'f_tag', defaultVal: '' },
  { id: 'video_id', kind: 'text', labelKey: 'f_video_id', defaultVal: '' },
  { id: 'is_short', kind: 'bool', labelKey: 'f_is_short', defaultVal: true },
  { id: 'is_ad', kind: 'bool', labelKey: 'f_is_ad', defaultVal: true },
  { id: 'is_mix', kind: 'bool', labelKey: 'f_is_mix', defaultVal: true },
  { id: 'is_live', kind: 'bool', labelKey: 'f_is_live', defaultVal: true },
  { id: 'is_members_only', kind: 'bool', labelKey: 'f_is_members_only', defaultVal: true },
  { id: 'history.picked', kind: 'bool', labelKey: 'f_history_picked', defaultVal: true },
  { id: 'watched_percent', kind: 'num', labelKey: 'f_watched_percent', defaultVal: 80 },
  { id: 'views', kind: 'num', labelKey: 'f_views', defaultVal: 10000 },
  { id: 'duration_sec', kind: 'num', labelKey: 'f_duration_sec', defaultVal: 180 },
  { id: 'age_hours', kind: 'num', labelKey: 'f_age_hours', defaultVal: 720 },
  { id: 'history.loaded', kind: 'num', labelKey: 'f_history_loaded', defaultVal: 2 },
  { id: 'base_score', kind: 'num', labelKey: 'f_base_score', defaultVal: 40 },
  { id: 'spam.risk', kind: 'num', labelKey: 'f_spam_risk', defaultVal: 65 },
  { id: 'spam.cluster_size', kind: 'num', labelKey: 'f_spam_cluster_size', defaultVal: 3 },
  { id: 'spam.tag_stuffing', kind: 'num', labelKey: 'f_spam_tag_stuffing', defaultVal: 50 },
  { id: 'spam.comment_skew', kind: 'num', labelKey: 'f_spam_comment_skew', defaultVal: 50 },
];

const FIELD_MAP = new Map(FIELD_DEFS.map((f) => [f.id, f]));

const OPS_BY_KIND = {
  bool: ['is', 'is_not'],
  num: ['gte', 'gt', 'lte', 'lt', 'is', 'progressive'],
  text: ['contains', 'not_contains', 'is', 'is_not', 'regex'],
};

const ACTIONS = ['drop', 'pin', 'boost', 'demote'];

const DEFAULT_RULES_MAP = new Map(buildDefaultRuleTable().map((r) => [r.id, r]));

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
let toastTimer = 0;
/** @type {string | null} */
let defaultValidationErr = null;
/** @type {string | null} */
let customValidationErr = null;

function setStatus(text, autoClearMs = 1400) {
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

function showToast(message, autoCloseMs = 3800) {
  const box = $('toast-notice');
  const txt = $('toast-text');
  if (!box || !txt) return;
  txt.textContent = message;
  box.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  if (autoCloseMs > 0) {
    toastTimer = setTimeout(() => {
      box.hidden = true;
      toastTimer = 0;
    }, autoCloseMs);
  }
}

function formatValidationError(check) {
  if (!check || check.valid) return '';
  if (check.code === 'regex_syntax') {
    return t('msg_regex_syntax_err', { msg: check.params?.msg || 'invalid' });
  }
  const key = `err_${check.code}`;
  return t(key, check.params || {});
}

function markElementInvalid(el, shouldFocus = true) {
  if (!el) return;
  el.classList.add('is-invalid');
  if (shouldFocus) el.focus?.();
  const clear = () => el.classList.remove('is-invalid');
  el.addEventListener('input', clear, { once: true });
  el.addEventListener('change', clear, { once: true });
}

function refreshRuleNotes(conflictsById) {
  const table = Array.isArray(activeProfile?.rule_table) ? activeProfile.rule_table : [];
  const defConflicts = [];
  const custConflicts = [];
  for (const r of table) {
    const list = conflictsById[r.id];
    if (!list || list.length === 0) continue;
    const fieldName = t(FIELD_MAP.get(r.field)?.labelKey || r.field);
    const summary = `⚠ [${fieldName} ${t(`op_${r.op}`)} ${formatRuleDisplayValue(r.field, r.value)}] ${t(`conflict_${list[0].kind}`)}`;
    if (r.source === 'default') defConflicts.push(summary);
    else custConflicts.push(summary);
  }

  const defNote = $('default-rules-note');
  if (defNote) {
    const lines = [];
    if (defaultValidationErr) lines.push(`⚠ ${defaultValidationErr}`);
    lines.push(...defConflicts);
    defNote.textContent = lines.join('\n');
    defNote.classList.toggle('is-warn', lines.length > 0);
    defNote.hidden = lines.length === 0;
  }

  const custNote = $('custom-rules-note');
  if (custNote) {
    const lines = [];
    if (customValidationErr) lines.push(`⚠ ${customValidationErr}`);
    lines.push(...custConflicts);
    if (lines.length > 0) {
      custNote.textContent = lines.join('\n');
      custNote.classList.add('is-warn');
    } else {
      custNote.textContent = t('rule_note_hint');
      custNote.classList.remove('is-warn');
    }
    custNote.hidden = false;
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

function getFieldKind(fieldId) {
  return FIELD_MAP.get(fieldId)?.kind || 'text';
}

function populateSelectOptions(selectEl, entries, selectedVal) {
  while (selectEl.firstChild) selectEl.removeChild(selectEl.firstChild);
  for (const [val, label] of entries) {
    const opt = document.createElement('option');
    opt.value = String(val);
    opt.textContent = label;
    opt.selected = String(val) === String(selectedVal);
    selectEl.appendChild(opt);
  }
}

function getFieldOptions() {
  return FIELD_DEFS.map((f) => [f.id, t(f.labelKey)]);
}

function getOpOptions(fieldId) {
  const kind = getFieldKind(fieldId);
  return (OPS_BY_KIND[kind] || OPS_BY_KIND.text).map((op) => [op, t(`op_${op}`)]);
}

function getActionOptions() {
  return ACTIONS.map((a) => [a, t(`act_${a}`)]);
}

function coerceValueForField(fieldId, rawVal) {
  const kind = getFieldKind(fieldId);
  if (kind === 'bool') {
    if (typeof rawVal === 'boolean') return rawVal;
    return String(rawVal).toLowerCase() !== 'false';
  }
  if (kind === 'num') {
    const n = Number(rawVal);
    return Number.isFinite(n) ? n : Number(FIELD_MAP.get(fieldId)?.defaultVal ?? 0);
  }
  return String(rawVal ?? '').trim();
}

/**
 * Create a context-aware value control: dropdown for finite booleans, numeric/text input for open values.
 */
function buildValueControl(fieldId, currentVal, onCommit) {
  const kind = getFieldKind(fieldId);
  if (kind === 'bool') {
    const sel = document.createElement('select');
    populateSelectOptions(
      sel,
      [
        ['true', t('bool_true')],
        ['false', t('bool_false')],
      ],
      String(Boolean(currentVal)),
    );
    sel.addEventListener('change', () => onCommit(sel.value === 'true'));
    return sel;
  }

  const input = document.createElement('input');
  if (kind === 'num') {
    const range = RULE_NUM_RANGES[fieldId];
    input.type = 'number';
    input.step = range?.integer ? '1' : 'any';
    if (range) {
      input.min = String(range.min);
      input.max = String(range.max);
      input.placeholder = `${range.min}–${range.max}`;
    }
    input.value = String(currentVal ?? '');
    input.addEventListener('change', () => {
      const n = Number(input.value);
      if (Number.isFinite(n)) onCommit(n);
    });
  } else {
    input.type = 'text';
    input.value = String(currentVal ?? '');
    input.placeholder = t('add_val_ph');
    input.addEventListener('change', () => onCommit(input.value.trim()));
  }
  return input;
}

function syncLegacyHideFlags(profile, ruleTable) {
  const byId = new Map(ruleTable.map((r) => [r.id, r]));
  const prev = profile.rules || {};
  return {
    ...prev,
    hide_shorts: byId.has('default_hide_shorts') ? Boolean(byId.get('default_hide_shorts').enabled) : prev.hide_shorts,
    hide_ads: byId.has('default_hide_ads') ? Boolean(byId.get('default_hide_ads').enabled) : prev.hide_ads,
    hide_mix: byId.has('default_hide_mix') ? Boolean(byId.get('default_hide_mix').enabled) : prev.hide_mix,
    hide_live: byId.has('default_hide_live') ? Boolean(byId.get('default_hide_live').enabled) : prev.hide_live,
    hide_members_only: byId.has('default_hide_members')
      ? Boolean(byId.get('default_hide_members').enabled)
      : prev.hide_members_only,
  };
}

async function saveProfile(nextProfile, statusText = t('msg_saved')) {
  suppressStorageSyncUntil = Date.now() + 800;
  const saved = await rpc('yt.profile.upsert', { profile: nextProfile });
  activeProfile = saved?.profile || nextProfile;
  if (lastSummary) lastSummary.active_profile = activeProfile;
  setStatus(statusText);
}

async function persistRuleTable(nextTable, statusText = t('msg_rule_updated')) {
  if (!activeProfile) return;
  const updated = {
    ...activeProfile,
    rule_table: nextTable,
    rules: syncLegacyHideFlags(activeProfile, nextTable),
  };
  await saveProfile(updated, statusText);
}

let lastAddFieldKind = 'text';

function renderAddBarControls(preserveValue = false) {
  const fieldSel = $('add-field');
  const opSel = $('add-op');
  const actSel = $('add-action');
  const curField = fieldSel.value || 'title';
  const curKind = getFieldKind(curField);
  const existingValEl = $('add-value-ctrl');
  const existingRaw = existingValEl ? existingValEl.value : undefined;

  populateSelectOptions(fieldSel, getFieldOptions(), curField);
  const validOps = getOpOptions(curField);
  const nextOp = validOps.some(([v]) => v === opSel.value) ? opSel.value : validOps[0][0];
  populateSelectOptions(opSel, validOps, nextOp);
  populateSelectOptions(actSel, getActionOptions(), actSel.value || 'drop');

  let initialVal = FIELD_MAP.get(curField)?.defaultVal ?? '';
  if (preserveValue && existingRaw !== undefined) {
    if (curKind === lastAddFieldKind) {
      initialVal = curKind === 'bool' ? existingRaw === 'true' : curKind === 'num' ? (existingRaw === '' ? initialVal : Number(existingRaw)) : existingRaw;
    } else if (curKind === 'text' && lastAddFieldKind === 'num' && existingRaw !== '') {
      initialVal = String(existingRaw);
    } else if (curKind === 'num' && lastAddFieldKind === 'text' && existingRaw.trim() !== '' && Number.isFinite(Number(existingRaw))) {
      initialVal = Number(existingRaw);
    }
  }
  lastAddFieldKind = curKind;

  const wrap = $('add-value-wrap');
  while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
  const valCtrl = buildValueControl(curField, initialVal, () => {});
  valCtrl.id = 'add-value-ctrl';
  valCtrl.style.width = '100%';
  if (valCtrl instanceof HTMLInputElement) {
    valCtrl.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        $('add-rule-btn').click();
      }
    });
  }
  wrap.appendChild(valCtrl);

  syncAddWeightInput();
}

function syncAddWeightInput() {
  const act = $('add-action').value;
  const wInput = $('add-weight');
  const needsWeight = act === 'boost' || act === 'demote';
  wInput.disabled = !needsWeight;
  if (act === 'boost' && Number(wInput.value) <= 100) wInput.value = '150';
  if (act === 'demote' && Number(wInput.value) >= 100) wInput.value = '60';
  if (!needsWeight) wInput.value = '100';
}

function formatConflictTooltip(issueList) {
  return issueList
    .map((iss) => {
      const label = t(`conflict_${iss.kind}`);
      return `${label} (${iss.with_id})`;
    })
    .join('\n');
}

function isRuleModifiedFromDefault(rule) {
  const def = DEFAULT_RULES_MAP.get(rule.id);
  if (!def) return false;
  return (
    def.enabled !== rule.enabled ||
    def.field !== rule.field ||
    def.op !== rule.op ||
    def.value !== rule.value ||
    def.action !== rule.action ||
    (def.weight ?? 100) !== (rule.weight ?? 100)
  );
}

function formatRuleDisplayValue(fieldId, val) {
  const kind = getFieldKind(fieldId);
  if (kind === 'bool') return val ? t('bool_true') : t('bool_false');
  return String(val ?? '');
}

/**
 * Render one rule row in either clean View Mode (Switch + Edit + Reset/Delete)
 * or Edit Mode (Dropdowns/Inputs preserving value + Apply + Cancel + Reset).
 */
function buildRuleRow(rule, rowConflicts) {
  const tr = document.createElement('tr');
  const isEditing = editingRuleId === rule.id && editDraft !== null;
  if (!rule.enabled) tr.classList.add('is-disabled');
  if (isEditing) tr.classList.add('is-editing');
  if (rowConflicts.length > 0) tr.classList.add('has-conflict');

  const isDefault = rule.source === 'default' && DEFAULT_RULES_MAP.has(rule.id);

  // 1. Switch (On/Off — always instant toggle)
  const tdOn = document.createElement('td');
  const sw = document.createElement('input');
  sw.type = 'checkbox';
  sw.className = 'switch';
  sw.checked = Boolean(rule.enabled);
  sw.addEventListener('change', async () => {
    const prev = structuredClone(activeProfile.rule_table);
    const next = prev.map((r) => (r.id === rule.id ? { ...r, enabled: sw.checked } : r));
    activeProfile = { ...activeProfile, rule_table: next };
    tr.classList.toggle('is-disabled', !sw.checked);
    try {
      await persistRuleTable(next, t('msg_rule_updated'));
      renderRuleTable();
    } catch (err) {
      activeProfile = { ...activeProfile, rule_table: prev };
      renderRuleTable();
      setStatus(t('save_failed', { msg: err.message }), 0);
    }
  });
  tdOn.appendChild(sw);

  const tdField = document.createElement('td');
  const tdOp = document.createElement('td');
  const tdVal = document.createElement('td');
  const tdAct = document.createElement('td');
  const tdWeight = document.createElement('td');
  const tdCtrl = document.createElement('td');
  const ctrlWrap = document.createElement('div');
  ctrlWrap.className = 'row';

  if (rowConflicts.length > 0) {
    const warn = document.createElement('span');
    warn.className = 'badge warn-badge';
    warn.textContent = '⚠';
    warn.title = formatConflictTooltip(rowConflicts);
    ctrlWrap.appendChild(warn);
  }

  if (isEditing) {
    const draft = editDraft;

    const commitEdit = async () => {
      const rawValue = getFieldKind(draft.field) === 'num'
        ? (String(draft.value ?? '').trim() === '' ? '' : Number(draft.value))
        : coerceValueForField(draft.field, draft.value);
      const rawWeight = draft.action === 'boost' || draft.action === 'demote' ? Number(draft.weight) : 100;
      const candidate = {
        ...rule,
        field: draft.field,
        op: draft.op,
        value: rawValue,
        action: draft.action,
        weight: rawWeight,
      };
      const prev = structuredClone(activeProfile.rule_table);
      const check = validateRuleEntry(candidate, prev, rule.id);
      if (!check.valid) {
        const msg = formatValidationError(check);
        if (isDefault) defaultValidationErr = msg;
        else customValidationErr = msg;
        refreshRuleNotes(detectRuleConflicts(prev));
        showToast(msg);
        setStatus(msg, 3000);
        if (check.fieldPart === 'value') markElementInvalid(valCtrl);
        else if (check.fieldPart === 'weight') markElementInvalid(tr.querySelector('.weight-cell input'));
        else if (check.fieldPart === 'op') markElementInvalid(opSel);
        return;
      }
      if (isDefault) defaultValidationErr = null;
      else customValidationErr = null;
      const next = prev.map((r) => (r.id === rule.id ? candidate : r));
      const newConflicts = detectRuleConflicts(next)[rule.id] || [];
      editingRuleId = null;
      editDraft = null;
      activeProfile = { ...activeProfile, rule_table: next };
      renderRuleTable();
      if (newConflicts.length > 0) {
        showToast(`⚠ ${t(`conflict_${newConflicts[0].kind}`)}`);
      }
      try {
        await persistRuleTable(next, t('msg_rule_updated'));
      } catch (err) {
        activeProfile = { ...activeProfile, rule_table: prev };
        renderRuleTable();
        showToast(t('save_failed', { msg: err.message }));
        setStatus(t('save_failed', { msg: err.message }), 0);
      }
    };

    const cancelEdit = () => {
      editingRuleId = null;
      editDraft = null;
      if (isDefault) defaultValidationErr = null;
      else customValidationErr = null;
      renderRuleTable();
    };

    // Value control built first so keyboard Enter/Escape & live draft sync work seamlessly
    const valCtrl = buildValueControl(draft.field, draft.value, (v) => {
      draft.value = v;
    });
    if (valCtrl instanceof HTMLInputElement) {
      valCtrl.addEventListener('input', () => {
        draft.value = valCtrl.value;
      });
      valCtrl.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          void commitEdit();
        } else if (e.key === 'Escape') {
          cancelEdit();
        }
      });
    }

    const readLiveDraftValue = (targetField) => {
      const raw = valCtrl.value;
      const prevKind = getFieldKind(draft.field);
      const nextKind = getFieldKind(targetField);
      if (prevKind === nextKind) return coerceValueForField(targetField, raw);
      if (nextKind === 'text' && prevKind === 'num' && String(raw).trim() !== '') return String(raw).trim();
      if (nextKind === 'num' && prevKind === 'text' && String(raw).trim() !== '' && Number.isFinite(Number(raw))) {
        return Number(raw);
      }
      return coerceValueForField(targetField, FIELD_MAP.get(targetField)?.defaultVal ?? '');
    };

    // Field dropdown (preserves compatible value)
    const fieldSel = document.createElement('select');
    populateSelectOptions(fieldSel, getFieldOptions(), draft.field);
    fieldSel.addEventListener('change', () => {
      const nextField = fieldSel.value;
      const validOps = OPS_BY_KIND[getFieldKind(nextField)] || OPS_BY_KIND.text;
      draft.value = readLiveDraftValue(nextField);
      draft.field = nextField;
      draft.op = validOps.includes(draft.op) ? draft.op : validOps[0];
      renderRuleTable();
    });
    tdField.appendChild(fieldSel);

    // Logic / Op dropdown (ALWAYS preserves value)
    const opSel = document.createElement('select');
    populateSelectOptions(opSel, getOpOptions(draft.field), draft.op);
    opSel.addEventListener('change', () => {
      draft.value = readLiveDraftValue(draft.field);
      draft.op = opSel.value;
      if (draft.op === 'progressive' && draft.action === 'drop') {
        draft.action = 'demote';
        draft.weight = 78;
        renderRuleTable();
      }
    });
    tdOp.appendChild(opSel);

    tdVal.appendChild(valCtrl);

    // Action dropdown (preserves value)
    const actSel = document.createElement('select');
    populateSelectOptions(actSel, getActionOptions(), draft.action);
    actSel.addEventListener('change', () => {
      draft.value = readLiveDraftValue(draft.field);
      draft.action = actSel.value;
      if (draft.action === 'boost' && Number(draft.weight) <= 100) draft.weight = 150;
      if (draft.action === 'demote' && Number(draft.weight) >= 100) draft.weight = 60;
      if (draft.action === 'drop' || draft.action === 'pin') draft.weight = 100;
      renderRuleTable();
    });
    tdAct.appendChild(actSel);

    // Weight % input
    const wWrap = document.createElement('div');
    wWrap.className = 'weight-cell';
    const needsWeight = draft.action === 'boost' || draft.action === 'demote';
    if (needsWeight) {
      const wInput = document.createElement('input');
      wInput.type = 'number';
      wInput.min = '10';
      wInput.max = '300';
      wInput.step = '1';
      wInput.value = String(draft.weight ?? 100);
      wInput.addEventListener('input', () => {
        draft.weight = Number(wInput.value);
      });
      wInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void commitEdit();
        } else if (e.key === 'Escape') {
          cancelEdit();
        }
      });
      const unit = document.createElement('span');
      unit.className = 'weight-unit';
      unit.textContent = '%';
      wWrap.appendChild(wInput);
      wWrap.appendChild(unit);
    } else {
      const dash = document.createElement('span');
      dash.className = 'weight-unit';
      dash.textContent = '—';
      wWrap.appendChild(dash);
    }
    tdWeight.appendChild(wWrap);

    // Edit Mode Controls: Apply + Cancel (+ Reset for default rules)
    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'btn primary';
    applyBtn.textContent = t('btn_apply');
    applyBtn.addEventListener('click', () => void commitEdit());
    ctrlWrap.appendChild(applyBtn);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn';
    cancelBtn.textContent = t('btn_cancel');
    cancelBtn.addEventListener('click', cancelEdit);
    ctrlWrap.appendChild(cancelBtn);

    if (isDefault) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn';
      resetBtn.textContent = t('btn_reset_one');
      resetBtn.addEventListener('click', () => {
        const factory = DEFAULT_RULES_MAP.get(rule.id);
        editDraft = {
          field: factory.field,
          op: factory.op,
          value: factory.value,
          action: factory.action,
          weight: factory.weight ?? 100,
        };
        renderRuleTable();
        setStatus(t('msg_draft_reset'), 2000);
      });
      ctrlWrap.appendChild(resetBtn);
    }
  } else {
    // Clean View Mode
    tdField.textContent = t(FIELD_MAP.get(rule.field)?.labelKey || rule.field);
    tdOp.textContent = t(`op_${rule.op}`);
    tdVal.className = 'mono';
    tdVal.textContent = formatRuleDisplayValue(rule.field, rule.value);
    tdAct.textContent = t(`act_${rule.action}`);

    const needsWeight = rule.action === 'boost' || rule.action === 'demote';
    tdWeight.className = 'mono';
    tdWeight.textContent = needsWeight ? `${rule.weight ?? 100}%` : '—';

    // View Mode Controls: Edit + Reset (for defaults) / Delete (for custom)
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn';
    editBtn.textContent = t('btn_edit');
    editBtn.addEventListener('click', () => {
      editingRuleId = rule.id;
      editDraft = {
        field: rule.field,
        op: rule.op,
        value: rule.value,
        action: rule.action,
        weight: rule.weight ?? 100,
      };
      renderRuleTable();
    });
    ctrlWrap.appendChild(editBtn);

    if (isDefault) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn';
      resetBtn.textContent = t('btn_reset_one');
      resetBtn.disabled = !isRuleModifiedFromDefault(rule);
      resetBtn.addEventListener('click', async () => {
        const factory = structuredClone(DEFAULT_RULES_MAP.get(rule.id));
        const prev = structuredClone(activeProfile.rule_table);
        const next = prev.map((r) => (r.id === rule.id ? factory : r));
        activeProfile = { ...activeProfile, rule_table: next };
        renderRuleTable();
        try {
          await persistRuleTable(next, t('msg_defaults_restored'));
        } catch (err) {
          activeProfile = { ...activeProfile, rule_table: prev };
          renderRuleTable();
          setStatus(t('save_failed', { msg: err.message }), 0);
        }
      });
      ctrlWrap.appendChild(resetBtn);
    } else {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn';
      delBtn.textContent = t('btn_delete');
      delBtn.addEventListener('click', async () => {
        const prev = structuredClone(activeProfile.rule_table);
        const next = prev.filter((r) => r.id !== rule.id);
        if (editingRuleId === rule.id) {
          editingRuleId = null;
          editDraft = null;
        }
        activeProfile = { ...activeProfile, rule_table: next };
        renderRuleTable();
        try {
          await persistRuleTable(next, t('msg_rule_deleted'));
        } catch (err) {
          activeProfile = { ...activeProfile, rule_table: prev };
          renderRuleTable();
          setStatus(t('save_failed', { msg: err.message }), 0);
        }
      });
      ctrlWrap.appendChild(delBtn);
    }
  }

  tdCtrl.appendChild(ctrlWrap);

  tr.appendChild(tdOn);
  tr.appendChild(tdField);
  tr.appendChild(tdOp);
  tr.appendChild(tdVal);
  tr.appendChild(tdAct);
  tr.appendChild(tdWeight);
  tr.appendChild(tdCtrl);
  return tr;
}

function renderRuleTable() {
  const defTbody = $('default-rules-tbody');
  const custTbody = $('custom-rules-tbody');
  while (defTbody.firstChild) defTbody.removeChild(defTbody.firstChild);
  while (custTbody.firstChild) custTbody.removeChild(custTbody.firstChild);

  const table = Array.isArray(activeProfile?.rule_table) ? activeProfile.rule_table : [];
  const conflictsById = detectRuleConflicts(table);
  const conflictRuleCount = Object.keys(conflictsById).length;
  const conflictBadge = $('rule-conflict-badge');
  if (conflictBadge) {
    conflictBadge.hidden = conflictRuleCount === 0;
    conflictBadge.textContent = conflictRuleCount > 0 ? t('conflict_count', { count: conflictRuleCount }) : '';
  }

  const defaultRules = table.filter((r) => r.source === 'default');
  const allCustomRules = table.filter((r) => r.source !== 'default');

  const query = ($('rule-search')?.value || '').trim().toLowerCase();
  const actFilter = $('rule-action-filter')?.value || 'all';
  const filteredCustom = allCustomRules.filter((rule) => {
    if (actFilter !== 'all' && rule.action !== actFilter) return false;
    if (query) {
      const hay = `${rule.id} ${rule.field} ${t(FIELD_MAP.get(rule.field)?.labelKey || '')} ${rule.op} ${rule.value} ${rule.action}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  $('default-rules-heading').textContent = t('default_rules_title', { count: defaultRules.length });
  $('custom-rules-heading').textContent = t('custom_rules_title', { count: allCustomRules.length });
  $('custom-rules-empty').hidden = filteredCustom.length > 0;

  for (const rule of defaultRules) {
    defTbody.appendChild(buildRuleRow(rule, conflictsById[rule.id] || []));
  }
  for (const rule of filteredCustom) {
    custTbody.appendChild(buildRuleRow(rule, conflictsById[rule.id] || []));
  }
  refreshRuleNotes(conflictsById);
}

function updateWeightsTotalBadge() {
  const ids = ['w-views', 'w-velocity', 'w-engagement', 'w-recency', 'w-duration'];
  let sum = 0;
  for (const id of ids) {
    const n = Number($(id)?.value || 0);
    if (Number.isFinite(n) && n > 0) sum += n;
  }
  $('weights-total-badge').textContent = t('weights_total', { total: Math.round(sum) });
}

function populateSystemForm(profile) {
  if (!profile) return;
  $('scope-home').checked = Boolean(profile.scopes?.home);
  $('scope-watch').checked = Boolean(profile.scopes?.watch_next);
  $('scope-search').checked = Boolean(profile.scopes?.search);
  $('scope-subs').checked = Boolean(profile.scopes?.subscriptions);

  const rk = profile.ranking || {};
  $('rank-enabled').checked = rk.enabled !== false;
  $('rscope-home').checked = rk.scopes?.home !== false;
  $('rscope-watch').checked = rk.scopes?.watch_next !== false;
  $('rscope-search').checked = Boolean(rk.scopes?.search);
  $('rscope-subs').checked = Boolean(rk.scopes?.subscriptions);

  const w = rk.weights || {};
  $('w-views').value = String(w.views ?? 20);
  $('w-velocity').value = String(w.velocity ?? 30);
  $('w-engagement').value = String(w.engagement ?? 15);
  $('w-recency').value = String(w.recency ?? 25);
  $('w-duration').value = String(w.duration ?? 10);
  updateWeightsTotalBadge();

  const p = rk.params || {};
  $('p-half-life').value = String(p.half_life_hours ?? 72);
  $('p-mmr').value = String(p.mmr_lambda ?? 70);
  $('p-max-ch').value = String(p.max_consecutive_channel ?? 2);
  $('p-dur-min').value = String(p.duration_min_sec ?? 480);
  $('p-dur-max').value = String(p.duration_max_sec ?? 2700);

  $('history-enabled').checked = profile.history_cache?.enabled !== false;
  $('history-ttl').value = String(profile.history_cache?.ttl_hours ?? 168);
  $('scroll-floor-enabled').checked = profile.native_scroll?.enabled !== false;
  $('scroll-floor-min').value = String(profile.native_scroll?.min_visible_cards ?? 12);
  $('scroll-floor-max').value = String(profile.native_scroll?.max_auto_loads ?? 5);

  $('fb-enabled').checked = Boolean(profile.feedback?.enabled);
  $('fb-block').checked = profile.feedback?.on_block_channel !== false;
  $('fb-rules').checked = Boolean(profile.feedback?.on_filter_rules);
}

function validateAndCollectSystemProfile() {
  const numChecks = [
    ['w-views', 'w_views', 0, 100, false],
    ['w-velocity', 'w_velocity', 0, 100, false],
    ['w-engagement', 'w_engagement', 0, 100, false],
    ['w-recency', 'w_recency', 0, 100, false],
    ['w-duration', 'w_duration', 0, 100, false],
    ['p-half-life', 'param_half_life', 1, 720, false],
    ['p-mmr', 'param_mmr', 0, 100, false],
    ['p-max-ch', 'param_max_ch', 1, 10, true],
    ['p-dur-min', 'param_dur_min', 0, 14400, true],
    ['p-dur-max', 'param_dur_max', 60, 28800, true],
    ['history-ttl', 'history_ttl', 1, 720, true],
    ['scroll-floor-min', 'scroll_floor_min', 1, 60, true],
    ['scroll-floor-max', 'scroll_floor_max', 0, 20, true],
  ];

  /** @type {Record<string, number>} */
  const parsed = {};
  for (const [id, labelKey, min, max, isInt] of numChecks) {
    const el = $(id);
    el?.classList.remove('is-invalid');
    const raw = String(el?.value ?? '').trim();
    const num = Number(raw);
    if (raw === '' || !Number.isFinite(num) || (isInt && !Number.isInteger(num)) || num < min || num > max) {
      return {
        ok: false,
        el,
        message: t('err_sys_range', { label: t(labelKey), min, max }),
      };
    }
    parsed[id] = num;
  }

  const wSum =
    parsed['w-views'] +
    parsed['w-velocity'] +
    parsed['w-engagement'] +
    parsed['w-recency'] +
    parsed['w-duration'];
  if (wSum <= 0) {
    return { ok: false, el: $('w-views'), message: t('err_weights_zero_sum') };
  }

  if (parsed['p-dur-min'] >= parsed['p-dur-max']) {
    return { ok: false, el: $('p-dur-min'), message: t('err_dur_sweet_order') };
  }

  return {
    ok: true,
    profile: {
      ...activeProfile,
      scopes: {
        home: $('scope-home').checked,
        watch_next: $('scope-watch').checked,
        search: $('scope-search').checked,
        subscriptions: $('scope-subs').checked,
      },
      ranking: {
        enabled: $('rank-enabled').checked,
        scopes: {
          home: $('rscope-home').checked,
          watch_next: $('rscope-watch').checked,
          search: $('rscope-search').checked,
          subscriptions: $('rscope-subs').checked,
        },
        weights: {
          views: parsed['w-views'],
          velocity: parsed['w-velocity'],
          engagement: parsed['w-engagement'],
          recency: parsed['w-recency'],
          tags: 0,
          duration: parsed['w-duration'],
        },
        params: {
          half_life_hours: parsed['p-half-life'],
          mmr_lambda: parsed['p-mmr'],
          max_consecutive_channel: parsed['p-max-ch'],
          duration_min_sec: parsed['p-dur-min'],
          duration_max_sec: parsed['p-dur-max'],
          preferred_tags: {},
          bait_keywords: {},
        },
      },
      history_cache: {
        ...(activeProfile.history_cache || {}),
        enabled: $('history-enabled').checked,
        ttl_hours: parsed['history-ttl'],
      },
      native_scroll: {
        enabled: $('scroll-floor-enabled').checked,
        min_visible_cards: parsed['scroll-floor-min'],
        max_auto_loads: parsed['scroll-floor-max'],
      },
      feedback: {
        ...(activeProfile.feedback || {}),
        enabled: $('fb-enabled').checked,
        on_block_channel: $('fb-block').checked,
        on_filter_rules: $('fb-rules').checked,
      },
    },
  };
}

function scheduleSystemSave(immediate = false, successStatus = t('msg_saved')) {
  if (!activeProfile) return;
  updateWeightsTotalBadge();
  if (sysSaveTimer) clearTimeout(sysSaveTimer);
  const run = async () => {
    sysSaveTimer = 0;
    const noteEl = $('scoring-note');
    const validated = validateAndCollectSystemProfile();
    if (!validated.ok) {
      if (noteEl) {
        noteEl.textContent = `⚠ ${validated.message}`;
        noteEl.hidden = false;
      }
      // Never yank cursor focus during debounced mid-typing input; only focus on explicit change/commit
      markElementInvalid(validated.el, immediate);
      if (immediate) showToast(validated.message);
      setStatus(validated.message, 3000);
      return;
    }
    if (noteEl) {
      noteEl.textContent = '';
      noteEl.hidden = true;
    }
    try {
      await saveProfile(validated.profile, successStatus);
    } catch (err) {
      showToast(t('save_failed', { msg: err.message }));
      setStatus(t('save_failed', { msg: err.message }), 0);
    }
  };
  if (immediate) {
    void run();
  } else {
    sysSaveTimer = setTimeout(() => void run(), 450);
  }
}

function formatRuleCompact(rule) {
  const fieldLabel = t(FIELD_MAP.get(rule.field)?.labelKey || rule.field);
  const opLabel = t(`op_${rule.op}`);
  const valLabel =
    typeof rule.value === 'boolean'
      ? rule.value
        ? t('bool_true')
        : t('bool_false')
      : String(rule.value ?? '');
  return `${fieldLabel} ${opLabel} ${valLabel}`;
}

function resolveDebugAction(entry, ruleMap) {
  if (entry.outcome === 'duplicate') {
    return { label: t('dbg_act_dedup'), cls: 'warn' };
  }
  if (entry.outcome === 'rules' || entry.outcome === 'history') {
    return { label: t('act_drop'), cls: 'warn' };
  }
  if (entry.pinned) {
    return { label: t('act_pin'), cls: 'pin' };
  }
  if (typeof entry.rule_weight === 'number') {
    if (entry.rule_weight > 100.5) return { label: t('act_boost'), cls: 'pin' };
    if (entry.rule_weight < 99.5) return { label: t('act_demote'), cls: 'warn' };
  }
  const matched = Array.isArray(entry.matched_rules) ? entry.matched_rules : [];
  for (const id of matched) {
    const r = ruleMap.get(id);
    if (r?.action === 'boost') return { label: t('act_boost'), cls: 'pin' };
    if (r?.action === 'demote') return { label: t('act_demote'), cls: 'warn' };
  }
  return { label: t('dbg_act_keep'), cls: 'kept' };
}

function renderDebugEntries(entries, profileForRules = activeProfile) {
  const tbody = $('debug-list');
  const wrap = $('debug-table-wrap');
  while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
  const items = Array.isArray(entries) ? entries : [];
  if (wrap) wrap.hidden = items.length === 0;
  $('debug-empty').hidden = items.length > 0;

  const ruleMap = new Map(DEFAULT_RULES_MAP);
  const activeRules = Array.isArray(profileForRules?.rule_table) ? profileForRules.rule_table : [];
  for (const r of activeRules) {
    if (r?.id) ruleMap.set(r.id, r);
  }

  for (const entry of items) {
    const tr = document.createElement('tr');

    // 1. Rank & delta (#1 +4 / —)
    const tdRank = document.createElement('td');
    tdRank.className = 'debug-rank';
    if (typeof entry.rank === 'number') {
      const delta =
        typeof entry.rank_delta === 'number' && entry.rank_delta !== 0
          ? (entry.rank_delta > 0 ? ` +${entry.rank_delta}` : ` ${entry.rank_delta}`)
          : '';
      tdRank.textContent = `#${entry.rank}${delta}`;
    } else {
      tdRank.textContent = '—';
    }

    // 2. Video ID (independent monospace selectable key)
    const tdId = document.createElement('td');
    tdId.className = 'debug-id';
    const vid = String(entry.video_id || '');
    tdId.textContent = vid;
    tdId.title = vid;

    // 3. Title
    const tdTitle = document.createElement('td');
    tdTitle.className = 'debug-title';
    const titleText = String(entry.title || '');
    tdTitle.textContent = titleText;
    tdTitle.title = entry.detail ? `${titleText}\n${entry.detail}` : titleText;

    // 4. Action (mirrors Rule Table Action column)
    const tdAction = document.createElement('td');
    const act = resolveDebugAction(entry, ruleMap);
    const actBadge = document.createElement('span');
    actBadge.className = `debug-tag ${act.cls}`;
    actBadge.textContent = act.label;
    tdAction.appendChild(actBadge);

    // 5. Weight % / 100-pt Score (mirrors Rule Table Weight % & 100-pt scale)
    const tdScore = document.createElement('td');
    tdScore.className = `debug-score${entry.pinned ? ' pin' : ''}`;
    if (typeof entry.score === 'number') {
      const scoreInt = Math.round(entry.score);
      const rw = typeof entry.rule_weight === 'number' ? Math.round(entry.rule_weight) : 100;
      tdScore.textContent = rw !== 100 ? `${rw}% · ${scoreInt}` : `${scoreInt}`;
      const baseStr = typeof entry.base_score === 'number' ? `Base ${Math.round(entry.base_score)}` : '';
      tdScore.title = [baseStr, `Weight ${rw}%`, `Score ${scoreInt}`].filter(Boolean).join(' · ');
    } else {
      tdScore.textContent = '—';
    }

    // 6. Matched Rules (mirrors Rule Table Field + Logic + Value)
    const tdRules = document.createElement('td');
    tdRules.className = 'debug-rules';
    const matchedIds = Array.isArray(entry.matched_rules) ? entry.matched_rules : [];
    if (entry.outcome === 'duplicate') {
      tdRules.textContent = t('dbg_reason_dedup');
      tdRules.title = entry.detail || t('dbg_reason_dedup');
    } else if (matchedIds.length > 0) {
      const readable = matchedIds.map((id) => {
        const r = ruleMap.get(id);
        return r ? formatRuleCompact(r) : id;
      });
      tdRules.textContent = readable.join(' ; ');
      tdRules.title = `${readable.join('\n')}\n[${matchedIds.join(', ')}]${entry.detail ? `\n${entry.detail}` : ''}`;
    } else {
      tdRules.textContent = '—';
      if (entry.detail) tdRules.title = entry.detail;
    }

    tr.appendChild(tdRank);
    tr.appendChild(tdId);
    tr.appendChild(tdTitle);
    tr.appendChild(tdAction);
    tr.appendChild(tdScore);
    tr.appendChild(tdRules);
    tbody.appendChild(tr);
  }
}

function renderSummary(summary) {
  lastSummary = summary;
  const st = summary.stats || {};
  const total = st.total ?? 0;
  const kept = st.kept ?? 0;

  $('master-enabled').checked = Boolean(summary.enabled);
  $('enabled-label').textContent = summary.enabled ? t('enabled') : t('paused');
  $('scope-badge').textContent = summary.scope || 'idle';
  $('debug-stats-heading').textContent = t('debug_stats_title', { scope: summary.scope || 'idle' });

  $('dbg-stat-total').textContent = String(total);
  $('dbg-stat-kept').textContent = String(kept);
  $('dbg-stat-dedup').textContent = String(st.excluded_duplicate ?? 0);
  $('dbg-stat-cooldown').textContent = String(st.excluded_history ?? 0);
  $('dbg-stat-excluded').textContent = String(st.excluded_rules ?? 0);
  $('dbg-stat-refill').textContent = String(summary.batches_processed ?? 0);
  $('debug-retention').textContent = total > 0 ? t('retention', { pct: `${Math.round((kept / total) * 100)}%` }) : t('idle');

  renderDebugEntries(summary.debug_entries || [], activeProfile || summary.active_profile);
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
    renderSummary(summary);
  } catch {
    // Non-fatal background refresh.
  }
}

async function refresh(opts = {}) {
  const mySeq = ++refreshSeq;
  if (!opts.silent) setViewState('loading');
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

    activeProfile =
      (listRes.profiles || []).find((p) => p.id === listRes.active_profile_id) || summary.active_profile;
    if (editingRuleId && !(activeProfile?.rule_table || []).some((r) => r.id === editingRuleId)) {
      editingRuleId = null;
      editDraft = null;
    }
    renderSummary(summary);
    renderAddBarControls(Boolean(opts.silent));
    renderRuleTable();
    populateSystemForm(activeProfile);
    setViewState('data');
  } catch (err) {
    if (mySeq !== refreshSeq) return;
    setViewState('error', err?.message || t('unknown_error'));
  }
}

// Tab switching
for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => {
    const target = btn.getAttribute('data-tab');
    for (const b of document.querySelectorAll('.tab-btn')) {
      b.classList.toggle('active', b === btn);
    }
    $('tab-rules').hidden = target !== 'rules';
    $('tab-scoring').hidden = target !== 'scoring';
    $('tab-debug').hidden = target !== 'debug';
    if (target === 'debug') void refreshDebugSummaryOnly();
  });
}

// Add Rule row bindings (preserves input value when switching compatible fields)
$('add-field').addEventListener('change', () => renderAddBarControls(true));
$('add-action').addEventListener('change', () => syncAddWeightInput());

$('add-rule-btn').addEventListener('click', async () => {
  if (!activeProfile) return;
  const field = $('add-field').value;
  const op = $('add-op').value;
  const action = $('add-action').value;
  const valEl = $('add-value-ctrl');
  const rawVal = valEl ? valEl.value : '';
  const value =
    getFieldKind(field) === 'num'
      ? (String(rawVal).trim() === '' ? '' : Number(rawVal))
      : coerceValueForField(field, rawVal);
  const weight = action === 'boost' || action === 'demote' ? Number($('add-weight').value) : 100;

  const newRule = {
    id: `custom_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    enabled: true,
    source: 'custom',
    field,
    op,
    value,
    action,
    weight,
    soft: false,
  };

  const prev = structuredClone(activeProfile.rule_table || []);
  const check = validateRuleEntry(newRule, prev, null);
  if (!check.valid) {
    const msg = formatValidationError(check);
    customValidationErr = msg;
    refreshRuleNotes(detectRuleConflicts(prev));
    showToast(msg);
    setStatus(msg, 3000);
    if (check.fieldPart === 'value') markElementInvalid(valEl);
    else if (check.fieldPart === 'weight') markElementInvalid($('add-weight'));
    else if (check.fieldPart === 'op') markElementInvalid($('add-op'));
    return;
  }

  customValidationErr = null;
  const next = [...prev, newRule];
  activeProfile = { ...activeProfile, rule_table: next };
  renderRuleTable();
  if (valEl && getFieldKind(field) === 'text') valEl.value = '';

  const newConflicts = detectRuleConflicts(next)[newRule.id] || [];
  const statusMsg =
    newConflicts.length > 0
      ? `${t('msg_rule_added')} (${t(`conflict_${newConflicts[0].kind}`)})`
      : t('msg_rule_added');
  if (newConflicts.length > 0) {
    showToast(`⚠ ${t(`conflict_${newConflicts[0].kind}`)}`);
  }

  try {
    await persistRuleTable(next, statusMsg);
  } catch (err) {
    activeProfile = { ...activeProfile, rule_table: prev };
    renderRuleTable();
    showToast(t('save_failed', { msg: err.message }));
    setStatus(t('save_failed', { msg: err.message }), 0);
  }
});

$('toast-close-btn').addEventListener('click', () => {
  $('toast-notice').hidden = true;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = 0;
  }
});

$('reset-defaults-btn').addEventListener('click', async () => {
  if (!activeProfile) return;
  editingRuleId = null;
  editDraft = null;
  const prev = structuredClone(activeProfile.rule_table || []);
  const customOnly = prev.filter((r) => r.source !== 'default');
  const next = [...buildDefaultRuleTable(), ...customOnly];
  activeProfile = { ...activeProfile, rule_table: next };
  renderRuleTable();
  try {
    await persistRuleTable(next, t('msg_defaults_restored'));
  } catch (err) {
    activeProfile = { ...activeProfile, rule_table: prev };
    renderRuleTable();
    setStatus(t('save_failed', { msg: err.message }), 0);
  }
});

$('rule-search').addEventListener('input', () => renderRuleTable());
$('rule-action-filter').addEventListener('change', () => renderRuleTable());

// System / 100-pt Scoring controls
for (const el of document.querySelectorAll('[data-sys="true"]')) {
  const isSwitch = el instanceof HTMLInputElement && el.type === 'checkbox';
  el.addEventListener('change', () => scheduleSystemSave(isSwitch));
  if (!isSwitch) {
    el.addEventListener('input', () => {
      updateWeightsTotalBadge();
      scheduleSystemSave(false);
    });
  }
}

$('normalize-weights-btn').addEventListener('click', () => {
  const ids = ['w-views', 'w-velocity', 'w-engagement', 'w-recency', 'w-duration'];
  const vals = ids.map((id) => Math.max(0, Number($(id).value) || 0));
  const sum = vals.reduce((a, b) => a + b, 0);
  if (sum <= 0) {
    const defaults = [20, 30, 15, 25, 10];
    ids.forEach((id, i) => {
      $(id).value = String(defaults[i]);
    });
  } else {
    const scaled = vals.map((v) => Math.round((v / sum) * 100));
    const diff = 100 - scaled.reduce((a, b) => a + b, 0);
    const maxIdx = scaled.indexOf(Math.max(...scaled));
    scaled[maxIdx] = Math.max(0, scaled[maxIdx] + diff);
    ids.forEach((id, i) => {
      $(id).value = String(scaled[i]);
    });
  }
  updateWeightsTotalBadge();
  scheduleSystemSave(true, t('msg_weights_normalized'));
});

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
    suppressStorageSyncUntil = Date.now() + 800;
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
    suppressStorageSyncUntil = Date.now() + 800;
    await rpc('yt.profile.switchActive', { profile_id: e.target.value });
    await refresh({ silent: true });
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
    suppressStorageSyncUntil = Date.now() + 800;
    await rpc('yt.profile.upsert', { profile: created });
    await rpc('yt.profile.switchActive', { profile_id: id });
    await refresh({ silent: true });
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

void (async () => {
  await initI18n(/** @type {HTMLSelectElement | null} */ ($('lang-select')), () => {
    refreshThemeLabels(/** @type {HTMLSelectElement | null} */ ($('theme-select')));
    if (activeProfile) {
      renderAddBarControls();
      renderRuleTable();
      updateWeightsTotalBadge();
    }
    if (lastSummary) renderSummary(lastSummary);
  });
  await initTheme(/** @type {HTMLSelectElement | null} */ ($('theme-select')));
  await refresh();
})();
