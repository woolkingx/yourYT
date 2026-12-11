import { applySchemaDefaults, validateSchema } from '../core/schema-validator.mjs';
import { createRpcErrorObject, RPC2_ERROR_CODES } from '../core/rpc2.mjs';

const SLASH_REGEX_RE = /^\/(.+)\/([dgimsuvy]*)$/;

/**
 * Canonical seeded dynamic default rules for the unified `rule_table[]` (100-point = 100% scale).
 * Contains strictly dynamic gates (card flags, progress/history thresholds, batch spam audit);
 * static text/keyword examples belong in `source: 'custom'` (`buildInitialCustomRuleExamples`).
 * Every default rule is editable, toggleable, and restorable by the user.
 * @returns {Array<Record<string, any>>}
 */
export function buildDefaultRuleTable() {
  return [
    { id: 'default_hide_shorts', enabled: true, source: 'default', field: 'is_short', op: 'is', value: true, action: 'drop', weight: 100, soft: false },
    { id: 'default_hide_ads', enabled: true, source: 'default', field: 'is_ad', op: 'is', value: true, action: 'drop', weight: 100, soft: false },
    { id: 'default_hide_mix', enabled: true, source: 'default', field: 'is_mix', op: 'is', value: true, action: 'drop', weight: 100, soft: false },
    { id: 'default_hide_members', enabled: true, source: 'default', field: 'is_members_only', op: 'is', value: true, action: 'drop', weight: 100, soft: false },
    { id: 'default_hide_live', enabled: false, source: 'default', field: 'is_live', op: 'is', value: true, action: 'drop', weight: 100, soft: false },
    { id: 'default_max_watched', enabled: true, source: 'default', field: 'watched_percent', op: 'gt', value: 80, action: 'drop', weight: 100, soft: false },
    { id: 'default_exclude_picked', enabled: true, source: 'default', field: 'history.picked', op: 'is', value: true, action: 'drop', weight: 100, soft: false },
    { id: 'default_history_fatigue', enabled: true, source: 'default', field: 'history.loaded', op: 'progressive', value: 1, action: 'demote', weight: 78, soft: true },
    { id: 'default_history_max_drop', enabled: true, source: 'default', field: 'history.loaded', op: 'gte', value: 3, action: 'drop', weight: 100, soft: true },
    { id: 'default_spam_risk_drop', enabled: true, source: 'default', field: 'spam.risk', op: 'gte', value: 65, action: 'drop', weight: 100, soft: true },
    { id: 'default_spam_cluster_demote', enabled: true, source: 'default', field: 'spam.cluster_size', op: 'gte', value: 3, action: 'demote', weight: 45, soft: true },
  ];
}

/**
 * Initial static keyword examples seeded into Custom Rules (`source: 'custom'`) on fresh profiles.
 * Users can freely edit, toggle, or delete them; Reset Defaults never restores deleted custom examples.
 * @returns {Array<Record<string, any>>}
 */
export function buildInitialCustomRuleExamples() {
  return [
    { id: 'example_bait_high', enabled: true, source: 'custom', field: 'title', op: 'contains', value: "不看後悔|YOU WON'T BELIEVE", action: 'demote', weight: 50, soft: true },
    { id: 'example_bait_mid', enabled: true, source: 'custom', field: 'title', op: 'contains', value: '震驚|驚呆|SHOCKING', action: 'demote', weight: 55, soft: true },
    { id: 'example_bait_mild', enabled: true, source: 'custom', field: 'title', op: 'contains', value: '內幕|真相|必看|MUST WATCH', action: 'demote', weight: 80, soft: true },
  ];
}

/**
 * Convert a legacy `block_patterns` string (`[title:|channel:](kw|/regex/)`) into a unified rule entry.
 * @param {string} raw
 * @param {number} idx
 * @returns {Record<string, any> | null}
 */
function legacyPatternToRule(raw, idx) {
  let field = 'any';
  let body = String(raw || '').trim();
  if (!body) return null;
  if (body.startsWith('title:')) {
    field = 'title';
    body = body.slice('title:'.length).trim();
  } else if (body.startsWith('channel:')) {
    field = 'channel';
    body = body.slice('channel:'.length).trim();
  }
  if (!body) return null;
  const rx = SLASH_REGEX_RE.exec(body);
  if (rx) {
    const flags = rx[2] || '';
    const value = flags && flags !== 'i' ? `/${rx[1]}/${flags}` : rx[1];
    return {
      id: `migrated_pat_${idx}`,
      enabled: true,
      source: 'custom',
      field,
      op: 'regex',
      value,
      action: 'drop',
      weight: 100,
      soft: false,
    };
  }
  return {
    id: `migrated_pat_${idx}`,
    enabled: true,
    source: 'custom',
    field,
    op: 'contains',
    value: body,
    action: 'drop',
    weight: 100,
    soft: false,
  };
}

/**
 * Synthesize an initial `rule_table[]` from legacy `rules` + `history_cache` fields.
 * @param {Record<string, any>} copy
 * @returns {Array<Record<string, any>>}
 */
function synthesizeRuleTableFromLegacy(copy) {
  const defaults = buildDefaultRuleTable();
  const byId = new Map(defaults.map((r) => [r.id, r]));
  const legacyRules = copy.rules && typeof copy.rules === 'object' ? copy.rules : {};
  const legacyHist = copy.history_cache && typeof copy.history_cache === 'object' ? copy.history_cache : {};

  if (typeof legacyRules.hide_shorts === 'boolean') byId.get('default_hide_shorts').enabled = legacyRules.hide_shorts;
  if (typeof legacyRules.hide_ads === 'boolean') byId.get('default_hide_ads').enabled = legacyRules.hide_ads;
  if (typeof legacyRules.hide_mix === 'boolean') byId.get('default_hide_mix').enabled = legacyRules.hide_mix;
  if (typeof legacyRules.hide_members_only === 'boolean') byId.get('default_hide_members').enabled = legacyRules.hide_members_only;
  if (typeof legacyRules.hide_live === 'boolean') byId.get('default_hide_live').enabled = legacyRules.hide_live;
  if (typeof legacyRules.max_watched_percent === 'number') {
    byId.get('default_max_watched').value = legacyRules.max_watched_percent;
  }
  if (typeof legacyHist.exclude_picked === 'boolean') {
    byId.get('default_exclude_picked').enabled = legacyHist.exclude_picked;
  }
  if (typeof legacyHist.max_impressions === 'number') {
    byId.get('default_history_max_drop').value = legacyHist.max_impressions;
  }
  if (legacyHist.enabled === false) {
    byId.get('default_exclude_picked').enabled = false;
    byId.get('default_history_fatigue').enabled = false;
    byId.get('default_history_max_drop').enabled = false;
  }

  const extra = [];
  if (typeof legacyRules.min_views === 'number') {
    extra.push({ id: 'migrated_min_views', enabled: true, source: 'custom', field: 'views', op: 'lt', value: legacyRules.min_views, action: 'drop', weight: 100, soft: false });
  }
  if (typeof legacyRules.max_views === 'number') {
    extra.push({ id: 'migrated_max_views', enabled: true, source: 'custom', field: 'views', op: 'gt', value: legacyRules.max_views, action: 'drop', weight: 100, soft: false });
  }
  if (typeof legacyRules.min_duration_sec === 'number') {
    extra.push({ id: 'migrated_min_dur', enabled: true, source: 'custom', field: 'duration_sec', op: 'lt', value: legacyRules.min_duration_sec, action: 'drop', weight: 100, soft: false });
  }
  if (typeof legacyRules.max_duration_sec === 'number') {
    extra.push({ id: 'migrated_max_dur', enabled: true, source: 'custom', field: 'duration_sec', op: 'gt', value: legacyRules.max_duration_sec, action: 'drop', weight: 100, soft: false });
  }
  if (typeof legacyRules.min_age_hours === 'number') {
    extra.push({ id: 'migrated_min_age', enabled: true, source: 'custom', field: 'age_hours', op: 'lt', value: legacyRules.min_age_hours, action: 'drop', weight: 100, soft: false });
  }
  if (typeof legacyRules.max_age_hours === 'number') {
    extra.push({ id: 'migrated_max_age', enabled: true, source: 'custom', field: 'age_hours', op: 'gt', value: legacyRules.max_age_hours, action: 'drop', weight: 100, soft: false });
  }

  let seq = 1;
  if (Array.isArray(legacyRules.block_patterns)) {
    for (const pat of legacyRules.block_patterns) {
      const r = legacyPatternToRule(typeof pat === 'string' ? pat : pat?.pattern, seq++);
      if (r) extra.push(r);
    }
  }
  if (Array.isArray(legacyRules.block_channel_ids)) {
    for (const cid of legacyRules.block_channel_ids) {
      if (typeof cid === 'string' && cid.trim()) {
        extra.push({ id: `migrated_ch_${seq++}`, enabled: true, source: 'custom', field: 'channel', op: 'is', value: cid.trim(), action: 'drop', weight: 100, soft: false });
      }
    }
  }
  if (Array.isArray(legacyRules.block_title_keywords)) {
    for (const kw of legacyRules.block_title_keywords) {
      if (typeof kw === 'string' && kw.trim()) {
        extra.push({ id: `migrated_kw_${seq++}`, enabled: true, source: 'custom', field: 'title', op: 'contains', value: kw.trim(), action: 'drop', weight: 100, soft: false });
      }
    }
  }
  if (Array.isArray(legacyRules.block_title_regex)) {
    for (const rx of legacyRules.block_title_regex) {
      if (typeof rx === 'string' && rx.trim()) {
        extra.push({ id: `migrated_rx_${seq++}`, enabled: true, source: 'custom', field: 'title', op: 'regex', value: rx.trim(), action: 'drop', weight: 100, soft: false });
      }
    }
  }

  return [...defaults, ...buildInitialCustomRuleExamples(), ...extra];
}

/**
 * Create a default `FilterProfile` strictly derived from `yt.filter_profile.schema.json`.
 * @param {Record<string, unknown>} profileSchema
 * @param {Map<string, Record<string, unknown>>} schemaMap
 * @returns {Record<string, any>}
 */
export function buildDefaultProfile(profileSchema, schemaMap) {
  return /** @type {Record<string, any>} */ (
    applySchemaDefaults(
      profileSchema,
      {
        id: 'default',
        name: 'Default',
        scopes: {},
        history_cache: {},
        native_scroll: {},
        ranking: {},
        rule_table: [...buildDefaultRuleTable(), ...buildInitialCustomRuleExamples()],
        rules: {},
        feedback: {},
      },
      schemaMap,
    )
  );
}

/**
 * Migrate legacy v0.1.0 `backfill` and v0.2.0 split `rules` fields into unified `rule_table[]` + `ranking`.
 * @param {Record<string, any>} raw
 * @returns {Record<string, any>}
 */
export function migrateLegacyProfile(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const copy = { ...raw };

  if (Object.hasOwn(copy, 'backfill')) {
    const bf = copy.backfill;
    delete copy.backfill;
    if (!copy.native_scroll && bf && typeof bf === 'object') {
      const minCards = typeof bf.min_cards === 'number' ? Math.max(1, Math.min(60, Math.round(bf.min_cards))) : 12;
      const maxPages = typeof bf.max_pages === 'number' ? Math.max(0, Math.min(20, Math.round(bf.max_pages))) : 5;
      copy.native_scroll = {
        enabled: bf.enabled !== false,
        min_visible_cards: minCards,
        max_auto_loads: maxPages,
      };
    }
  }

  if (!Array.isArray(copy.rule_table) || copy.rule_table.length === 0) {
    copy.rule_table = synthesizeRuleTableFromLegacy(copy);
  }
  if (!copy.ranking || typeof copy.ranking !== 'object') {
    copy.ranking = {};
  }

  // Fold any legacy ranking.params.preferred_tags into custom tag boost rules
  const legacyPrefTags = copy.ranking?.params?.preferred_tags;
  if (legacyPrefTags && typeof legacyPrefTags === 'object' && Object.keys(legacyPrefTags).length > 0) {
    const existingIds = new Set(copy.rule_table.map((r) => r.id));
    let idx = 1;
    for (const [tag, score] of Object.entries(legacyPrefTags)) {
      const id = `migrated_tag_${idx++}`;
      if (!tag || existingIds.has(id)) continue;
      const boostPct = Math.max(101, Math.min(300, Math.round(100 + Number(score || 50))));
      copy.rule_table = [
        ...copy.rule_table,
        { id, enabled: true, source: 'custom', field: 'tag', op: 'contains', value: tag, action: 'boost', weight: boostPct, soft: false },
      ];
    }
    copy.ranking = {
      ...copy.ranking,
      params: { ...copy.ranking.params, preferred_tags: {} },
    };
  }

  // Clear any legacy ranking.params.bait_keywords (clickbait keywords now live solely in rule_table[])
  if (copy.ranking?.params?.bait_keywords && Object.keys(copy.ranking.params.bait_keywords).length > 0) {
    copy.ranking = {
      ...copy.ranking,
      params: { ...copy.ranking.params, bait_keywords: {} },
    };
  }

  // Clean up obsolete dev default rules and move any misclassified `default_bait_*` static rules into `source: 'custom'`
  if (Array.isArray(copy.rule_table)) {
    const existingIds = new Set(copy.rule_table.map((r) => r?.id));
    copy.rule_table = copy.rule_table
      .filter((r) => r && r.id !== 'default_spam_bait_demote')
      .map((r) => {
        if (typeof r.id === 'string' && r.id.startsWith('default_bait_')) {
          const renamed = r.id.replace(/^default_bait_/, 'example_bait_');
          const nextId = existingIds.has(renamed) ? r.id : renamed;
          return { ...r, id: nextId, source: 'custom' };
        }
        return r;
      });
  }

  return copy;
}

/**
 * `yt.profile` domain node: manages multiple Draft-07 `FilterProfile` configurations
 * over an injected storage port (`{ load(): Promise<bundle|null>, save(bundle): Promise<void> }`).
 *
 * @param {{
 *   storagePort: { load: () => Promise<any>, save: (bundle: any) => Promise<void> },
 *   profileSchema: Record<string, unknown>,
 *   schemaMap: Map<string, Record<string, unknown>>
 * }} deps
 */
export function createYtProfile({ storagePort, profileSchema, schemaMap }) {
  /**
   * Ensure a valid `{ active_profile_id, profiles }` state exists.
   * @returns {Promise<{ active_profile_id: string, profiles: Array<Record<string, any>> }>}
   */
  async function loadBundle() {
    const raw = await storagePort.load();
    if (raw && Array.isArray(raw.profiles) && raw.profiles.length > 0) {
      const profiles = raw.profiles.map((p) =>
        /** @type {Record<string, any>} */ (applySchemaDefaults(profileSchema, migrateLegacyProfile(p), schemaMap)),
      );
      const activeId =
        typeof raw.active_profile_id === 'string' && profiles.some((p) => p.id === raw.active_profile_id)
          ? raw.active_profile_id
          : profiles[0].id;
      return { active_profile_id: activeId, profiles };
    }
    const def = buildDefaultProfile(profileSchema, schemaMap);
    const initial = { active_profile_id: def.id, profiles: [def] };
    await storagePort.save(initial);
    return initial;
  }

  async function list() {
    return loadBundle();
  }

  /**
   * @param {{ profile_id: string }} payload
   */
  async function switchActive(payload) {
    const bundle = await loadBundle();
    if (!bundle.profiles.some((p) => p.id === payload.profile_id)) {
      throw createRpcErrorObject(RPC2_ERROR_CODES.INVALID_PARAMS, `Unknown profile_id: ${payload.profile_id}`);
    }
    const next = { ...bundle, active_profile_id: payload.profile_id };
    await storagePort.save(next);
    return { active_profile_id: next.active_profile_id };
  }

  /**
   * @param {{ profile: Record<string, any> }} payload
   */
  async function upsert(payload) {
    const normalized = /** @type {Record<string, any>} */ (
      applySchemaDefaults(profileSchema, migrateLegacyProfile(payload.profile), schemaMap)
    );
    const check = validateSchema(profileSchema, normalized, schemaMap);
    if (!check.valid) {
      throw createRpcErrorObject(RPC2_ERROR_CODES.INVALID_PARAMS, 'Invalid FilterProfile', check.errors);
    }

    const bundle = await loadBundle();
    const idx = bundle.profiles.findIndex((p) => p.id === normalized.id);
    const profiles = [...bundle.profiles];
    if (idx >= 0) {
      profiles[idx] = normalized;
    } else {
      profiles.push(normalized);
    }
    await storagePort.save({ active_profile_id: bundle.active_profile_id, profiles });
    return { profile: normalized };
  }

  /**
   * @param {{ mode: 'export' | 'import', bundle?: { active_profile_id: string, profiles: Array<Record<string, any>> } }} payload
   */
  async function exportImport(payload) {
    if (payload.mode === 'export') {
      return loadBundle();
    }
    if (!payload.bundle || !Array.isArray(payload.bundle.profiles) || payload.bundle.profiles.length === 0) {
      throw createRpcErrorObject(RPC2_ERROR_CODES.INVALID_PARAMS, 'Import requires a non-empty profiles bundle');
    }
    const normalizedProfiles = [];
    for (const p of payload.bundle.profiles) {
      const normalized = /** @type {Record<string, any>} */ (
        applySchemaDefaults(profileSchema, migrateLegacyProfile(p), schemaMap)
      );
      const check = validateSchema(profileSchema, normalized, schemaMap);
      if (!check.valid) {
        throw createRpcErrorObject(RPC2_ERROR_CODES.INVALID_PARAMS, `Invalid profile "${p?.id}" in import bundle`, check.errors);
      }
      normalizedProfiles.push(normalized);
    }
    const activeId = normalizedProfiles.some((p) => p.id === payload.bundle?.active_profile_id)
      ? payload.bundle.active_profile_id
      : normalizedProfiles[0].id;
    const next = { active_profile_id: activeId, profiles: normalizedProfiles };
    await storagePort.save(next);
    return next;
  }

  return Object.freeze({
    list,
    switchActive,
    upsert,
    exportImport,
  });
}
