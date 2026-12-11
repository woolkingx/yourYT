/**
 * `yt.filter` domain node: intra-page deduplication, unified dynamic + static
 * Rule Base (`rule_table[]`) evaluation, and 100-point (= 100%) weighted re-ranking.
 * Pure domain logic with zero browser/IO globals.
 */

import { analyzeBatchFeatures, clamp, computeTagEntropyBits, rerankCandidatesMmr, round1 } from './yt-scoring.mjs';
import { migrateLegacyProfile } from './yt-profile.mjs';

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
 * Evaluate a single legacy `exclude_json_paths` rule against a raw JSON node.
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
 * Parse a legacy `block_patterns` DSL string (`[title:|channel:](keyword|/pattern/flags)`).
 * Retained for compatibility and helper utilities.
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
 * Validate a pattern string (throws on empty body or invalid RegExp).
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
 * Format a legacy pattern string from UI parts and validate it.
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

/** @type {Map<string, RegExp | null>} */
const regexCache = new Map();

/**
 * Compile a regex rule string using one shared parser (supports both plain `pattern` and `/pattern/flags`).
 * Throws SyntaxError on invalid pattern or flags.
 * @param {string} pattern
 * @returns {RegExp}
 */
function compileRuleRegex(pattern) {
  const slash = SLASH_REGEX_RE.exec(pattern);
  if (slash) {
    return new RegExp(slash[1], slash[2] || 'i');
  }
  return new RegExp(pattern, 'i');
}

/**
 * Compile and cache a RegExp safely using `compileRuleRegex`.
 * @param {string} pattern
 * @returns {RegExp | null}
 */
function getCachedRegex(pattern) {
  if (regexCache.has(pattern)) return regexCache.get(pattern) || null;
  let compiled = null;
  try {
    compiled = compileRuleRegex(pattern);
  } catch {
    compiled = null;
  }
  if (regexCache.size > 500) regexCache.clear();
  regexCache.set(pattern, compiled);
  return compiled;
}

/**
 * Extract the target value(s) from a card context for a unified Rule Base `field`.
 *
 * @param {Record<string, any>} ctx
 * @param {string} field
 */
function resolveRuleFieldValue(ctx, field) {
  const { card, historyEntry, historyEnabled, analysis, rawNode } = ctx;
  switch (field) {
    case 'is_short':
      return Boolean(card.is_short);
    case 'is_ad':
      return Boolean(card.is_ad);
    case 'is_mix':
      return Boolean(card.is_mix);
    case 'is_live':
      return Boolean(card.is_live);
    case 'is_members_only':
      return Boolean(card.is_members_only);
    case 'watched_percent':
      return typeof card.watched_percent === 'number' ? card.watched_percent : null;
    case 'views':
      return typeof card.views === 'number' ? card.views : null;
    case 'duration_sec':
      return typeof card.duration_sec === 'number' ? card.duration_sec : null;
    case 'age_hours':
      return typeof card.published_age_hours === 'number' ? card.published_age_hours : null;
    case 'history.loaded':
      return historyEnabled ? (historyEntry?.seen_count ?? 0) : null;
    case 'history.picked':
      return historyEnabled ? Boolean(historyEntry?.picked) : null;
    case 'base_score':
      return analysis.base_score;
    case 'spam.risk':
      return analysis.spam_audit.risk;
    case 'spam.title_bait':
      return analysis.spam_audit.title_bait;
    case 'spam.cluster_size':
      return analysis.spam_audit.cluster_size;
    case 'spam.tag_stuffing':
      return analysis.spam_audit.tag_stuffing;
    case 'spam.comment_skew':
      return analysis.spam_audit.comment_skew;
    case 'title':
      return typeof card.title === 'string' ? card.title : '';
    case 'channel':
      return [card.channel_name, card.channel_id].filter((s) => typeof s === 'string' && s.length > 0);
    case 'tag':
      return analysis.tags;
    case 'video_id':
      return typeof card.video_id === 'string' ? card.video_id : '';
    case 'any': {
      if (!ctx.anyStrings) {
        const list = [];
        if (typeof card.title === 'string' && card.title) list.push(card.title);
        if (typeof card.channel_name === 'string' && card.channel_name) list.push(card.channel_name);
        if (typeof card.channel_id === 'string' && card.channel_id) list.push(card.channel_id);
        if (typeof card.video_id === 'string' && card.video_id) list.push(card.video_id);
        if (Array.isArray(card.badges)) {
          for (const b of card.badges) {
            if (typeof b === 'string' && b) list.push(b);
          }
        }
        if (rawNode && typeof rawNode === 'object') {
          collectReadableJsonStrings(rawNode, list);
        }
        ctx.anyStrings = list;
      }
      return ctx.anyStrings;
    }
    default:
      return null;
  }
}

/**
 * Evaluate a single unified rule operator (`is`, `is_not`, `contains`, `not_contains`, `gte`, `gt`, `lte`, `lt`, `progressive`, `regex`).
 *
 * @param {unknown} fieldVal
 * @param {string} op
 * @param {boolean | number | string} ruleVal
 * @returns {{ matched: boolean, steps: number }}
 */
function matchRuleOperator(fieldVal, op, ruleVal) {
  if (fieldVal === null || fieldVal === undefined) {
    return { matched: false, steps: 0 };
  }

  // Numeric operators
  if (op === 'gte' || op === 'gt' || op === 'lte' || op === 'lt' || op === 'progressive') {
    const numField = typeof fieldVal === 'number' ? fieldVal : Number(fieldVal);
    const numRule = typeof ruleVal === 'number' ? ruleVal : Number(ruleVal);
    if (!Number.isFinite(numField) || !Number.isFinite(numRule)) {
      return { matched: false, steps: 0 };
    }
    if (op === 'gte') return { matched: numField >= numRule, steps: 1 };
    if (op === 'gt') return { matched: numField > numRule, steps: 1 };
    if (op === 'lte') return { matched: numField <= numRule, steps: 1 };
    if (op === 'lt') return { matched: numField < numRule, steps: 1 };
    // progressive: active when value >= threshold; cap step count at 64 to prevent Math.pow overflow
    if (numField >= numRule) {
      return { matched: true, steps: Math.min(64, Math.max(1, Math.floor(numField - numRule + 1))) };
    }
    return { matched: false, steps: 0 };
  }

  // Boolean / exact equality (fail closed on mismatched operators)
  if (typeof fieldVal === 'boolean') {
    if (op !== 'is' && op !== 'is_not') return { matched: false, steps: 0 };
    const targetBool = typeof ruleVal === 'boolean' ? ruleVal : String(ruleVal).toLowerCase() === 'true';
    const eq = fieldVal === targetBool;
    return { matched: op === 'is_not' ? !eq : eq, steps: 1 };
  }

  if (typeof fieldVal === 'number') {
    if (op !== 'is' && op !== 'is_not') return { matched: false, steps: 0 };
    const numRule = typeof ruleVal === 'number' ? ruleVal : Number(ruleVal);
    if (!Number.isFinite(numRule)) return { matched: false, steps: 0 };
    const eq = fieldVal === numRule;
    return { matched: op === 'is_not' ? !eq : eq, steps: 1 };
  }

  // String or string[] matching
  const candidates = Array.isArray(fieldVal) ? fieldVal : [String(fieldVal)];
  const needleRaw = String(ruleVal ?? '').trim();
  if (!needleRaw) return { matched: false, steps: 0 };

  if (op === 'regex') {
    const re = getCachedRegex(needleRaw);
    if (!re) return { matched: false, steps: 0 };
    const hit = candidates.some((s) => {
      if (re.global || re.sticky) re.lastIndex = 0;
      return re.test(s);
    });
    return { matched: hit, steps: 1 };
  }

  // Support `|`-delimited OR terms in `contains` / `not_contains` / `is` / `is_not` without requiring regex
  const terms = needleRaw
    .split('|')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (terms.length === 0) return { matched: false, steps: 0 };

  if (op === 'is') {
    const hit = candidates.some((s) => terms.includes(s.trim().toLowerCase()));
    return { matched: hit, steps: 1 };
  }
  if (op === 'is_not') {
    const hit = candidates.every((s) => !terms.includes(s.trim().toLowerCase()));
    return { matched: hit, steps: 1 };
  }
  if (op === 'contains') {
    const hit = candidates.some((s) => {
      const lower = s.toLowerCase();
      return terms.some((t) => lower.includes(t));
    });
    return { matched: hit, steps: 1 };
  }
  if (op === 'not_contains') {
    const hit = candidates.every((s) => {
      const lower = s.toLowerCase();
      return terms.every((t) => !lower.includes(t));
    });
    return { matched: hit, steps: 1 };
  }

  return { matched: false, steps: 0 };
}

/**
 * Classify a drop rule into feedback-compatible outcome `{ status, reason }`.
 * Preserves `yt.feedback` invariant: only explicit channel / content text drops trigger feedback.
 * @param {Record<string, any>} rule
 * @param {Record<string, any> | undefined} historyEntry
 * @returns {{ status: 'history' | 'rules', reason: string }}
 */
function classifyDropRuleOutcome(rule, historyEntry) {
  if (rule.field === 'history.picked') {
    return { status: 'history', reason: 'picked' };
  }
  if (rule.field === 'history.loaded') {
    return { status: 'history', reason: `seen:${historyEntry?.seen_count ?? 0}` };
  }
  // Never fire constructive negative feedback on inverse whitelist-style rules (`is_not` / `not_contains`)
  if (rule.op === 'is_not' || rule.op === 'not_contains') {
    return { status: 'rules', reason: 'flag_rule' };
  }
  if (rule.field === 'channel') {
    return { status: 'rules', reason: 'block_channel' };
  }
  if (rule.field === 'title' || rule.field === 'any' || rule.field === 'tag') {
    return { status: 'rules', reason: 'content_rule' };
  }
  if (typeof rule.field === 'string' && rule.field.startsWith('spam.')) {
    return { status: 'rules', reason: 'spam_rule' };
  }
  return { status: 'rules', reason: 'flag_rule' };
}

/**
 * Deterministic priority for selecting the reported `effectiveDrop` when a card matches
 * multiple hard-drop rules, ensuring `yt.filter.evaluateBatch` is 100% independent of rule row order.
 * Priority: channel > content text (title/any/tag) > history > spam > flag.
 * @param {Array<Record<string, any>>} drops
 * @returns {Record<string, any> | null}
 */
function pickDeterministicDrop(drops) {
  if (!Array.isArray(drops) || drops.length === 0) return null;
  if (drops.length === 1) return drops[0];
  const rankOf = (r) => {
    const f = String(r?.field || '');
    if (f === 'channel') return 0;
    if (f === 'title' || f === 'any' || f === 'tag') return 1;
    if (f.startsWith('history.')) return 2;
    if (f.startsWith('spam.')) return 3;
    return 4;
  };
  let best = drops[0];
  let bestRank = rankOf(best);
  for (let i = 1; i < drops.length; i += 1) {
    const r = rankOf(drops[i]);
    if (r < bestRank || (r === bestRank && String(drops[i].id || '') < String(best.id || ''))) {
      best = drops[i];
      bestRank = r;
    }
  }
  return best;
}

/**
 * Normalize a rule value into a canonical comparison key for duplicate/conflict detection.
 * @param {unknown} val
 */
function canonicalRuleValue(val) {
  if (typeof val === 'boolean') return `bool:${val}`;
  if (typeof val === 'number' && Number.isFinite(val)) return `num:${val}`;
  return `str:${String(val ?? '').trim().toLowerCase()}`;
}

/**
 * Canonical numeric validation ranges for unified Rule Base numeric fields.
 * @type {Readonly<Record<string, { min: number, max: number, integer?: boolean }>>}
 */
export const RULE_NUM_RANGES = Object.freeze({
  watched_percent: { min: 0, max: 100, integer: true },
  views: { min: 0, max: 10000000000, integer: true },
  duration_sec: { min: 0, max: 86400, integer: true },
  age_hours: { min: 0, max: 175200, integer: false },
  'history.loaded': { min: 1, max: 100, integer: true },
  base_score: { min: 0, max: 100, integer: false },
  'spam.risk': { min: 0, max: 100, integer: false },
  'spam.title_bait': { min: 0, max: 100, integer: false },
  'spam.cluster_size': { min: 2, max: 50, integer: true },
  'spam.tag_stuffing': { min: 0, max: 100, integer: false },
  'spam.comment_skew': { min: 0, max: 100, integer: false },
});

const RULE_BOOL_FIELDS = new Set([
  'is_short',
  'is_ad',
  'is_mix',
  'is_live',
  'is_members_only',
  'history.picked',
]);

const RULE_TEXT_FIELDS = new Set(['title', 'channel', 'any', 'tag', 'video_id']);

/**
 * Validate a candidate rule entry against field type, numeric bounds, weight semantics,
 * regex syntax, and duplicate rules. Pure function (zero DOM/IO globals).
 *
 * @param {Record<string, any>} candidate
 * @param {Array<Record<string, any>>} [ruleTable]
 * @param {string | null} [ignoreId]
 * @returns {{ valid: boolean, code: string | null, fieldPart: 'value' | 'weight' | 'op' | 'rule' | null, params?: Record<string, string | number> }}
 */
export function validateRuleEntry(candidate, ruleTable = [], ignoreId = null) {
  if (!candidate || typeof candidate !== 'object') {
    return { valid: false, code: 'invalid_rule', fieldPart: 'rule' };
  }

  const { field, op, value, action, weight } = candidate;

  if (RULE_BOOL_FIELDS.has(field)) {
    if (op !== 'is' && op !== 'is_not') {
      return { valid: false, code: 'invalid_op', fieldPart: 'op' };
    }
    if (typeof value !== 'boolean') {
      return { valid: false, code: 'invalid_bool', fieldPart: 'value' };
    }
  } else if (Object.hasOwn(RULE_NUM_RANGES, field)) {
    const allowedNumOps = new Set(['gte', 'gt', 'lte', 'lt', 'is', 'progressive']);
    if (!allowedNumOps.has(op)) {
      return { valid: false, code: 'invalid_op', fieldPart: 'op' };
    }
    if (op === 'progressive' && action !== 'demote' && action !== 'boost') {
      return { valid: false, code: 'progressive_action_invalid', fieldPart: 'op' };
    }
    const num = typeof value === 'number' ? value : Number(String(value ?? '').trim());
    if (String(value ?? '').trim() === '' || !Number.isFinite(num)) {
      return { valid: false, code: 'invalid_number', fieldPart: 'value' };
    }
    const range = RULE_NUM_RANGES[field];
    if (range.integer && !Number.isInteger(num)) {
      return { valid: false, code: 'must_be_integer', fieldPart: 'value', params: { min: range.min, max: range.max } };
    }
    if (num < range.min || num > range.max) {
      return { valid: false, code: 'out_of_range', fieldPart: 'value', params: { min: range.min, max: range.max } };
    }
  } else if (RULE_TEXT_FIELDS.has(field)) {
    const allowedTextOps = new Set(['contains', 'not_contains', 'is', 'is_not', 'regex']);
    if (!allowedTextOps.has(op)) {
      return { valid: false, code: 'invalid_op', fieldPart: 'op' };
    }
    const str = String(value ?? '').trim();
    if (!str) {
      return { valid: false, code: 'empty_value', fieldPart: 'value' };
    }
    if (str.length > 300) {
      return { valid: false, code: 'text_too_long', fieldPart: 'value', params: { max: 300 } };
    }
    if (op === 'regex') {
      try {
        void compileRuleRegex(str);
      } catch (err) {
        return { valid: false, code: 'regex_syntax', fieldPart: 'value', params: { msg: err?.message || 'invalid' } };
      }
    } else {
      const terms = str.split('|').map((s) => s.trim());
      if (terms.some((t) => t.length === 0)) {
        return { valid: false, code: 'empty_pipe_term', fieldPart: 'value' };
      }
      if (field === 'video_id' && op === 'is' && terms.some((t) => /\s/.test(t))) {
        return { valid: false, code: 'invalid_video_id', fieldPart: 'value' };
      }
    }
  } else {
    return { valid: false, code: 'invalid_field', fieldPart: 'rule' };
  }

  // Weight % validation (100-point = 100% scale)
  if (action === 'boost' || action === 'demote') {
    const w = typeof weight === 'number' ? weight : Number(String(weight ?? '').trim());
    if (!Number.isFinite(w)) {
      return { valid: false, code: 'invalid_weight', fieldPart: 'weight' };
    }
    if (action === 'boost' && (w < 101 || w > 300)) {
      return { valid: false, code: 'boost_weight_range', fieldPart: 'weight', params: { min: 101, max: 300 } };
    }
    if (action === 'demote' && (w < 10 || w > 99)) {
      return { valid: false, code: 'demote_weight_range', fieldPart: 'weight', params: { min: 10, max: 99 } };
    }
  }

  if (Array.isArray(ruleTable) && ruleTable.length > 0 && findExactDuplicateRule(ruleTable, candidate, ignoreId)) {
    return { valid: false, code: 'duplicate_rule', fieldPart: 'rule' };
  }

  return { valid: true, code: null, fieldPart: null };
}

/**
 * Check whether an exact duplicate (`field + op + value + action`) already exists in `ruleTable`.
 * @param {Array<Record<string, any>>} ruleTable
 * @param {Record<string, any>} candidate
 * @param {string | null} [ignoreId]
 * @returns {Record<string, any> | null}
 */
export function findExactDuplicateRule(ruleTable, candidate, ignoreId = null) {
  if (!Array.isArray(ruleTable) || !candidate) return null;
  const cVal = canonicalRuleValue(candidate.value);
  for (const r of ruleTable) {
    if (!r || (ignoreId && r.id === ignoreId)) continue;
    if (
      r.field === candidate.field &&
      r.op === candidate.op &&
      r.action === candidate.action &&
      canonicalRuleValue(r.value) === cVal
    ) {
      return r;
    }
  }
  return null;
}

/**
 * Detect duplicates, direct action conflicts, contradictory all-drop logic, and hard-drop
 * shadowing across active rules in a unified `rule_table[]`. Pure function (zero DOM/IO).
 *
 * @param {Array<Record<string, any>>} ruleTable
 * @returns {Record<string, Array<{ kind: 'duplicate' | 'conflict' | 'contradiction' | 'shadowed', with_id: string, detail: string }>>}
 */
export function detectRuleConflicts(ruleTable) {
  /** @type {Record<string, Array<{ kind: 'duplicate' | 'conflict' | 'contradiction' | 'shadowed', with_id: string, detail: string }>>} */
  const issues = {};
  if (!Array.isArray(ruleTable)) return issues;

  const addIssue = (id, kind, withId, detail) => {
    if (!issues[id]) issues[id] = [];
    if (!issues[id].some((x) => x.kind === kind && x.with_id === withId)) {
      issues[id].push({ kind, with_id: withId, detail });
    }
  };

  const active = ruleTable.filter((r) => r && r.enabled);

  for (let i = 0; i < active.length; i += 1) {
    const a = active[i];
    const aVal = canonicalRuleValue(a.value);

    for (let j = i + 1; j < active.length; j += 1) {
      const b = active[j];
      if (a.field !== b.field) continue;
      const bVal = canonicalRuleValue(b.value);

      // 1. Exact duplicate (same field + op + value + action)
      if (a.op === b.op && aVal === bVal && a.action === b.action) {
        addIssue(a.id, 'duplicate', b.id, `Duplicate of ${b.id}`);
        addIssue(b.id, 'duplicate', a.id, `Duplicate of ${a.id}`);
        continue;
      }

      // 2. Same condition (field + op + value), opposing or shadowed actions
      if (a.op === b.op && aVal === bVal) {
        const aHardDrop = a.action === 'drop' && !a.soft;
        const bHardDrop = b.action === 'drop' && !b.soft;
        if (aHardDrop && b.action !== 'drop') {
          const kind = b.action === 'pin' ? 'conflict' : 'shadowed';
          addIssue(a.id, kind, b.id, `Hard drop overrides ${b.action} (${b.id})`);
          addIssue(b.id, kind, a.id, `Overridden by hard drop (${a.id})`);
        } else if (bHardDrop && a.action !== 'drop') {
          const kind = a.action === 'pin' ? 'conflict' : 'shadowed';
          addIssue(a.id, kind, b.id, `Overridden by hard drop (${b.id})`);
          addIssue(b.id, kind, a.id, `Hard drop overrides ${a.action} (${a.id})`);
        } else if (
          (a.action === 'boost' && b.action === 'demote') ||
          (a.action === 'demote' && b.action === 'boost')
        ) {
          addIssue(a.id, 'conflict', b.id, `Opposing boost/demote with ${b.id}`);
          addIssue(b.id, 'conflict', a.id, `Opposing boost/demote with ${a.id}`);
        } else if ((a.action === 'drop' && b.action !== 'drop') || (b.action === 'drop' && a.action !== 'drop')) {
          addIssue(a.id, 'conflict', b.id, `Action conflict (${a.action} vs ${b.action})`);
          addIssue(b.id, 'conflict', a.id, `Action conflict (${b.action} vs ${a.action})`);
        }
        continue;
      }

      // 3. Complementary/contradictory all-drop logic on same field & value
      if (a.action === 'drop' && b.action === 'drop') {
        const complementaryOps =
          aVal === bVal &&
          ((a.op === 'is' && b.op === 'is_not') ||
            (a.op === 'is_not' && b.op === 'is') ||
            (a.op === 'contains' && b.op === 'not_contains') ||
            (a.op === 'not_contains' && b.op === 'contains'));
        if (complementaryOps) {
          addIssue(a.id, 'contradiction', b.id, `Complementary drop rules cover all items (${b.id})`);
          addIssue(b.id, 'contradiction', a.id, `Complementary drop rules cover all items (${a.id})`);
          continue;
        }

        // Numeric range all-drop coverage (e.g. views < 1000 drop AND views > 500 drop)
        if (typeof a.value === 'number' && typeof b.value === 'number') {
          const isLower = (op) => op === 'lt' || op === 'lte';
          const isUpper = (op) => op === 'gt' || op === 'gte';
          let low = null;
          let high = null;
          if (isLower(a.op) && isUpper(b.op)) {
            low = a;
            high = b;
          } else if (isLower(b.op) && isUpper(a.op)) {
            low = b;
            high = a;
          }
          if (low && high) {
            const coversAll =
              low.value > high.value ||
              (low.value === high.value && (low.op === 'lte' || high.op === 'gte'));
            if (coversAll) {
              addIssue(a.id, 'contradiction', b.id, `Numeric drop ranges overlap all values (${b.id})`);
              addIssue(b.id, 'contradiction', a.id, `Numeric drop ranges overlap all values (${a.id})`);
            }
          }
        }
      }
    }
  }

  return issues;
}

/**
 * Legacy helper preserved for backward-compatible direct callers.
 * Evaluates a single card against `profile.rules` or `rule_table`.
 * @param {Record<string, any>} card
 * @param {Record<string, any>} rules
 * @param {Record<string, any> | undefined} rawNode
 */
export function matchFilterRules(card, rules, rawNode) {
  const synth = migrateLegacyProfile({ rules: rules || {}, history_cache: { enabled: false } });
  const [analysis] = analyzeBatchFeatures([card], {});
  const ctx = { card, historyEntry: null, historyEnabled: false, analysis, rawNode };
  for (const rule of synth.rule_table) {
    if (!rule.enabled || rule.action !== 'drop') continue;
    const val = resolveRuleFieldValue(ctx, rule.field);
    if (matchRuleOperator(val, rule.op, rule.value).matched) {
      return classifyDropRuleOutcome(rule, undefined).reason;
    }
  }
  return null;
}

export const MAX_SEEN_IN_PAGE = 2000;

/**
 * Create a `yt.filter` node owning per-page deduplication state (`seenInPage`, FIFO-capped)
 * and executing the unified dynamic+static Rule Base + 100-point weighted re-ranking pipeline.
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
   * Evaluate a batch of normalized `VideoCard` items across ALL active rules in the unified
   * `rule_table[]` (dynamic defaults + static custom rules), compute 100-point weighted scores,
   * apply Pin Shield + `[10%, 300%]` envelope + MMR diversity, and output both exclusions and
   * ranked surviving indices for single-pass JSON emission.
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
    const t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    const {
      scope,
      cards,
      history_entries: historyEntries,
      profile: rawProfile,
      raw_nodes_by_id: rawNodesById = {},
      raw_nodes_by_index: rawNodesByIndex = null,
    } = payload;

    const profile =
      Array.isArray(rawProfile?.rule_table) && rawProfile.rule_table.length > 0
        ? rawProfile
        : migrateLegacyProfile(rawProfile || {});

    const keptVideoIds = [];
    const excludedVideoIds = [];
    /** @type {number[]} */
    const excludedIndices = [];
    /** @type {Array<Record<string, any>>} */
    const outcomes = new Array(cards.length);
    /** @type {Array<{ original_index: number, video_id: string, dropped_by_rule_id: string | null, reason: string }>} */
    const dropped = [];
    const stats = {
      total: cards.length,
      kept: 0,
      excluded_duplicate: 0,
      excluded_history: 0,
      excluded_rules: 0,
    };

    const scopeEnabled = Boolean(profile?.scopes?.[scope]);
    if (!scopeEnabled) {
      const rankedIndices = [];
      for (let i = 0; i < cards.length; i += 1) {
        const card = cards[i];
        keptVideoIds.push(card.video_id);
        rankedIndices.push(i);
        rememberSeen(card.video_id);
        outcomes[i] = { status: 'kept', reason: 'scope_disabled' };
      }
      stats.kept = keptVideoIds.length;
      return {
        kept_video_ids: keptVideoIds,
        excluded_video_ids: excludedVideoIds,
        excluded_indices: excludedIndices,
        ranked_indices: rankedIndices,
        reranked: [],
        dropped,
        meta: { ranking_applied: false, pinned: 0, top5_avg_risk: 0, top10_tag_entropy: 0, elapsed_ms: 0 },
        outcomes,
        stats,
      };
    }

    // Step 1: Intra-page deduplication
    /** @type {number[]} */
    const uniqueIndices = [];
    /** @type {Array<Record<string, any>>} */
    const uniqueCards = [];
    for (let i = 0; i < cards.length; i += 1) {
      const id = cards[i].video_id;
      if (seenInPage.has(id)) {
        excludedVideoIds.push(id);
        excludedIndices.push(i);
        outcomes[i] = { status: 'duplicate', reason: 'intra_page' };
        dropped.push({ original_index: i, video_id: id, dropped_by_rule_id: 'intra_page_dedup', reason: 'intra_page' });
        stats.excluded_duplicate += 1;
        continue;
      }
      rememberSeen(id);
      uniqueIndices.push(i);
      uniqueCards.push(cards[i]);
    }

    // Step 2: 100-point batch feature scoring + Noisy-OR spam audit
    const rankingCfg = profile.ranking || {};
    const analyses = analyzeBatchFeatures(uniqueCards, rankingCfg);

    const historyEnabled = profile.history_cache?.enabled !== false;
    const activeRules = (Array.isArray(profile.rule_table) ? profile.rule_table : []).filter((r) => r && r.enabled);
    const jsonPathRules = Array.isArray(profile.rules?.exclude_json_paths) ? profile.rules.exclude_json_paths : [];

    // Step 3: Full-pass evaluation across ALL active rules in unified rule_table[]
    /** @type {Array<any>} */
    const survivingCandidates = [];

    for (let u = 0; u < uniqueCards.length; u += 1) {
      const origIdx = uniqueIndices[u];
      const card = uniqueCards[u];
      const id = card.video_id;
      const analysis = analyses[u];
      const historyEntry = historyEntries && Object.hasOwn(historyEntries, id) ? historyEntries[id] : undefined;
      const rawNode = rawNodesByIndex?.[origIdx] ?? rawNodesById[id];
      const ctx = { card, historyEntry, historyEnabled, analysis, rawNode, anyStrings: null };

      let pinned = false;
      /** @type {Array<Record<string, any>>} */
      const hardDrops = [];
      /** @type {Array<Record<string, any>>} */
      const softDrops = [];
      /** @type {string[]} */
      const matchedRules = [];
      let weightFactor = 1.0;

      for (const rule of activeRules) {
        const fieldVal = resolveRuleFieldValue(ctx, rule.field);
        const res = matchRuleOperator(fieldVal, rule.op, rule.value);
        if (!res.matched) continue;

        matchedRules.push(rule.id);

        if (rule.action === 'pin') {
          pinned = true;
        } else if (rule.action === 'drop') {
          if (rule.soft) {
            softDrops.push(rule);
          } else {
            hardDrops.push(rule);
          }
        } else if (rule.action === 'boost' || rule.action === 'demote') {
          const wPct = typeof rule.weight === 'number' && Number.isFinite(rule.weight) ? rule.weight : 100;
          const baseMult = clamp(wPct / 100, 0.1, 3.0);
          const rawStep = rule.op === 'progressive' ? Math.pow(baseMult, Math.min(res.steps, 64)) : baseMult;
          const stepMult = clamp(rawStep, 0.1, 3.0);
          weightFactor = clamp(weightFactor * stepMult, 0.01, 100.0);
        }
      }

      // Check legacy exclude_json_paths (hard drop)
      if (hardDrops.length === 0 && jsonPathRules.length > 0 && rawNode) {
        for (const jpRule of jsonPathRules) {
          if (jpRule && typeof jpRule.path === 'string' && matchesJsonPathRule(rawNode, jpRule)) {
            hardDrops.push({ id: `json_path:${jpRule.path}`, field: 'any', action: 'drop', soft: false });
            matchedRules.push(`json_path:${jpRule.path}`);
            break;
          }
        }
      }

      // Pin Shield: exempts soft fatigue/spam drops and enforces >= 72% demote floor
      const effectiveDrop = pickDeterministicDrop(hardDrops) || (!pinned ? pickDeterministicDrop(softDrops) : null);
      if (effectiveDrop) {
        const classified = classifyDropRuleOutcome(effectiveDrop, historyEntry);
        excludedVideoIds.push(id);
        excludedIndices.push(origIdx);
        outcomes[origIdx] = {
          status: classified.status,
          reason: classified.reason,
          score: analysis.base_score,
          rank_delta: null,
          spam_risk: analysis.spam_audit.risk,
          tier: null,
          pinned: false,
          matched_rules: matchedRules,
        };
        dropped.push({
          original_index: origIdx,
          video_id: id,
          dropped_by_rule_id: effectiveDrop.id || null,
          reason: classified.reason,
        });
        if (classified.status === 'history') {
          stats.excluded_history += 1;
        } else {
          stats.excluded_rules += 1;
        }
        continue;
      }

      if (pinned) {
        weightFactor = Math.max(0.72, weightFactor);
      }

      // Bounded multiplier envelope: [10%, 300%] (100% = neutral)
      const ruleWeightPct = round1(clamp(weightFactor * 100, 10, 300));
      const ctxScore = round1(analysis.base_score * (ruleWeightPct / 100));

      survivingCandidates.push({
        original_index: origIdx,
        video_id: id,
        pinned,
        base_score: analysis.base_score,
        rule_weight: ruleWeightPct,
        ctx_score: ctxScore,
        matched_rules: matchedRules,
        spam_audit: analysis.spam_audit,
        tokenSet: analysis.tokenSet,
        channelKey: analysis.channelKey,
      });
    }

    // Step 4: Re-ranking (Pin zone + MMR diversity + channel consecutive throttle) when enabled for scope
    const rankingApplied = Boolean(rankingCfg.enabled) && rankingCfg.scopes?.[scope] !== false;
    const ordered = rankingApplied
      ? rerankCandidatesMmr(survivingCandidates, rankingCfg.params || {})
      : survivingCandidates.map((c) => ({
          ...c,
          mmr_penalty: 0,
          final_score: c.ctx_score,
        }));

    // Map original rank within surviving list (1-based) to compute rank_delta
    /** @type {Map<number, number>} */
    const origRankMap = new Map();
    for (let idx = 0; idx < survivingCandidates.length; idx += 1) {
      origRankMap.set(survivingCandidates[idx].original_index, idx + 1);
    }

    const rankedIndices = [];
    const reranked = [];
    let pinnedCount = 0;

    for (let pos = 0; pos < ordered.length; pos += 1) {
      const item = ordered[pos];
      const origRank = origRankMap.get(item.original_index) || pos + 1;
      const newRank = pos + 1;
      const rankDelta = origRank - newRank;
      const tier = item.pinned
        ? 'pin'
        : item.final_score >= 70
          ? 'high'
          : item.final_score >= 40
            ? 'mid'
            : 'low';
      if (item.pinned) pinnedCount += 1;

      rankedIndices.push(item.original_index);
      keptVideoIds.push(item.video_id);
      reranked.push({
        original_index: item.original_index,
        video_id: item.video_id,
        original_rank: origRank,
        new_rank: newRank,
        rank_delta: rankDelta,
        tier,
        pinned: item.pinned,
        base_score: item.base_score,
        rule_weight: item.rule_weight,
        mmr_penalty: item.mmr_penalty,
        final_score: item.final_score,
        matched_rules: item.matched_rules,
        spam_audit: item.spam_audit,
      });

      outcomes[item.original_index] = {
        status: 'kept',
        reason: item.pinned ? 'pinned' : 'kept',
        score: item.final_score,
        rank_delta: rankDelta,
        spam_risk: item.spam_audit.risk,
        tier,
        pinned: item.pinned,
        matched_rules: item.matched_rules,
      };
    }

    const top5 = ordered.slice(0, 5);
    const top5AvgRisk =
      top5.length > 0 ? round1(top5.reduce((sum, x) => sum + x.spam_audit.risk, 0) / top5.length) : 0;
    const top10TagEntropy = computeTagEntropyBits(ordered, 10);
    const t1 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();

    stats.kept = keptVideoIds.length;
    return {
      kept_video_ids: keptVideoIds,
      excluded_video_ids: excludedVideoIds,
      excluded_indices: excludedIndices,
      ranked_indices: rankedIndices,
      reranked,
      dropped,
      meta: {
        ranking_applied: rankingApplied,
        pinned: pinnedCount,
        top5_avg_risk: top5AvgRisk,
        top10_tag_entropy: top10TagEntropy,
        elapsed_ms: round1(Math.max(0, t1 - t0)),
      },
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
