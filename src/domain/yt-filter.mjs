/**
 * `yt.filter` domain node: intra-page deduplication, history cooling exclusion,
 * and FilterProfile rule evaluation. Pure domain logic with zero browser/IO globals.
 */

/**
 * Resolve a dot-separated path on an arbitrary JSON object.
 * @param {unknown} obj
 * @param {string} dotPath
 * @returns {{ found: boolean, value: unknown }}
 */
function resolveDotPath(obj, dotPath) {
  const parts = dotPath.split('.').filter(Boolean);
  if (parts.length === 0) return { found: false, value: undefined };
  let cur = obj;
  for (const part of parts) {
    if (cur !== null && typeof cur === 'object' && Object.hasOwn(cur, part)) {
      cur = /** @type {Record<string, unknown>} */ (cur)[part];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: cur };
}

/**
 * Evaluate a single `exclude_json_paths` rule against a raw JSON node.
 * @param {unknown} rawNode
 * @param {{ path: string, op: string, value?: unknown }} rule
 * @returns {boolean}
 */
function matchesJsonPathRule(rawNode, rule) {
  if (!rawNode || typeof rawNode !== 'object') return false;
  const { found, value } = resolveDotPath(rawNode, rule.path);
  if (rule.op === 'exists') return found;
  if (!found) return false;
  if (rule.op === 'eq') return value === rule.value;
  if (rule.op === 'contains') {
    return typeof value === 'string' && typeof rule.value === 'string' && value.includes(rule.value);
  }
  if (rule.op === 'regex' && typeof rule.value === 'string') {
    if (value == null) return false;
    try {
      return new RegExp(rule.value, 'i').test(String(value));
    } catch {
      return false;
    }
  }
  return false;
}

const IGNORED_JSON_KEYS = new Set([
  'trackingParams',
  'clickTrackingParams',
  'feedbackToken',
  'url',
  'loggingDirectives',
  'commandMetadata',
  'menu',
  'iconType',
  'style',
  'params',
  'entityKey',
  'playerParams',
  'serializedShareEntity',
  'accessibility',
]);

/**
 * Collect readable string leaves from a raw YouTube JSON node, skipping tracking/token fields.
 * @param {unknown} node
 * @param {string[]} out
 * @param {number} depth
 */
function collectReadableJsonStrings(node, out, depth = 0) {
  if (depth > 10 || node == null) return;
  if (typeof node === 'string') {
    const trimmed = node.trim();
    if (trimmed.length > 0 && trimmed.length <= 500) {
      out.push(trimmed);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectReadableJsonStrings(item, out, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (node))) {
      if (IGNORED_JSON_KEYS.has(k)) continue;
      collectReadableJsonStrings(v, out, depth + 1);
    }
  }
}

const SLASH_REGEX_RE = /^\/(.+)\/([dgimsuvy]*)$/;

/**
 * Parse a `block_patterns` DSL string (`[title:|channel:](keyword|/pattern/flags)`).
 * @param {string} raw
 * @returns {{ target: 'any' | 'title' | 'channel', kind: 'keyword' | 'regex', body: string, pattern: string, flags: string }}
 */
export function parsePatternRule(raw) {
  let target = /** @type {'any' | 'title' | 'channel'} */ ('any');
  let body = String(raw || '').trim();
  if (body.startsWith('title:')) {
    target = 'title';
    body = body.slice('title:'.length).trim();
  } else if (body.startsWith('channel:')) {
    target = 'channel';
    body = body.slice('channel:'.length).trim();
  }
  const regexMatch = SLASH_REGEX_RE.exec(body);
  if (regexMatch) {
    return { target, kind: 'regex', body, pattern: regexMatch[1], flags: regexMatch[2] || 'i' };
  }
  return { target, kind: 'keyword', body, pattern: body, flags: 'i' };
}

/**
 * Validate a `block_patterns` rule string (throws on empty body or invalid RegExp).
 * @param {string} raw
 */
export function validatePatternRule(raw) {
  const parsed = parsePatternRule(raw);
  if (!parsed.body) throw new Error('Rule cannot be empty');
  if (parsed.kind === 'regex') {
    void new RegExp(parsed.pattern, parsed.flags);
  }
}

/**
 * Format a `block_patterns` rule string from UI/domain parts and validate it.
 * @param {'keyword' | 'regex'} mode
 * @param {'any' | 'title' | 'channel'} target
 * @param {string} rawInput
 * @returns {string}
 */
export function formatPatternRule(mode, target, rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return '';
  if (mode === 'keyword' && SLASH_REGEX_RE.test(trimmed)) {
    throw new Error('KEYWORD_SLASH_CONFLICT');
  }
  const body = mode === 'regex' && !SLASH_REGEX_RE.test(trimmed) ? `/${trimmed}/` : trimmed;
  const full = target === 'title' || target === 'channel' ? `${target}:${body}` : body;
  validatePatternRule(full);
  return full;
}

/**
 * Compile a single `block_patterns` string into a reusable matcher.
 * @param {string} raw
 * @returns {{ target: 'any' | 'title' | 'channel', test: (value: string) => boolean } | null}
 */
function compilePatternRule(raw) {
  const parsed = parsePatternRule(raw);
  if (!parsed.body) return null;

  if (parsed.kind === 'regex') {
    try {
      const re = new RegExp(parsed.pattern, parsed.flags);
      return {
        target: parsed.target,
        test: (value) => {
          if (re.global || re.sticky) re.lastIndex = 0;
          return re.test(value);
        },
      };
    } catch {
      return null;
    }
  }
  const needle = parsed.body.toLowerCase();
  return {
    target: parsed.target,
    test: (value) => value.toLowerCase().includes(needle),
  };
}

/**
 * Determine whether a card violates any `FilterProfile.rules` condition.
 * Returns `'block_channel'` | `'content_rule'` | `'flag_rule'` | `null`.
 * @param {Record<string, any>} card
 * @param {Record<string, any>} rules
 * @param {Record<string, any> | undefined} rawNode
 * @returns {'block_channel' | 'content_rule' | 'flag_rule' | null}
 */
export function matchFilterRules(card, rules, rawNode) {
  if (Array.isArray(rules.block_patterns) && rules.block_patterns.length > 0) {
    const compiled = [];
    let needsOtherStrings = false;
    for (const entry of rules.block_patterns) {
      const raw = typeof entry === 'string' ? entry : entry?.pattern;
      if (typeof raw !== 'string' || raw.length === 0) continue;
      const matcher = compilePatternRule(raw);
      if (!matcher) continue;
      if (matcher.target === 'any') needsOtherStrings = true;
      compiled.push(matcher);
    }

    if (compiled.length > 0) {
      const titleStr = typeof card.title === 'string' ? card.title : '';
      const channelStrings = [card.channel_name, card.channel_id].filter(
        (s) => typeof s === 'string' && s.length > 0,
      );
      const otherStrings = needsOtherStrings
        ? [
            ...(typeof card.video_id === 'string' && card.video_id ? [card.video_id] : []),
            ...(Array.isArray(card.badges) ? card.badges.filter((s) => typeof s === 'string' && s.length > 0) : []),
          ]
        : [];
      if (needsOtherStrings && rawNode && typeof rawNode === 'object') {
        collectReadableJsonStrings(rawNode, otherStrings);
      }

      for (const matcher of compiled) {
        const hitTitle =
          (matcher.target === 'any' || matcher.target === 'title') && titleStr.length > 0 && matcher.test(titleStr);
        if (hitTitle) return 'content_rule';

        const hitChannel =
          (matcher.target === 'any' || matcher.target === 'channel') && channelStrings.some((s) => matcher.test(s));
        if (hitChannel) return 'block_channel';

        if (matcher.target === 'any' && otherStrings.some((s) => matcher.test(s))) {
          return 'content_rule';
        }
      }
    }
  }

  if (card.channel_id && Array.isArray(rules.block_channel_ids) && rules.block_channel_ids.includes(card.channel_id)) {
    return 'block_channel';
  }

  if (rules.hide_shorts && card.is_short) return 'flag_rule';
  if (rules.hide_ads && card.is_ad) return 'flag_rule';
  if (rules.hide_mix && card.is_mix) return 'flag_rule';
  if (rules.hide_live && card.is_live) return 'flag_rule';
  if (rules.hide_members_only && card.is_members_only) return 'flag_rule';

  if (typeof rules.max_watched_percent === 'number' && typeof card.watched_percent === 'number' && card.watched_percent > rules.max_watched_percent) {
    return 'flag_rule';
  }

  if (typeof rules.min_views === 'number' && typeof card.views === 'number' && card.views < rules.min_views) {
    return 'flag_rule';
  }
  if (typeof rules.max_views === 'number' && typeof card.views === 'number' && card.views > rules.max_views) {
    return 'flag_rule';
  }

  if (typeof rules.min_duration_sec === 'number' && typeof card.duration_sec === 'number' && card.duration_sec < rules.min_duration_sec) {
    return 'flag_rule';
  }
  if (typeof rules.max_duration_sec === 'number' && typeof card.duration_sec === 'number' && card.duration_sec > rules.max_duration_sec) {
    return 'flag_rule';
  }

  if (typeof rules.min_age_hours === 'number' && typeof card.published_age_hours === 'number' && card.published_age_hours < rules.min_age_hours) {
    return 'flag_rule';
  }
  if (typeof rules.max_age_hours === 'number' && typeof card.published_age_hours === 'number' && card.published_age_hours > rules.max_age_hours) {
    return 'flag_rule';
  }

  const titleLower = typeof card.title === 'string' ? card.title.toLowerCase() : '';
  if (Array.isArray(rules.block_title_keywords)) {
    for (const kw of rules.block_title_keywords) {
      if (typeof kw === 'string' && kw.length > 0 && titleLower.includes(kw.toLowerCase())) {
        return 'content_rule';
      }
    }
  }

  if (Array.isArray(rules.block_title_regex)) {
    for (const pat of rules.block_title_regex) {
      if (typeof pat === 'string' && pat.length > 0) {
        try {
          if (new RegExp(pat, 'i').test(card.title || '')) {
            return 'content_rule';
          }
        } catch {
          // Ignore invalid user regex without crashing the feed.
        }
      }
    }
  }

  if (Array.isArray(rules.exclude_json_paths) && rawNode) {
    for (const jsonRule of rules.exclude_json_paths) {
      if (!jsonRule || typeof jsonRule.path !== 'string') continue;
      if (matchesJsonPathRule(rawNode, jsonRule)) {
        return 'content_rule';
      }
    }
  }

  return null;
}

/**
 * Create a `yt.filter` node owning per-page deduplication state (`seenInPage`).
 */
export function createYtFilter() {
  /** @type {Set<string>} */
  const seenInPage = new Set();

  function resetPage() {
    seenInPage.clear();
  }

  /**
   * Evaluate a batch of normalized `VideoCard` items against `seenInPage`,
   * `history_entries`, and `profile.rules`.
   *
   * @param {{
   *   scope: string,
   *   cards: Array<Record<string, any>>,
   *   history_entries: Record<string, { seen_count: number, picked: boolean }>,
   *   profile: Record<string, any>,
   *   raw_nodes_by_id?: Record<string, Record<string, any>>
   * }} payload
   */
  function evaluateBatch(payload) {
    const { scope, cards, history_entries: historyEntries, profile, raw_nodes_by_id: rawNodesById = {} } = payload;
    const keptVideoIds = [];
    const excludedVideoIds = [];
    const stats = {
      total: cards.length,
      kept: 0,
      excluded_duplicate: 0,
      excluded_history: 0,
      excluded_rules: 0,
    };

    const scopeEnabled = Boolean(profile?.scopes?.[scope]);
    if (!scopeEnabled) {
      for (const card of cards) {
        keptVideoIds.push(card.video_id);
        seenInPage.add(card.video_id);
      }
      stats.kept = keptVideoIds.length;
      return { kept_video_ids: keptVideoIds, excluded_video_ids: excludedVideoIds, stats };
    }

    const historyCfg = profile.history_cache || {};
    const historyEnabled = Boolean(historyCfg.enabled);
    const maxImpressions = typeof historyCfg.max_impressions === 'number' ? historyCfg.max_impressions : 2;
    const excludePicked = historyCfg.exclude_picked !== false;

    for (const card of cards) {
      const id = card.video_id;

      if (seenInPage.has(id)) {
        excludedVideoIds.push(id);
        stats.excluded_duplicate += 1;
        continue;
      }
      seenInPage.add(id);

      if (historyEnabled && historyEntries && Object.hasOwn(historyEntries, id)) {
        const entry = historyEntries[id];
        if (entry && ((excludePicked && entry.picked) || (!entry.picked && entry.seen_count >= maxImpressions))) {
          excludedVideoIds.push(id);
          stats.excluded_history += 1;
          continue;
        }
      }

      const ruleMatch = matchFilterRules(card, profile.rules || {}, rawNodesById[id]);
      if (ruleMatch !== null) {
        excludedVideoIds.push(id);
        stats.excluded_rules += 1;
        continue;
      }

      keptVideoIds.push(id);
    }

    stats.kept = keptVideoIds.length;
    return {
      kept_video_ids: keptVideoIds,
      excluded_video_ids: excludedVideoIds,
      stats,
    };
  }

  return Object.freeze({
    evaluateBatch,
    resetPage,
  });
}
