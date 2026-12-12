/**
 * @fileoverview Isolated pre-v0.4 legacy FilterProfile migrator (`yt.profile`).
 * Converts legacy `rules.*`, `history_cache.{max_impressions,exclude_picked}`, `ranking.weights.tags`,
 * `ranking.params.{preferred_tags,bait_keywords}`, `pin` -> `boost (300%)`, `soft` removal,
 * and `history.loaded` -> `history.shown` cleanly without polluting active runtime contracts.
 */

import { buildDefaultProfile, buildDynamicDefaultRules, buildStarterCustomRules } from './defaults.mjs';

/**
 * Slugify arbitrary tag text into a safe unique rule ID suffix.
 * @param {string} text
 * @param {number} index
 * @returns {string}
 */
function safeRuleId(prefix, text, index) {
  const slug = String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 20);
  return `${prefix}_${index}_${slug || 'item'}`;
}

/**
 * Determine whether a raw stored/imported object contains pre-v0.4 legacy artifacts.
 * Preserves an intentional empty `rule_table: []` if `rule_table` is already an array (`[F-18]`).
 *
 * @param {Record<string, unknown> | null | undefined} raw
 * @returns {boolean}
 */
export function needsLegacyMigration(raw) {
  if (!raw || typeof raw !== 'object') return true;
  if (!Array.isArray(raw.rule_table)) return true;
  if ('rules' in raw) return true;
  if (raw.history_cache && typeof raw.history_cache === 'object') {
    if ('max_impressions' in raw.history_cache || 'exclude_picked' in raw.history_cache) return true;
  }
  if (raw.ranking && typeof raw.ranking === 'object') {
    if (raw.ranking.weights && typeof raw.ranking.weights === 'object' && 'tags' in raw.ranking.weights) return true;
    if (
      raw.ranking.params &&
      typeof raw.ranking.params === 'object' &&
      ('preferred_tags' in raw.ranking.params || 'bait_keywords' in raw.ranking.params)
    ) {
      return true;
    }
  }
  for (const r of raw.rule_table) {
    if (!r || typeof r !== 'object') return true;
    if ('soft' in r || r.action === 'pin' || r.field === 'history.loaded' || r.field === 'spam.title_bait') {
      return true;
    }
  }
  return false;
}

/**
 * Migrate a single legacy rule entry into the strict 3-action v0.4 rule format.
 * Returns `null` if the obsolete rule (`spam.title_bait`) should be dropped.
 *
 * @param {Record<string, unknown>} rawRule
 * @param {number} index
 * @returns {Record<string, unknown> | null}
 */
function migrateRuleEntry(rawRule, index) {
  if (!rawRule || typeof rawRule !== 'object') return null;
  if (rawRule.id === 'default_spam_bait_demote' || rawRule.field === 'spam.title_bait') {
    return null;
  }

  let id = typeof rawRule.id === 'string' && rawRule.id.trim() ? rawRule.id.trim() : `migrated_rule_${index}`;
  let source = rawRule.source === 'default' ? 'default' : 'custom';
  if (id.startsWith('default_bait_')) {
    id = id.replace(/^default_bait_/, 'example_bait_');
    source = 'custom';
  }

  let field = typeof rawRule.field === 'string' ? rawRule.field : 'title';
  if (field === 'history.loaded') field = 'history.shown';

  const rawAction = String(rawRule.action || 'drop');
  let action = 'drop';
  let weight = Number(rawRule.weight ?? 100);
  if (rawAction === 'pin' || rawAction === 'boost') {
    action = 'boost';
    weight = Math.max(101, Math.min(300, Number.isFinite(weight) && weight > 100 ? weight : 300));
  } else if (rawAction === 'demote') {
    action = 'demote';
    weight = Math.max(10, Math.min(99, Number.isFinite(weight) ? weight : 65));
  } else {
    action = 'drop';
    weight = 100;
  }

  let value = rawRule.value;
  if (id === 'default_history_fatigue' && rawRule.op === 'progressive' && value === 1) {
    value = 2;
  }

  return {
    id,
    enabled: Boolean(rawRule.enabled ?? true),
    source,
    field,
    op: typeof rawRule.op === 'string' ? rawRule.op : 'is',
    value: value === undefined ? '' : value,
    action,
    weight,
  };
}

/**
 * Migrate any pre-v0.4 legacy profile into canonical clean v0.4 FilterProfile shape.
 * Strips `rules`, `soft`, `pin`, `weights.tags`, `preferred_tags`, `bait_keywords`,
 * `history_cache.max_impressions`, and `history_cache.exclude_picked`.
 *
 * @param {Record<string, unknown>} raw
 * @returns {Record<string, unknown>}
 */
export function migrateLegacyProfile(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : 'default';
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : id;
  const base = buildDefaultProfile(id, name);

  const scopesIn = r.scopes && typeof r.scopes === 'object' ? r.scopes : {};
  const scopes = {
    home: typeof scopesIn.home === 'boolean' ? scopesIn.home : base.scopes.home,
    watch_next: typeof scopesIn.watch_next === 'boolean' ? scopesIn.watch_next : base.scopes.watch_next,
    search: typeof scopesIn.search === 'boolean' ? scopesIn.search : base.scopes.search,
    subscriptions: typeof scopesIn.subscriptions === 'boolean' ? scopesIn.subscriptions : base.scopes.subscriptions,
  };

  const hcIn = r.history_cache && typeof r.history_cache === 'object' ? r.history_cache : {};
  const history_cache = {
    enabled: typeof hcIn.enabled === 'boolean' ? hcIn.enabled : base.history_cache.enabled,
    ttl_hours:
      typeof hcIn.ttl_hours === 'number' && Number.isFinite(hcIn.ttl_hours)
        ? Math.max(1, Math.min(720, Math.round(hcIn.ttl_hours)))
        : base.history_cache.ttl_hours,
  };

  const nsIn = r.native_scroll && typeof r.native_scroll === 'object' ? r.native_scroll : {};
  const native_scroll = {
    enabled: typeof nsIn.enabled === 'boolean' ? nsIn.enabled : base.native_scroll.enabled,
    min_visible_cards:
      typeof nsIn.min_visible_cards === 'number' && Number.isFinite(nsIn.min_visible_cards)
        ? Math.max(1, Math.min(60, Math.round(nsIn.min_visible_cards)))
        : base.native_scroll.min_visible_cards,
    max_auto_loads:
      typeof nsIn.max_auto_loads === 'number' && Number.isFinite(nsIn.max_auto_loads)
        ? Math.max(0, Math.min(20, Math.round(nsIn.max_auto_loads)))
        : base.native_scroll.max_auto_loads,
  };

  const rkIn = r.ranking && typeof r.ranking === 'object' ? r.ranking : {};
  const rScopesIn = rkIn.scopes && typeof rkIn.scopes === 'object' ? rkIn.scopes : {};
  const rWeightsIn = rkIn.weights && typeof rkIn.weights === 'object' ? rkIn.weights : {};
  const rParamsIn = rkIn.params && typeof rkIn.params === 'object' ? rkIn.params : {};

  // Redistribute removed `tags` weight cleanly to velocity if present
  const tagWeight = typeof rWeightsIn.tags === 'number' && Number.isFinite(rWeightsIn.tags) ? Math.max(0, rWeightsIn.tags) : 0;
  const rawVelocity = typeof rWeightsIn.velocity === 'number' && Number.isFinite(rWeightsIn.velocity)
    ? rWeightsIn.velocity
    : base.ranking.weights.velocity;

  const ranking = {
    enabled: typeof rkIn.enabled === 'boolean' ? rkIn.enabled : base.ranking.enabled,
    scopes: {
      home: typeof rScopesIn.home === 'boolean' ? rScopesIn.home : base.ranking.scopes.home,
      watch_next: typeof rScopesIn.watch_next === 'boolean' ? rScopesIn.watch_next : base.ranking.scopes.watch_next,
      search: typeof rScopesIn.search === 'boolean' ? rScopesIn.search : base.ranking.scopes.search,
      subscriptions: typeof rScopesIn.subscriptions === 'boolean' ? rScopesIn.subscriptions : base.ranking.scopes.subscriptions,
    },
    weights: {
      views: clamp0_100(rWeightsIn.views, base.ranking.weights.views),
      velocity: clamp0_100(rawVelocity + tagWeight, base.ranking.weights.velocity),
      engagement: clamp0_100(rWeightsIn.engagement, base.ranking.weights.engagement),
      recency: clamp0_100(rWeightsIn.recency, base.ranking.weights.recency),
      duration: clamp0_100(rWeightsIn.duration, base.ranking.weights.duration),
    },
    params: {
      half_life_hours: clampRange(rParamsIn.half_life_hours, 1, 720, base.ranking.params.half_life_hours),
      mmr_lambda: clampRange(rParamsIn.mmr_lambda, 0, 100, base.ranking.params.mmr_lambda),
      max_consecutive_channel: Math.round(clampRange(rParamsIn.max_consecutive_channel, 1, 10, base.ranking.params.max_consecutive_channel)),
      duration_min_sec: Math.round(clampRange(rParamsIn.duration_min_sec, 0, 14400, base.ranking.params.duration_min_sec)),
      duration_max_sec: Math.round(clampRange(rParamsIn.duration_max_sec, 60, 28800, base.ranking.params.duration_max_sec)),
    },
  };

  const fbIn = r.feedback && typeof r.feedback === 'object' ? r.feedback : {};
  const feedback = {
    enabled: typeof fbIn.enabled === 'boolean' ? fbIn.enabled : base.feedback.enabled,
    on_block_channel: typeof fbIn.on_block_channel === 'boolean' ? fbIn.on_block_channel : base.feedback.on_block_channel,
    on_filter_rules: typeof fbIn.on_filter_rules === 'boolean' ? fbIn.on_filter_rules : base.feedback.on_filter_rules,
    min_interval_ms: Math.round(clampRange(fbIn.min_interval_ms, 1000, 60000, base.feedback.min_interval_ms)),
    max_per_minute: Math.round(clampRange(fbIn.max_per_minute, 1, 15, base.feedback.max_per_minute)),
  };

  let ruleTable = [];
  if (Array.isArray(r.rule_table)) {
    // Preserve intentional empty `rule_table: []`!
    ruleTable = r.rule_table
      .map((item, idx) => migrateRuleEntry(item, idx))
      .filter((x) => x !== null);
  } else {
    // Convert pre-v0.3 legacy `rules` object + `history_cache` + `preferred_tags`/`bait_keywords`
    const defaults = buildDynamicDefaultRules();
    const byId = new Map(defaults.map((d) => [d.id, d]));
    const legacyRules = r.rules && typeof r.rules === 'object' ? r.rules : {};

    if (typeof legacyRules.hide_shorts === 'boolean') byId.get('default_hide_shorts').enabled = legacyRules.hide_shorts;
    if (typeof legacyRules.hide_ads === 'boolean') byId.get('default_hide_ads').enabled = legacyRules.hide_ads;
    if (typeof legacyRules.hide_mix === 'boolean') byId.get('default_hide_mix').enabled = legacyRules.hide_mix;
    if (typeof legacyRules.hide_members_only === 'boolean') byId.get('default_hide_members').enabled = legacyRules.hide_members_only;
    if (typeof legacyRules.hide_live === 'boolean') byId.get('default_hide_live').enabled = legacyRules.hide_live;
    if (typeof legacyRules.max_watched_percent === 'number') {
      byId.get('default_max_watched').value = clamp0_100(legacyRules.max_watched_percent, 80);
    }
    if (typeof hcIn.exclude_picked === 'boolean') {
      byId.get('default_exclude_picked').enabled = hcIn.exclude_picked;
    }
    if (typeof hcIn.max_impressions === 'number' && Number.isFinite(hcIn.max_impressions)) {
      byId.get('default_history_max_drop').value = Math.max(1, Math.min(1000, Math.round(hcIn.max_impressions)));
    }
    if (!history_cache.enabled) {
      byId.get('default_exclude_picked').enabled = false;
      byId.get('default_history_fatigue').enabled = false;
      byId.get('default_history_max_drop').enabled = false;
    }

    const custom = [];
    const numMap = [
      ['min_views', 'views', 'lt', 'migrated_min_views'],
      ['max_views', 'views', 'gt', 'migrated_max_views'],
      ['min_duration_sec', 'duration_sec', 'lt', 'migrated_min_dur'],
      ['max_duration_sec', 'duration_sec', 'gt', 'migrated_max_dur'],
      ['min_age_hours', 'age_hours', 'lt', 'migrated_min_age'],
      ['max_age_hours', 'age_hours', 'gt', 'migrated_max_age'],
    ];
    for (const [k, field, op, rid] of numMap) {
      if (typeof legacyRules[k] === 'number' && Number.isFinite(legacyRules[k])) {
        custom.push({ id: rid, enabled: true, source: 'custom', field, op, value: legacyRules[k], action: 'drop', weight: 100 });
      }
    }
    if (Array.isArray(legacyRules.block_channel_ids) && legacyRules.block_channel_ids.length > 0) {
      custom.push({
        id: 'migrated_block_channels',
        enabled: true,
        source: 'custom',
        field: 'channel',
        op: 'is',
        value: legacyRules.block_channel_ids.filter((x) => typeof x === 'string' && x.trim()).join('|'),
        action: 'drop',
        weight: 100,
      });
    }
    if (Array.isArray(legacyRules.block_title_keywords) && legacyRules.block_title_keywords.length > 0) {
      custom.push({
        id: 'migrated_block_keywords',
        enabled: true,
        source: 'custom',
        field: 'title',
        op: 'contains',
        value: legacyRules.block_title_keywords.filter((x) => typeof x === 'string' && x.trim()).join('|'),
        action: 'drop',
        weight: 100,
      });
    }
    if (Array.isArray(legacyRules.block_title_regex) && legacyRules.block_title_regex.length > 0) {
      for (let i = 0; i < legacyRules.block_title_regex.length; i += 1) {
        const pat = legacyRules.block_title_regex[i];
        if (typeof pat === 'string' && pat.trim()) {
          custom.push({
            id: `migrated_block_regex_${i}`,
            enabled: true,
            source: 'custom',
            field: 'title',
            op: 'regex',
            value: pat.trim(),
            action: 'drop',
            weight: 100,
          });
        }
      }
    }

    if (rParamsIn.preferred_tags && typeof rParamsIn.preferred_tags === 'object') {
      let tagIdx = 0;
      for (const [tag, rawW] of Object.entries(rParamsIn.preferred_tags)) {
        if (!tag || typeof rawW !== 'number' || !Number.isFinite(rawW)) continue;
        const pct = Math.max(101, Math.min(300, Math.round(100 + Math.max(0, Math.min(100, rawW)) * 1.5)));
        custom.push({
          id: safeRuleId('migrated_tag', tag, tagIdx++),
          enabled: true,
          source: 'custom',
          field: 'tag',
          op: 'contains',
          value: String(tag).trim(),
          action: 'boost',
          weight: pct,
        });
      }
    }

    if (rParamsIn.bait_keywords && typeof rParamsIn.bait_keywords === 'object') {
      let baitIdx = 0;
      for (const [kw, rawRisk] of Object.entries(rParamsIn.bait_keywords)) {
        if (!kw || typeof rawRisk !== 'number' || !Number.isFinite(rawRisk)) continue;
        const weight = Math.max(10, Math.min(99, Math.round(100 - Math.max(10, Math.min(90, rawRisk)) * 0.7)));
        custom.push({
          id: safeRuleId('migrated_bait', kw, baitIdx++),
          enabled: true,
          source: 'custom',
          field: 'title',
          op: 'contains',
          value: String(kw).trim(),
          action: 'demote',
          weight,
        });
      }
    } else {
      custom.push(...buildStarterCustomRules());
    }

    ruleTable = [...defaults, ...custom];
  }

  return {
    id,
    name,
    scopes,
    history_cache,
    native_scroll,
    ranking,
    rule_table: ruleTable,
    feedback,
  };
}

function clamp0_100(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : fallback;
}

function clampRange(v, min, max, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
}
