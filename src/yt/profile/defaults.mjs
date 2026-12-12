/**
 * @fileoverview Canonical dynamic default rules, starter custom clickbait examples,
 * field/operator metadata, and default FilterProfile builder (`yt.profile`).
 */

export const BOOLEAN_FIELDS = new Set([
  'is_short',
  'is_ad',
  'is_mix',
  'is_live',
  'is_members_only',
  'is_subscribed',
  'history.picked',
  'history.blocked',
]);

export const ENUM_STRING_FIELDS = {
  'history.last_action': ['kept', 'boosted', 'demoted', 'dropped'],
};

export const NUMERIC_FIELD_BOUNDS = {
  watched_percent: { min: 0, max: 100, progressive: false },
  views: { min: 0, max: 1_000_000_000_000, progressive: false },
  duration_sec: { min: 0, max: 864000, progressive: false },
  age_hours: { min: 0, max: 87600, progressive: false },
  'history.shown': { min: 0, max: 1000, progressive: true },
  'history.api_loaded': { min: 1, max: 1000, progressive: true },
  'history.watched': { min: 0, max: 100, progressive: false },
  'history.dropped_count': { min: 0, max: 1000, progressive: true },
  base_score: { min: 0, max: 100, progressive: false },
  'spam.risk': { min: 0, max: 100, progressive: false },
  'spam.cluster_size': { min: 1, max: 100, progressive: false },
  'spam.tag_stuffing': { min: 0, max: 100, progressive: false },
  'spam.comment_skew': { min: 0, max: 100, progressive: false },
};

export const TEXT_FIELDS = new Set(['title', 'channel', 'any', 'tag', 'video_id']);

export const ALL_RULE_FIELDS = [
  ...BOOLEAN_FIELDS,
  ...Object.keys(ENUM_STRING_FIELDS),
  ...Object.keys(NUMERIC_FIELD_BOUNDS),
  ...TEXT_FIELDS,
];

/**
 * Determine valid operators for a given rule field.
 * @param {string} field
 * @returns {string[]}
 */
export function getAllowedOpsForField(field) {
  if (BOOLEAN_FIELDS.has(field)) return ['is', 'is_not'];
  if (ENUM_STRING_FIELDS[field]) return ['is', 'is_not'];
  const numSpec = NUMERIC_FIELD_BOUNDS[field];
  if (numSpec) {
    return numSpec.progressive ? ['gte', 'gt', 'lte', 'lt', 'progressive'] : ['gte', 'gt', 'lte', 'lt'];
  }
  if (TEXT_FIELDS.has(field)) return ['contains', 'not_contains', 'is', 'is_not', 'regex'];
  return [];
}

/**
 * Build the 11 canonical dynamic default rules (`source: 'default'`).
 * Pure 3-action model (`drop` / `boost` / `demote`) with zero `pin`/`soft` overrides.
 * Frequency cooling defaults inspect `history.shown` (viewport impressions).
 *
 * @returns {Record<string, unknown>[]}
 */
export function buildDynamicDefaultRules() {
  return [
    { id: 'default_hide_shorts', enabled: true, source: 'default', field: 'is_short', op: 'is', value: true, action: 'drop', weight: 100 },
    { id: 'default_hide_ads', enabled: true, source: 'default', field: 'is_ad', op: 'is', value: true, action: 'drop', weight: 100 },
    { id: 'default_hide_mix', enabled: true, source: 'default', field: 'is_mix', op: 'is', value: true, action: 'drop', weight: 100 },
    { id: 'default_hide_members', enabled: true, source: 'default', field: 'is_members_only', op: 'is', value: true, action: 'drop', weight: 100 },
    { id: 'default_hide_live', enabled: false, source: 'default', field: 'is_live', op: 'is', value: true, action: 'drop', weight: 100 },
    { id: 'default_max_watched', enabled: true, source: 'default', field: 'watched_percent', op: 'gt', value: 80, action: 'drop', weight: 100 },
    { id: 'default_exclude_picked', enabled: true, source: 'default', field: 'history.picked', op: 'is', value: true, action: 'drop', weight: 100 },
    { id: 'default_history_fatigue', enabled: true, source: 'default', field: 'history.shown', op: 'progressive', value: 2, action: 'demote', weight: 78 },
    { id: 'default_history_max_drop', enabled: true, source: 'default', field: 'history.shown', op: 'gte', value: 3, action: 'drop', weight: 100 },
    { id: 'default_spam_risk_drop', enabled: true, source: 'default', field: 'spam.risk', op: 'gte', value: 65, action: 'drop', weight: 100 },
    { id: 'default_spam_cluster_demote', enabled: true, source: 'default', field: 'spam.cluster_size', op: 'gte', value: 3, action: 'demote', weight: 45 },
  ];
}

/**
 * Build the 3 editable/deletable static starter examples (`source: 'custom'`).
 * @returns {Record<string, unknown>[]}
 */
export function buildStarterCustomRules() {
  return [
    { id: 'example_bait_high', enabled: true, source: 'custom', field: 'title', op: 'contains', value: "不看後悔|YOU WON'T BELIEVE", action: 'demote', weight: 50 },
    { id: 'example_bait_mid', enabled: true, source: 'custom', field: 'title', op: 'contains', value: '震驚|驚呆|SHOCKING', action: 'demote', weight: 55 },
    { id: 'example_bait_mild', enabled: true, source: 'custom', field: 'title', op: 'contains', value: '內幕|真相|必看|MUST WATCH', action: 'demote', weight: 80 },
  ];
}

/**
 * Build full initial rule_table combining dynamic defaults + editable custom examples.
 * @returns {Record<string, unknown>[]}
 */
export function buildDefaultRuleTable() {
  return [...buildDynamicDefaultRules(), ...buildStarterCustomRules()];
}

/**
 * Build a clean canonical FilterProfile matching `schemas/filter-profile.schema.json`.
 * @param {string} [id]
 * @param {string} [name]
 * @returns {Record<string, unknown>}
 */
export function buildDefaultProfile(id = 'default', name = 'Default') {
  return {
    id,
    name,
    scopes: {
      home: true,
      watch_next: true,
      search: false,
      subscriptions: false,
    },
    history_cache: {
      enabled: true,
      ttl_hours: 168,
    },
    native_scroll: {
      enabled: true,
      min_visible_cards: 12,
      max_auto_loads: 5,
    },
    ranking: {
      enabled: true,
      scopes: {
        home: true,
        watch_next: true,
        search: false,
        subscriptions: false,
      },
      weights: {
        views: 20,
        velocity: 35,
        engagement: 15,
        recency: 20,
        duration: 10,
      },
      params: {
        half_life_hours: 72,
        mmr_lambda: 70,
        max_consecutive_channel: 2,
        duration_min_sec: 480,
        duration_max_sec: 2700,
      },
    },
    rule_table: buildDefaultRuleTable(),
    feedback: {
      enabled: false,
      on_block_channel: true,
      on_filter_rules: false,
      min_interval_ms: 4000,
      max_per_minute: 5,
    },
  };
}
