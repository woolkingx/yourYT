/**
 * @fileoverview Declarative UI rule metadata & pure CSP-safe DOM builder helpers.
 * Mirrors `schemas/filter-profile.schema.json` contract without importing `src/yt/`.
 */

export const FIELD_SPECS = [
  { field: 'is_short', kind: 'boolean', labelKey: 'f_is_short' },
  { field: 'is_ad', kind: 'boolean', labelKey: 'f_is_ad' },
  { field: 'is_mix', kind: 'boolean', labelKey: 'f_is_mix' },
  { field: 'is_live', kind: 'boolean', labelKey: 'f_is_live' },
  { field: 'is_members_only', kind: 'boolean', labelKey: 'f_is_members_only' },
  { field: 'is_subscribed', kind: 'boolean', labelKey: 'f_is_subscribed' },
  { field: 'watched_percent', kind: 'number', labelKey: 'f_watched_percent', min: 0, max: 100 },
  { field: 'views', kind: 'number', labelKey: 'f_views', min: 0, max: 1_000_000_000_000 },
  { field: 'duration_sec', kind: 'number', labelKey: 'f_duration_sec', min: 0, max: 864000 },
  { field: 'age_hours', kind: 'number', labelKey: 'f_age_hours', min: 0, max: 87600 },
  { field: 'history.shown', kind: 'number', progressive: true, labelKey: 'f_history_shown', min: 0, max: 1000 },
  { field: 'history.api_loaded', kind: 'number', progressive: true, labelKey: 'f_history_api_loaded', min: 1, max: 1000 },
  { field: 'history.picked', kind: 'boolean', labelKey: 'f_history_picked' },
  { field: 'history.watched', kind: 'number', labelKey: 'f_history_watched', min: 0, max: 100 },
  { field: 'history.blocked', kind: 'boolean', labelKey: 'f_history_blocked' },
  { field: 'history.last_action', kind: 'enum', labelKey: 'f_history_last_action', options: ['kept', 'boosted', 'demoted', 'dropped'] },
  { field: 'history.dropped_count', kind: 'number', progressive: true, labelKey: 'f_history_dropped_count', min: 0, max: 1000 },
  { field: 'base_score', kind: 'number', labelKey: 'f_base_score', min: 0, max: 100 },
  { field: 'spam.risk', kind: 'number', labelKey: 'f_spam_risk', min: 0, max: 100 },
  { field: 'spam.cluster_size', kind: 'number', labelKey: 'f_spam_cluster_size', min: 1, max: 100 },
  { field: 'spam.tag_stuffing', kind: 'number', labelKey: 'f_spam_tag_stuffing', min: 0, max: 100 },
  { field: 'spam.comment_skew', kind: 'number', labelKey: 'f_spam_comment_skew', min: 0, max: 100 },
  { field: 'title', kind: 'text', labelKey: 'f_title' },
  { field: 'channel', kind: 'text', labelKey: 'f_channel' },
  { field: 'any', kind: 'text', labelKey: 'f_any' },
  { field: 'tag', kind: 'text', labelKey: 'f_tag' },
  { field: 'video_id', kind: 'text', labelKey: 'f_video_id' },
];

export const FIELD_SPEC_MAP = new Map(FIELD_SPECS.map((s) => [s.field, s]));

export const RULE_ACTIONS = [
  { action: 'drop', labelKey: 'act_drop', defaultWeight: 100 },
  { action: 'boost', labelKey: 'act_boost', defaultWeight: 150 },
  { action: 'demote', labelKey: 'act_demote', defaultWeight: 70 },
];

/**
 * Determine legal operators for a field without importing domain files.
 * @param {string} field
 * @returns {string[]}
 */
export function getOpsForUiField(field) {
  const spec = FIELD_SPEC_MAP.get(field);
  if (!spec) return ['contains', 'is'];
  if (spec.kind === 'boolean' || spec.kind === 'enum') return ['is', 'is_not'];
  if (spec.kind === 'number') {
    return spec.progressive ? ['gte', 'gt', 'lte', 'lt', 'progressive'] : ['gte', 'gt', 'lte', 'lt'];
  }
  return ['contains', 'not_contains', 'is', 'is_not', 'regex'];
}

/**
 * Remove all child nodes safely (`textContent` / DOM removal only).
 * @param {Element | null} node
 */
export function clearChildren(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

/**
 * Create a DOM element safely using properties/attributes (never `innerHTML`).
 * @param {string} tag
 * @param {Record<string, unknown>} [attrs]
 * @param {(Node | string | null | undefined)[]} [children]
 * @returns {HTMLElement}
 */
export function createEl(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'className') el.className = String(v);
    else if (k === 'textContent') el.textContent = String(v);
    else if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
      }
    } else if (k in el && typeof v === 'boolean') {
      el[k] = v;
    } else {
      el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    el.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
}

/**
 * Format millisecond epoch timestamp concisely in local time.
 * @param {number} ts
 * @returns {string}
 */
export function formatLocalTime(ts) {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '—';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
}
