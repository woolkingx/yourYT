/**
 * `yt.adapter` node: delegates structured JSON parsing and stripping to the typed
 * `yt-feed-ast.mjs` (Parse -> Transform -> Emit) engine and BCP-47 `yt-locale-parser.mjs`.
 */

import {
  emitStrippedJson,
  emitTransformedJson,
  extractYtText,
  hasContinuationEnvelope,
  parseDurationSec,
  parseFeedDocument,
} from './yt-feed-ast.mjs';
import {
  parseRelativeAgeHoursWithLocale,
  parseViewsWithLocale,
} from './yt-locale-parser.mjs';

export { extractYtText, hasContinuationEnvelope, parseDurationSec, parseFeedDocument, emitStrippedJson, emitTransformedJson };

/**
 * Normalize localized view count text to integer (defaults to `'en'`, pass BCP-47 `locale` when known).
 * @param {string} text
 * @param {string} [locale]
 * @returns {number | null}
 */
export function parseViewsText(text, locale = 'en') {
  return parseViewsWithLocale(text, locale);
}

/**
 * Normalize localized relative publish time text to hours (defaults to `'en'`, pass BCP-47 `locale` when known).
 * @param {string} text
 * @param {string} [locale]
 * @returns {number | null}
 */
export function parsePublishedAgeHours(text, locale = 'en') {
  return parseRelativeAgeHoursWithLocale(text, locale);
}

/**
 * Parse a YouTube JSON payload into normalized cards, raw nodes (by index and by ID),
 * continuation token, and AST.
 * @param {{ scope: 'home' | 'watch_next' | 'search' | 'subscriptions', raw_json: Record<string, any>, locale?: string }} payload
 */
export function extractCardsWithRaw(payload) {
  const ast = parseFeedDocument(payload);
  /** @type {Record<string, Record<string, any>>} */
  const rawNodesById = {};
  const rawNodes = [];
  const cards = [];
  for (const node of ast.cards) {
    cards.push(node.card);
    rawNodes.push(node.rawNode);
    if (!Object.hasOwn(rawNodesById, node.card.video_id)) {
      rawNodesById[node.card.video_id] = node.rawNode;
    }
  }
  const continuationToken = ast.continuations.length > 0 ? ast.continuations[0].token : null;
  return {
    cards,
    continuation_token: continuationToken,
    raw_nodes: rawNodes,
    raw_nodes_by_id: rawNodesById,
    ast,
  };
}

/**
 * `yt.adapter` node implementing schema-compliant `extractCards` and `stripCards`.
 */
export const ytAdapter = Object.freeze({
  /**
   * @param {{ scope: 'home' | 'watch_next' | 'search' | 'subscriptions', raw_json: Record<string, any>, locale?: string | null }} payload
   */
  extractCards(payload) {
    const { cards, continuation_token: continuationToken } = extractCardsWithRaw({
      scope: payload.scope,
      raw_json: payload.raw_json,
      locale: payload.locale || undefined,
    });
    return { cards, continuation_token: continuationToken };
  },

  /**
   * Remove excluded video/ad containers from `raw_json` via bottom-up AST coordinates.
   * Always preserves `continuationItemRenderer` nodes so native YouTube scroll advances cleanly.
   * @param {{ scope: 'home' | 'watch_next' | 'search' | 'subscriptions', raw_json: Record<string, any>, exclude_video_ids: string[], exclude_indices?: number[], locale?: string | null }} payload
   */
  stripCards(payload) {
    const ast = parseFeedDocument({
      scope: payload.scope,
      raw_json: payload.raw_json,
      locale: payload.locale || undefined,
    });
    return emitStrippedJson(
      payload.raw_json,
      ast,
      payload.exclude_video_ids,
      payload.exclude_indices || null,
    );
  },
});
