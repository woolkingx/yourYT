/**
 * @fileoverview `yt.profile` domain object (`class YtProfile`).
 * Owns multi-profile state (`#cachedState`), mutation serialization (`#mutationQueue`),
 * strict Draft-07 validation, unified rule validation & conflict detection, and legacy import migration.
 */

import { applySchemaDefaults, validateSchema } from '../../core/schema-validator.mjs';
import {
  ALL_RULE_FIELDS,
  BOOLEAN_FIELDS,
  ENUM_STRING_FIELDS,
  NUMERIC_FIELD_BOUNDS,
  TEXT_FIELDS,
  buildDefaultProfile,
  buildDynamicDefaultRules,
  buildStarterCustomRules,
  getAllowedOpsForField,
} from './defaults.mjs';
import { migrateLegacyProfile, needsLegacyMigration } from './legacy-migrator.mjs';

const VALID_ACTIONS = new Set(['drop', 'boost', 'demote']);

/**
 * Validate and normalize a single rule entry cleanly against the 3-action rule model.
 * @param {Record<string, unknown>} rawRule
 * @param {Record<string, unknown>[]} [existingTable]
 */
export function validateRuleEntry(rawRule, existingTable = []) {
  /** @type {{ field: string, code: string, message: string }[]} */
  const errors = [];
  /** @type {{ code: string, message: string, rule_id?: string }[]} */
  const warnings = [];

  if (!rawRule || typeof rawRule !== 'object') {
    errors.push({ field: 'rule', code: 'INVALID_OBJECT', message: 'Rule must be an object' });
    return { valid: false, errors, warnings };
  }

  const id = typeof rawRule.id === 'string' && rawRule.id.trim() ? rawRule.id.trim() : '';
  if (!id) {
    errors.push({ field: 'id', code: 'REQUIRED', message: 'Rule ID is required' });
  }

  const field = typeof rawRule.field === 'string' ? rawRule.field.trim() : '';
  if (!ALL_RULE_FIELDS.includes(field)) {
    errors.push({ field: 'field', code: 'INVALID_FIELD', message: `Unsupported rule field "${field}"` });
  }

  const allowedOps = getAllowedOpsForField(field);
  const op = typeof rawRule.op === 'string' ? rawRule.op.trim() : '';
  if (allowedOps.length > 0 && !allowedOps.includes(op)) {
    errors.push({ field: 'op', code: 'INVALID_OP', message: `Operator "${op}" is not allowed for "${field}"` });
  }

  const action = typeof rawRule.action === 'string' ? rawRule.action.trim() : '';
  if (!VALID_ACTIONS.has(action)) {
    errors.push({
      field: 'action',
      code: 'INVALID_ACTION',
      message: `Action must be one of drop, boost, demote (got "${action}")`,
    });
  }

  let weight = rawRule.weight === undefined ? 100 : Number(rawRule.weight);
  if (action === 'drop') {
    weight = 100;
  } else if (action === 'boost') {
    if (!Number.isFinite(weight) || weight < 101 || weight > 300) {
      errors.push({ field: 'weight', code: 'RANGE', message: 'Boost weight must be between 101 and 300 (%)' });
    }
  } else if (action === 'demote') {
    if (!Number.isFinite(weight) || weight < 10 || weight > 99) {
      errors.push({ field: 'weight', code: 'RANGE', message: 'Demote weight must be between 10 and 99 (%)' });
    }
  }

  let value = rawRule.value;
  if (BOOLEAN_FIELDS.has(field)) {
    if (typeof value === 'string') {
      if (value === 'true') value = true;
      else if (value === 'false') value = false;
    }
    if (typeof value !== 'boolean') {
      errors.push({ field: 'value', code: 'TYPE', message: `Boolean value required for "${field}"` });
    }
  } else if (ENUM_STRING_FIELDS[field]) {
    const str = typeof value === 'string' ? value.trim() : '';
    if (!ENUM_STRING_FIELDS[field].includes(str)) {
      errors.push({
        field: 'value',
        code: 'ENUM',
        message: `"${field}" value must be one of: ${ENUM_STRING_FIELDS[field].join(', ')}`,
      });
    } else {
      value = str;
    }
  } else if (NUMERIC_FIELD_BOUNDS[field]) {
    const bounds = NUMERIC_FIELD_BOUNDS[field];
    const num = Number(value);
    if (value === '' || value === null || value === undefined || !Number.isFinite(num)) {
      errors.push({ field: 'value', code: 'TYPE', message: `Numeric value required for "${field}"` });
    } else if (num < bounds.min || num > bounds.max) {
      errors.push({
        field: 'value',
        code: 'RANGE',
        message: `"${field}" value must be between ${bounds.min} and ${bounds.max}`,
      });
    } else {
      value = num;
    }
  } else if (TEXT_FIELDS.has(field)) {
    const str = typeof value === 'string' ? value.trim() : '';
    if (!str) {
      errors.push({ field: 'value', code: 'REQUIRED', message: 'Text rule value cannot be empty' });
    } else if (op === 'regex') {
      try {
        new RegExp(str, 'i');
      } catch {
        errors.push({ field: 'value', code: 'INVALID_REGEX', message: 'Invalid regular expression syntax' });
      }
      value = str;
    } else {
      const terms = str.split('|').map((s) => s.trim());
      if (terms.some((t) => !t)) {
        errors.push({ field: 'value', code: 'EMPTY_TERM', message: 'Pipe-separated terms cannot contain empty entries' });
      }
      if (field === 'video_id' && terms.some((t) => /\s/.test(t))) {
        errors.push({
          field: 'value',
          code: 'INVALID_VIDEO_ID',
          message: 'Video ID patterns cannot contain whitespace',
        });
      }
      value = terms.filter(Boolean).join('|');
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, warnings };
  }

  const normalized = {
    id,
    enabled: Boolean(rawRule.enabled ?? true),
    source: rawRule.source === 'default' ? 'default' : 'custom',
    field,
    op,
    value,
    action,
    weight,
  };

  if (Array.isArray(existingTable) && existingTable.length > 0) {
    const withoutSelf = existingTable.filter((r) => r && r.id !== normalized.id);
    const conflicts = detectRuleTableConflicts([...withoutSelf, normalized]);
    for (const c of conflicts) {
      if (Array.isArray(c.rule_ids) && c.rule_ids.includes(normalized.id)) {
        if (c.severity === 'error') {
          errors.push({ field: 'value', code: c.code, message: c.message });
        } else {
          warnings.push({ code: c.code, message: c.message, rule_id: normalized.id });
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    ...(errors.length === 0 ? { normalized } : {}),
    errors,
    warnings,
  };
}

/**
 * Detect duplicates, contradictions, and conflicting actions across a `rule_table[]`.
 * @param {Record<string, unknown>[]} ruleTable
 * @returns {{ severity: 'error' | 'warning', code: string, message: string, rule_ids: string[] }[]}
 */
export function detectRuleTableConflicts(ruleTable) {
  /** @type {{ severity: 'error' | 'warning', code: string, message: string, rule_ids: string[] }[]} */
  const conflicts = [];
  const rows = (Array.isArray(ruleTable) ? ruleTable : []).filter((r) => r && r.enabled !== false);
  const seenIds = new Set();

  for (let i = 0; i < rows.length; i += 1) {
    const a = rows[i];
    if (seenIds.has(a.id)) {
      conflicts.push({
        severity: 'error',
        code: 'DUPLICATE_ID',
        message: `Duplicate rule ID "${a.id}"`,
        rule_ids: [a.id],
      });
    }
    seenIds.add(a.id);

    for (let j = i + 1; j < rows.length; j += 1) {
      const b = rows[j];
      if (a.field !== b.field) continue;

      const valA = String(a.value).trim().toLowerCase();
      const valB = String(b.value).trim().toLowerCase();

      if (a.op === b.op && valA === valB) {
        if (a.action !== b.action) {
          conflicts.push({
            severity: 'error',
            code: 'ACTION_CONFLICT',
            message: `Rules "${a.id}" and "${b.id}" match identical condition (${a.field} ${a.op} ${a.value}) with conflicting actions (${a.action} vs ${b.action})`,
            rule_ids: [a.id, b.id],
          });
        } else {
          conflicts.push({
            severity: 'warning',
            code: 'DUPLICATE_CONDITION',
            message: `Rules "${a.id}" and "${b.id}" duplicate (${a.field} ${a.op} ${a.value})`,
            rule_ids: [a.id, b.id],
          });
        }
      }

      if (
        valA === valB &&
        ((a.op === 'is' && b.op === 'is_not') ||
          (a.op === 'is_not' && b.op === 'is') ||
          (a.op === 'contains' && b.op === 'not_contains') ||
          (a.op === 'not_contains' && b.op === 'contains')) &&
        a.action === b.action
      ) {
        conflicts.push({
          severity: 'warning',
          code: 'COMPLEMENTARY_RULES',
          message: `Rules "${a.id}" and "${b.id}" have inverse operators on the same term "${a.value}" with action "${a.action}"`,
          rule_ids: [a.id, b.id],
        });
      }
    }
  }

  return conflicts;
}

/**
 * Stateful `yt.profile` domain class encapsulating profile cache, serialization queue,
 * and schema-bound validation.
 */
export class YtProfile {
  /** @type {{ loadAll: () => Promise<{ active_profile_id?: string, profiles?: Record<string, unknown>[] }>, saveAll: (s: { active_profile_id: string, profiles: Record<string, unknown>[] }) => Promise<void> }} */
  #storagePort;
  /** @type {Map<string, Record<string, unknown>>} */
  #schemaMap;
  /** @type {{ active_profile_id: string, profiles: Record<string, unknown>[] }} */
  #cachedState = {
    active_profile_id: 'default',
    profiles: [buildDefaultProfile('default', 'Default')],
  };
  /** @type {Promise<unknown>} */
  #mutationQueue = Promise.resolve();

  /**
   * @param {{
   *   storagePort: {
   *     loadAll: () => Promise<{ active_profile_id?: string, profiles?: Record<string, unknown>[] }>,
   *     saveAll: (state: { active_profile_id: string, profiles: Record<string, unknown>[] }) => Promise<void>
   *   },
   *   schemaMap: Map<string, Record<string, unknown>>
   * }} deps
   */
  constructor({ storagePort, schemaMap }) {
    if (!storagePort || typeof storagePort.loadAll !== 'function' || typeof storagePort.saveAll !== 'function') {
      throw new Error('YtProfile requires storagePort with loadAll and saveAll');
    }
    this.#storagePort = storagePort;
    this.#schemaMap = schemaMap;
  }

  #serializeMutation(fn) {
    const next = this.#mutationQueue.then(fn, fn);
    this.#mutationQueue = next.catch(() => {});
    return next;
  }

  #setCachedState(state) {
    this.#cachedState = state;
    return state;
  }

  #validateStrictProfile(raw) {
    const profileSchema = this.#schemaMap?.get('filter-profile.schema.json');
    const clean = profileSchema ? applySchemaDefaults(profileSchema, raw, this.#schemaMap, profileSchema) : raw;
    if (profileSchema) {
      const check = validateSchema(profileSchema, clean, this.#schemaMap, profileSchema);
      if (!check.valid) {
        const detail = check.errors.map((e) => `${e.path}: ${e.message}`).join('; ');
        throw new Error(`Invalid FilterProfile schema: ${detail}`);
      }
    }
    const ruleIds = new Set();
    for (let i = 0; i < (clean.rule_table || []).length; i += 1) {
      const r = clean.rule_table[i];
      if (ruleIds.has(r.id)) {
        throw new Error(`Duplicate rule ID "${r.id}" in rule_table`);
      }
      ruleIds.add(r.id);
      const res = validateRuleEntry(r, []);
      if (!res.valid) {
        throw new Error(`Invalid rule "${r.id}": ${res.errors.map((e) => e.message).join('; ')}`);
      }
      clean.rule_table[i] = res.normalized;
    }
    const conflicts = detectRuleTableConflicts(clean.rule_table || []).filter((c) => c.severity === 'error');
    if (conflicts.length > 0) {
      throw new Error(conflicts[0].message);
    }
    return clean;
  }

  async #loadNormalizedState() {
    const stored = await this.#storagePort.loadAll();
    const rawList = Array.isArray(stored?.profiles) ? stored.profiles : [];
    let mutated = false;
    /** @type {Record<string, unknown>[]} */
    const profiles = [];
    const seenIds = new Set();

    for (const raw of rawList) {
      const migrated = needsLegacyMigration(raw) ? migrateLegacyProfile(raw) : raw;
      if (migrated !== raw) mutated = true;
      try {
        const clean = this.#validateStrictProfile(migrated);
        if (!seenIds.has(clean.id)) {
          seenIds.add(clean.id);
          profiles.push(clean);
        } else {
          mutated = true;
        }
      } catch {
        mutated = true;
      }
    }

    if (profiles.length === 0) {
      profiles.push(buildDefaultProfile('default', 'Default'));
      mutated = true;
    }

    const activeId =
      typeof stored?.active_profile_id === 'string' && profiles.some((p) => p.id === stored.active_profile_id)
        ? stored.active_profile_id
        : profiles[0].id;
    if (activeId !== stored?.active_profile_id) mutated = true;

    if (mutated) {
      await this.#storagePort.saveAll({ active_profile_id: activeId, profiles });
    }
    return this.#setCachedState({ active_profile_id: activeId, profiles });
  }

  /**
   * Synchronous read accessor returning the hydrated active profile state owned by `YtProfile`.
   */
  getActiveStateSnapshot() {
    const active =
      this.#cachedState.profiles.find((p) => p.id === this.#cachedState.active_profile_id) ||
      this.#cachedState.profiles[0] ||
      buildDefaultProfile('default', 'Default');
    return {
      active_profile_id: active.id || this.#cachedState.active_profile_id || 'default',
      active_profile: active,
    };
  }

  list() {
    return this.#serializeMutation(() => this.#loadNormalizedState());
  }

  switchActive({ profile_id }) {
    return this.#serializeMutation(async () => {
      const state = await this.#loadNormalizedState();
      const target = state.profiles.find((p) => p.id === profile_id);
      if (!target) {
        throw new Error(`Unknown profile_id "${profile_id}"`);
      }
      const nextState = { active_profile_id: target.id, profiles: state.profiles };
      if (state.active_profile_id !== target.id) {
        await this.#storagePort.saveAll(nextState);
      }
      this.#setCachedState(nextState);
      return { active_profile_id: target.id, active_profile: target };
    });
  }

  upsert({ profile }) {
    return this.#serializeMutation(async () => {
      const clean = this.#validateStrictProfile(profile);
      const state = await this.#loadNormalizedState();
      const idx = state.profiles.findIndex((p) => p.id === clean.id);
      const nextProfiles = [...state.profiles];
      if (idx >= 0) {
        nextProfiles[idx] = clean;
      } else {
        nextProfiles.push(clean);
      }
      const nextActiveId = state.active_profile_id || clean.id;
      const nextState = { active_profile_id: nextActiveId, profiles: nextProfiles };
      await this.#storagePort.saveAll(nextState);
      this.#setCachedState(nextState);
      return { active_profile_id: nextActiveId, profile: clean };
    });
  }

  exportImport({ op, data }) {
    if (op === 'export') {
      return this.#serializeMutation(() => this.#loadNormalizedState());
    }
    if (op === 'import') {
      return this.#serializeMutation(async () => {
        const incoming = Array.isArray(data?.profiles) ? data.profiles : [];
        if (incoming.length === 0) {
          throw new Error('Import requires at least one FilterProfile');
        }
        const cleaned = incoming.map((p) => this.#validateStrictProfile(p));
        const activeId =
          typeof data?.active_profile_id === 'string' && cleaned.some((p) => p.id === data.active_profile_id)
            ? data.active_profile_id
            : cleaned[0].id;
        const nextState = { active_profile_id: activeId, profiles: cleaned };
        await this.#storagePort.saveAll(nextState);
        return this.#setCachedState(nextState);
      });
    }
    throw new Error(`Unsupported exportImport op: ${op}`);
  }

  legacyImport({ raw_profiles, active_profile_id, activate = true }) {
    return this.#serializeMutation(async () => {
      const rawList = Array.isArray(raw_profiles) ? raw_profiles : [];
      if (rawList.length === 0) {
        throw new Error('legacyImport requires at least one profile');
      }
      const state = await this.#loadNormalizedState();
      const nextProfiles = [...state.profiles];
      let migratedCount = 0;

      const legacySchema = this.#schemaMap?.get('legacy-profile.schema.json');
      for (const raw of rawList) {
        if (legacySchema) {
          const legCheck = validateSchema(legacySchema, raw, this.#schemaMap, legacySchema);
          if (!legCheck.valid) {
            throw new Error(`Invalid legacy profile: ${legCheck.errors.map((e) => e.message).join('; ')}`);
          }
        }
        const migrated = migrateLegacyProfile(raw);
        const clean = this.#validateStrictProfile(migrated);
        const idx = nextProfiles.findIndex((p) => p.id === clean.id);
        if (idx >= 0) nextProfiles[idx] = clean;
        else nextProfiles.push(clean);
        migratedCount += 1;
      }

      let nextActive = state.active_profile_id;
      if (activate) {
        if (active_profile_id && nextProfiles.some((p) => p.id === active_profile_id)) {
          nextActive = active_profile_id;
        } else {
          const lastMigratedId = migrateLegacyProfile(rawList[0]).id;
          if (nextProfiles.some((p) => p.id === lastMigratedId)) nextActive = lastMigratedId;
        }
      }

      const nextState = { active_profile_id: nextActive, profiles: nextProfiles };
      await this.#storagePort.saveAll(nextState);
      this.#setCachedState(nextState);
      return {
        active_profile_id: nextActive,
        migrated_count: migratedCount,
        profiles: nextProfiles,
      };
    });
  }

  async validateRule({ rule, rule_table = [] }) {
    return validateRuleEntry(rule, rule_table);
  }

  async detectConflicts({ rule_table }) {
    return { conflicts: detectRuleTableConflicts(rule_table) };
  }

  async getDefaults() {
    return {
      default_rules: buildDynamicDefaultRules(),
      starter_custom_rules: buildStarterCustomRules(),
      default_profile: buildDefaultProfile('default', 'Default'),
    };
  }
}

/**
 * Factory helper preserving `createYtProfile` compatibility.
 * @param {ConstructorParameters<typeof YtProfile>[0]} deps
 */
export function createYtProfile(deps) {
  return new YtProfile(deps);
}
