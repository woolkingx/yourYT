/**
 * @fileoverview Tab 1: Unified Rule Base view (Default Dynamic Rules + Custom Static Rules).
 * Validates rows and conflict states strictly via `yt.profile.{validateRule, detectConflicts, getDefaults}`.
 */

import { t } from '../i18n.mjs';
import {
  FIELD_SPEC_MAP,
  FIELD_SPECS,
  RULE_ACTIONS,
  clearChildren,
  createEl,
  getOpsForUiField,
} from '../shared/ui-metadata.mjs';
import { rpc } from '../shared/ui-rpc.mjs';

/**
 * Create Tab 1 Rule Base controller.
 * @param {{
 *   getActiveProfile: () => Record<string, unknown> | null,
 *   saveProfile: (nextProfile: Record<string, unknown>) => Promise<void>,
 *   showNotice: (msg: string, isError?: boolean) => void,
 *   setStatus: (msg: string) => void
 * }} ctx
 */
export function createRulesView({ getActiveProfile, saveProfile, showNotice, setStatus }) {
  const $ = (id) => document.getElementById(id);

  /** @type {Set<string>} */
  const editingIds = new Set();
  /** @type {Map<string, Record<string, unknown>>} */
  const drafts = new Map();
  let defaultsSnapshot = [];

  async function ensureDefaults() {
    if (defaultsSnapshot.length > 0) return defaultsSnapshot;
    const res = await rpc('yt.profile.getDefaults', { scope: 'rule_table' });
    defaultsSnapshot = res.default_rules || [];
    return defaultsSnapshot;
  }

  function populateSelectOptions(sel, items, selectedVal) {
    clearChildren(sel);
    for (const item of items) {
      const opt = createEl('option', { value: item.value, textContent: item.label });
      if (item.value === selectedVal) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  function populateFieldSelect(sel, val) {
    populateSelectOptions(
      sel,
      FIELD_SPECS.map((s) => ({ value: s.field, label: t(s.labelKey) })),
      val,
    );
  }

  function populateOpSelect(sel, field, currentOp) {
    const ops = getOpsForUiField(field);
    const chosen = ops.includes(currentOp) ? currentOp : ops[0];
    populateSelectOptions(
      sel,
      ops.map((o) => ({ value: o, label: t(`op_${o}`) })),
      chosen,
    );
    return chosen;
  }

  function populateActionSelect(sel, currentAction) {
    const valid = RULE_ACTIONS.some((a) => a.action === currentAction) ? currentAction : 'drop';
    populateSelectOptions(
      sel,
      RULE_ACTIONS.map((a) => ({ value: a.action, label: t(a.labelKey) })),
      valid,
    );
    return valid;
  }

  function buildValueEditor(field, currentVal, onChange) {
    const spec = FIELD_SPEC_MAP.get(field) || { kind: 'text' };
    if (spec.kind === 'boolean') {
      const sel = createEl('select');
      const boolStr = String(currentVal === false ? false : true);
      populateSelectOptions(
        sel,
        [
          { value: 'true', label: 'true' },
          { value: 'false', label: 'false' },
        ],
        boolStr,
      );
      sel.addEventListener('change', () => onChange(sel.value === 'true'));
      return sel;
    }
    if (spec.kind === 'enum') {
      const sel = createEl('select');
      const opts = spec.options || [];
      const cur = opts.includes(String(currentVal)) ? String(currentVal) : opts[0];
      populateSelectOptions(
        sel,
        opts.map((o) => ({ value: o, label: o })),
        cur,
      );
      sel.addEventListener('change', () => onChange(sel.value));
      return sel;
    }
    if (spec.kind === 'number') {
      const inp = createEl('input', {
        type: 'number',
        min: spec.min ?? 0,
        max: spec.max ?? 1e12,
        step: field === 'age_hours' ? '0.5' : '1',
        value: typeof currentVal === 'number' && Number.isFinite(currentVal) ? String(currentVal) : '',
      });
      inp.addEventListener('input', () => {
        const v = inp.value === '' ? '' : Number(inp.value);
        onChange(v);
      });
      return inp;
    }
    const inp = createEl('input', {
      type: 'text',
      value: typeof currentVal === 'string' ? currentVal : currentVal === undefined ? '' : String(currentVal),
      placeholder: 'a|b|c',
    });
    inp.addEventListener('input', () => onChange(inp.value));
    return inp;
  }

  function formatRuleValueLabel(rule) {
    const spec = FIELD_SPEC_MAP.get(rule.field);
    if (spec?.kind === 'boolean') return rule.value ? 'true' : 'false';
    return String(rule.value ?? '');
  }

  function syncWeightInputState(weightInp, action) {
    if (action === 'drop') {
      weightInp.value = '100';
      weightInp.disabled = true;
    } else if (action === 'boost') {
      weightInp.disabled = false;
      const cur = Number(weightInp.value);
      if (!Number.isFinite(cur) || cur <= 100 || cur > 300) weightInp.value = '150';
      weightInp.min = '101';
      weightInp.max = '300';
    } else {
      weightInp.disabled = false;
      const cur = Number(weightInp.value);
      if (!Number.isFinite(cur) || cur < 10 || cur >= 100) weightInp.value = '70';
      weightInp.min = '10';
      weightInp.max = '99';
    }
  }

  // Add-rule row state
  const addDraft = {
    field: 'title',
    op: 'contains',
    value: '',
    action: 'drop',
    weight: 100,
  };

  function renderAddRowControls() {
    const fSel = $('add-field');
    const oSel = $('add-op');
    const aSel = $('add-action');
    const wInp = $('add-weight');
    const valWrap = $('add-value-wrap');
    if (!fSel || !oSel || !aSel || !wInp || !valWrap) return;

    populateFieldSelect(fSel, addDraft.field);
    addDraft.op = populateOpSelect(oSel, addDraft.field, addDraft.op);
    addDraft.action = populateActionSelect(aSel, addDraft.action);
    syncWeightInputState(wInp, addDraft.action);
    addDraft.weight = Number(wInp.value);

    clearChildren(valWrap);
    valWrap.appendChild(
      buildValueEditor(addDraft.field, addDraft.value, (nextVal) => {
        addDraft.value = nextVal;
      }),
    );
  }

  function renderRuleRow(rule, tbody, isDefaultSection) {
    const isEditing = editingIds.has(rule.id);
    const activeObj = isEditing ? drafts.get(rule.id) || { ...rule } : rule;
    if (isEditing && !drafts.has(rule.id)) drafts.set(rule.id, activeObj);

    const tr = createEl('tr', {
      className: `rule-row ${activeObj.enabled ? 'state-on' : 'state-off'}`,
    });

    // Col 1: Enable switch
    const sw = createEl('input', {
      type: 'checkbox',
      className: 'switch',
      checked: Boolean(activeObj.enabled),
    });
    sw.addEventListener('change', async () => {
      const profile = getActiveProfile();
      if (!profile) return;
      const nextTable = (profile.rule_table || []).map((r) =>
        r.id === rule.id ? { ...r, enabled: sw.checked } : r,
      );
      try {
        await saveProfile({ ...profile, rule_table: nextTable });
        setStatus(t('saved_instant_hint'));
      } catch (err) {
        sw.checked = !sw.checked;
        showNotice(err.message, true);
      }
    });
    tr.appendChild(createEl('td', {}, [sw]));

    if (!isEditing) {
      const fieldSpec = FIELD_SPEC_MAP.get(rule.field);
      tr.appendChild(createEl('td', { textContent: fieldSpec ? t(fieldSpec.labelKey) : rule.field }));
      tr.appendChild(createEl('td', { textContent: t(`op_${rule.op}`) }));
      tr.appendChild(createEl('td', { className: 'cell-mono', textContent: formatRuleValueLabel(rule) }));
      tr.appendChild(
        createEl('td', {}, [
          createEl('span', {
            className: `badge act-${rule.action}`,
            textContent: t(`act_${rule.action}`),
          }),
        ]),
      );
      tr.appendChild(
        createEl('td', {
          className: 'cell-mono',
          textContent: rule.action === 'drop' ? '—' : `${Math.round(rule.weight ?? 100)}%`,
        }),
      );

      const ctrlBtns = [];
      const editBtn = createEl('button', { type: 'button', className: 'btn', textContent: t('btn_edit') });
      editBtn.addEventListener('click', () => {
        editingIds.add(rule.id);
        drafts.set(rule.id, { ...rule });
        render();
      });
      ctrlBtns.push(editBtn);

      if (isDefaultSection) {
        const resetBtn = createEl('button', { type: 'button', className: 'btn', textContent: t('btn_reset_one') });
        resetBtn.addEventListener('click', async () => {
          try {
            const defs = await ensureDefaults();
            const defRule = defs.find((d) => d.id === rule.id);
            if (!defRule) return;
            const profile = getActiveProfile();
            if (!profile) return;
            const nextTable = (profile.rule_table || []).map((r) =>
              r.id === rule.id ? { ...defRule } : r,
            );
            await saveProfile({ ...profile, rule_table: nextTable });
            setStatus(t('saved_instant_hint'));
          } catch (err) {
            showNotice(err.message, true);
          }
        });
        ctrlBtns.push(resetBtn);
      } else {
        const delBtn = createEl('button', { type: 'button', className: 'btn danger', textContent: t('btn_delete') });
        delBtn.addEventListener('click', async () => {
          const profile = getActiveProfile();
          if (!profile) return;
          const nextTable = (profile.rule_table || []).filter((r) => r.id !== rule.id);
          try {
            await saveProfile({ ...profile, rule_table: nextTable });
            setStatus(t('saved_instant_hint'));
          } catch (err) {
            showNotice(err.message, true);
          }
        });
        ctrlBtns.push(delBtn);
      }

      tr.appendChild(createEl('td', { className: 'row-ctrl' }, ctrlBtns));
      tbody.appendChild(tr);
      return;
    }

    // Inline Edit Mode
    const draft = activeObj;
    const fSel = createEl('select');
    const oSel = createEl('select');
    const valTd = createEl('td');
    const aSel = createEl('select');
    const wInp = createEl('input', { type: 'number', step: '1', value: String(draft.weight ?? 100) });

    if (isDefaultSection) {
      fSel.disabled = true;
    }

    const rebuildValCell = () => {
      clearChildren(valTd);
      valTd.appendChild(
        buildValueEditor(draft.field, draft.value, (nv) => {
          draft.value = nv;
        }),
      );
    };

    populateFieldSelect(fSel, draft.field);
    draft.op = populateOpSelect(oSel, draft.field, draft.op);
    draft.action = populateActionSelect(aSel, draft.action);
    syncWeightInputState(wInp, draft.action);
    rebuildValCell();

    fSel.addEventListener('change', () => {
      const prevKind = FIELD_SPEC_MAP.get(draft.field)?.kind;
      draft.field = fSel.value;
      const spec = FIELD_SPEC_MAP.get(draft.field);
      const nextKind = spec?.kind;
      draft.op = populateOpSelect(oSel, draft.field, draft.op);
      if (prevKind !== nextKind || nextKind === 'enum') {
        draft.value =
          nextKind === 'boolean'
            ? true
            : nextKind === 'enum'
              ? spec?.options?.[0] ?? 'kept'
              : nextKind === 'number'
                ? 0
                : '';
      }
      rebuildValCell();
    });

    oSel.addEventListener('change', () => {
      // Preserve draft.value across compatible logic changes!
      draft.op = oSel.value;
    });

    aSel.addEventListener('change', () => {
      draft.action = aSel.value;
      syncWeightInputState(wInp, draft.action);
      draft.weight = Number(wInp.value);
    });

    wInp.addEventListener('input', () => {
      draft.weight = Number(wInp.value);
    });

    const applyBtn = createEl('button', { type: 'button', className: 'btn primary', textContent: t('btn_apply') });
    applyBtn.addEventListener('click', async () => {
      const profile = getActiveProfile();
      if (!profile) return;
      const table = profile.rule_table || [];
      try {
        const res = await rpc('yt.profile.validateRule', { rule: draft, rule_table: table });
        if (!res.valid) {
          showNotice(res.errors.map((e) => e.message).join(' | '), true);
          return;
        }
        if (res.warnings?.length > 0) {
          showNotice(res.warnings.map((w) => w.message).join(' | '), false);
        }
        const nextTable = table.map((r) => (r.id === rule.id ? res.normalized : r));
        await saveProfile({ ...profile, rule_table: nextTable });
        editingIds.delete(rule.id);
        drafts.delete(rule.id);
        setStatus(t('saved_instant_hint'));
      } catch (err) {
        showNotice(err.message, true);
      }
    });

    const cancelBtn = createEl('button', { type: 'button', className: 'btn', textContent: t('btn_cancel') });
    cancelBtn.addEventListener('click', () => {
      editingIds.delete(rule.id);
      drafts.delete(rule.id);
      render();
    });

    tr.appendChild(createEl('td', {}, [fSel]));
    tr.appendChild(createEl('td', {}, [oSel]));
    tr.appendChild(valTd);
    tr.appendChild(createEl('td', {}, [aSel]));
    tr.appendChild(createEl('td', {}, [createEl('div', { className: 'weight-cell' }, [wInp, createEl('span', { className: 'weight-unit', textContent: '%' })])]));
    tr.appendChild(createEl('td', { className: 'row-ctrl' }, [applyBtn, cancelBtn]));
    tbody.appendChild(tr);
  }

  async function refreshConflicts(ruleTable) {
    const badge = $('rule-conflict-badge');
    const note = $('default-rules-note');
    if (!badge || !note) return;
    try {
      const { conflicts } = await rpc('yt.profile.detectConflicts', { rule_table: ruleTable || [] });
      if (!conflicts || conflicts.length === 0) {
        badge.hidden = true;
        note.hidden = true;
      } else {
        badge.hidden = false;
        badge.textContent = `${conflicts.length} conflict(s)`;
        note.hidden = false;
        note.textContent = conflicts.map((c) => c.message).join(' ; ');
      }
    } catch {
      badge.hidden = true;
      note.hidden = true;
    }
  }

  function render() {
    const profile = getActiveProfile();
    if (!profile) return;
    const allRules = Array.isArray(profile.rule_table) ? profile.rule_table : [];
    const defRules = allRules.filter((r) => r && r.source === 'default');
    const customRules = allRules.filter((r) => r && r.source !== 'default');

    $('default-rules-heading').textContent = t('default_rules_title', { count: defRules.length });
    $('custom-rules-heading').textContent = t('custom_rules_title', { count: customRules.length });

    const defTbody = $('default-rules-tbody');
    clearChildren(defTbody);
    for (const r of defRules) renderRuleRow(r, defTbody, true);

    const search = ($('rule-search')?.value || '').trim().toLowerCase();
    const actFilter = $('rule-action-filter')?.value || 'all';
    const filteredCustom = customRules.filter((r) => {
      if (actFilter !== 'all' && r.action !== actFilter) return false;
      if (search) {
        const hay = `${r.id} ${r.field} ${r.value}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const customTbody = $('custom-rules-tbody');
    clearChildren(customTbody);
    for (const r of filteredCustom) renderRuleRow(r, customTbody, false);
    $('custom-rules-empty').hidden = filteredCustom.length > 0;

    void refreshConflicts(allRules);
  }

  function bindEvents() {
    renderAddRowControls();

    $('add-field')?.addEventListener('change', (e) => {
      const prevKind = FIELD_SPEC_MAP.get(addDraft.field)?.kind;
      addDraft.field = /** @type {HTMLSelectElement} */ (e.target).value;
      const spec = FIELD_SPEC_MAP.get(addDraft.field);
      const nextKind = spec?.kind;
      if (prevKind !== nextKind || nextKind === 'enum') {
        addDraft.value =
          nextKind === 'boolean'
            ? true
            : nextKind === 'enum'
              ? spec?.options?.[0] ?? 'kept'
              : nextKind === 'number'
                ? 0
                : '';
      }
      renderAddRowControls();
    });

    $('add-op')?.addEventListener('change', (e) => {
      // Never wipe addDraft.value when operator changes!
      addDraft.op = /** @type {HTMLSelectElement} */ (e.target).value;
    });

    $('add-action')?.addEventListener('change', (e) => {
      addDraft.action = /** @type {HTMLSelectElement} */ (e.target).value;
      syncWeightInputState($('add-weight'), addDraft.action);
      addDraft.weight = Number($('add-weight').value);
    });

    $('add-weight')?.addEventListener('input', (e) => {
      addDraft.weight = Number(/** @type {HTMLInputElement} */ (e.target).value);
    });

    $('add-rule-btn')?.addEventListener('click', async () => {
      const profile = getActiveProfile();
      if (!profile) return;
      const newRule = {
        id: `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        enabled: true,
        source: 'custom',
        field: addDraft.field,
        op: addDraft.op,
        value: addDraft.value,
        action: addDraft.action,
        weight: addDraft.action === 'drop' ? 100 : Number($('add-weight').value || 100),
      };
      try {
        const res = await rpc('yt.profile.validateRule', {
          rule: newRule,
          rule_table: profile.rule_table || [],
        });
        if (!res.valid) {
          showNotice(res.errors.map((e) => e.message).join(' | '), true);
          return;
        }
        if (res.warnings?.length > 0) {
          showNotice(res.warnings.map((w) => w.message).join(' | '), false);
        }
        const nextTable = [...(profile.rule_table || []), res.normalized];
        await saveProfile({ ...profile, rule_table: nextTable });
        addDraft.value =
          FIELD_SPEC_MAP.get(addDraft.field)?.kind === 'boolean'
            ? true
            : FIELD_SPEC_MAP.get(addDraft.field)?.kind === 'enum'
              ? FIELD_SPEC_MAP.get(addDraft.field)?.options?.[0] ?? 'kept'
              : '';
        renderAddRowControls();
        setStatus(t('saved_instant_hint'));
      } catch (err) {
        showNotice(err.message, true);
      }
    });

    $('reset-defaults-btn')?.addEventListener('click', async () => {
      const profile = getActiveProfile();
      if (!profile) return;
      try {
        const defs = await ensureDefaults();
        const customRules = (profile.rule_table || []).filter((r) => r && r.source !== 'default');
        await saveProfile({ ...profile, rule_table: [...defs, ...customRules] });
        editingIds.clear();
        drafts.clear();
        setStatus(t('saved_instant_hint'));
      } catch (err) {
        showNotice(err.message, true);
      }
    });

    $('rule-search')?.addEventListener('input', () => render());
    $('rule-action-filter')?.addEventListener('change', () => render());
  }

  return {
    bindEvents,
    render,
    refreshLabels: () => {
      renderAddRowControls();
      render();
    },
    clearEditing: () => {
      editingIds.clear();
      drafts.clear();
    },
  };
}
