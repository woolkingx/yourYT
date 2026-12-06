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
 * Cache compiled `block_patterns` per `rules.block_patterns` array identity
 * so multi-card batch evaluation compiles each rule list at most once.
 * @type {WeakMap<Array<unknown>, { compiled: Array<{ target: 'any' | 'title' | 'channel', test: (value: string) => boolean }>, needsOtherStrings: boolean }>}
 */
const blockPatternCache = new WeakMap();

/**
 * Cache compiled `block_title_regex` per array identity.
 * @type {WeakMap<Array<unknown>, RegExp[]>}
 */
const titleRegexCache = new WeakMap();

/**
 * Compile and cache `rules.block_patterns`.
 * @param {Array<unknown>} patterns
 */
function getCompiledBlockPatterns(patterns) {
  const cached = blockPatternCache.get(patterns);
  if (cached) return cached;

  const compiled = [];
  let needsOtherStrings = false;
  for (const entry of patterns) {
    const raw = typeof entry === 'string' ? entry : /** @type {any} */ (entry)?.pattern;
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const matcher = compilePatternRule(raw);
    if (!matcher) continue;
    if (matcher.target === 'any') needsOtherStrings = true;
    compiled.push(matcher);
  }
  const res = { compiled, needsOtherStrings };
  blockPatternCache.set(patterns, res);
  return res;
}

/**
 * Compile and cache legacy `rules.block_title_regex`.
 * @param {Array<unknown>} list
 * @returns {RegExp[]}
 */
function getCompiledTitleRegexes(list) {
  const cached = titleRegexCache.get(list);
  if (cached) return cached;

  const compiled = [];
  for (const pat of list) {
    if (typeof pat === 'string' && pat.length > 0) {
      try {
        compiled.push(new RegExp(pat, 'i'));
      } catch {
        // Ignore invalid user regex.
      }
    }
  }
  titleRegexCache.set(list, compiled);
  return compiled;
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
    const { compiled, needsOtherStrings } = getCompiledBlockPatterns(rules.block_patterns);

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

  if (Array.isArray(rules.block_title_regex) && rules.block_title_regex.length > 0) {
    for (const re of getCompiledTitleRegexes(rules.block_title_regex)) {
      if (re.global || re.sticky) re.lastIndex = 0;
      if (re.test(card.title || '')) {
        return 'content_rule';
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

export const MAX_SEEN_IN_PAGE = 2000;

/**
 * Create a `yt.filter` node owning per-page deduplication state (`seenInPage`, FIFO-capped).
 */
export function createYtFilter() {
  /** @type {Set<string>} */
  const seenInPage = new Set();

  /** @param {string} id */
  function rememberSeen(id) {
    if (seenInPage.has(id)) return;
    seenInPage.add(id);
    if (seenInPage.size > MAX_SEEN_IN_PAGE) {
      const oldest = seenInPage.values().next().value;
      if (oldest !== undefined) seenInPage.delete(oldest);
    }
  }

  function resetPage() {
    seenInPage.clear();
  }

  /** @returns {string[]} */
  function exportSeenIds() {
    const all = Array.from(seenInPage);
    return all.length > MAX_SEEN_IN_PAGE ? all.slice(-MAX_SEEN_IN_PAGE) : all;
  }

  /** @param {unknown} ids */
  function hydrateSeenIds(ids) {
    if (!Array.isArray(ids)) return;
    seenInPage.clear();
    const tail = ids.length > MAX_SEEN_IN_PAGE ? ids.slice(-MAX_SEEN_IN_PAGE) : ids;
    for (const id of tail) {
      if (typeof id === 'string' && id.length > 0) seenInPage.add(id);
    }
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
   *   raw_nodes_by_id?: Record<string, Record<string, any>>,
   *   raw_nodes_by_index?: Array<Record<string, any>>
   * }} payload
   */
  function evaluateBatch(payload) {
    const {
      scope,
      cards,
      history_entries: historyEntries,
      profile,
      raw_nodes_by_id: rawNodesById = {},
      raw_nodes_by_index: rawNodesByIndex = null,
    } = payload;
    const keptVideoIds = [];
    const excludedVideoIds = [];
    /** @type {number[]} */
    const excludedIndices = [];
    /** @type {Array<{ status: 'kept' | 'duplicate' | 'history' | 'rules', reason: string }>} */
    const outcomes = [];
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
        rememberSeen(card.video_id);
        outcomes.push({ status: 'kept', reason: 'scope_disabled' });
      }
      stats.kept = keptVideoIds.length;
      return {
        kept_video_ids: keptVideoIds,
        excluded_video_ids: excludedVideoIds,
        excluded_indices: excludedIndices,
        outcomes,
        stats,
      };
    }

    const historyCfg = profile.history_cache || {};
    const historyEnabled = Boolean(historyCfg.enabled);
    const maxImpressions = typeof historyCfg.max_impressions === 'number' ? historyCfg.max_impressions : 2;
    const excludePicked = historyCfg.exclude_picked !== false;

    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      const id = card.video_id;

      if (seenInPage.has(id)) {
        excludedVideoIds.push(id);
        excludedIndices.push(i);
        outcomes.push({ status: 'duplicate', reason: 'intra_page' });
        stats.excluded_duplicate += 1;
        continue;
      }
      rememberSeen(id);

      if (historyEnabled && historyEntries && Object.hasOwn(historyEntries, id)) {
        const entry = historyEntries[id];
        if (entry && ((excludePicked && entry.picked) || (!entry.picked && entry.seen_count >= maxImpressions))) {
          excludedVideoIds.push(id);
          excludedIndices.push(i);
          outcomes.push({ status: 'history', reason: entry.picked ? 'picked' : `seen:${entry.seen_count}` });
          stats.excluded_history += 1;
          continue;
        }
      }

      const rawNode = rawNodesByIndex?.[i] ?? rawNodesById[id];
      const ruleMatch = matchFilterRules(card, profile.rules || {}, rawNode);
      if (ruleMatch !== null) {
        excludedVideoIds.push(id);
        excludedIndices.push(i);
        outcomes.push({ status: 'rules', reason: ruleMatch });
        stats.excluded_rules += 1;
        continue;
      }

      keptVideoIds.push(id);
      outcomes.push({ status: 'kept', reason: 'kept' });
    }

    stats.kept = keptVideoIds.length;
    return {
      kept_video_ids: keptVideoIds,
      excluded_video_ids: excludedVideoIds,
      excluded_indices: excludedIndices,
      outcomes,
      stats,
    };
  }

  return Object.freeze({
    evaluateBatch,
    resetPage,
    exportSeenIds,
    hydrateSeenIds,
  });
}
