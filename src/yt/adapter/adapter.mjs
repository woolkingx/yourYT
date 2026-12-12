/**
 * @fileoverview `yt.adapter` domain object (`class YtAdapter`).
 * Owns request classification, single-parse card/AST extraction (`extractCards`),
 * and AST-guided HTML/JSON response transformation (`transformFeed`).
 */

import { emitTransformedJson, parseFeedDocument } from './feed-ast.mjs';
import {
  extractYtcfgApiContext,
  locateInitialData,
  parseHtmlDocumentAst,
  serializeJsonForInlineScript,
} from './html-patcher.mjs';
import { normalizeLocaleTag } from './locale-parser.mjs';
import { classifyYouTubeRequest, looksLikeNonTargetBrowseJson } from './request-classifier.mjs';

const MAX_CONTEXT_CACHE = 24;

/**
 * Stateful `yt.adapter` domain object with `#private` AST context cache.
 */
export class YtAdapter {
  /** @type {((ctx: { context?: Record<string, unknown>, api_key?: string | null }) => void) | null} */
  #onApiContext;
  /** @type {number} */
  #seq = 1;
  /** @type {Map<string, { kind: 'main_frame_html' | 'api_json', rawText: string, rawJson: Record<string, unknown>, ast: ReturnType<typeof parseFeedDocument>, initialSpan?: { start: number, end: number } }>} */
  #contextCache = new Map();

  /**
   * @param {{
   *   onApiContext?: (ctx: { context?: Record<string, unknown>, api_key?: string | null }) => void
   * }} [deps]
   */
  constructor({ onApiContext = null } = {}) {
    this.#onApiContext = typeof onApiContext === 'function' ? onApiContext : null;
  }

  #putContext(entry) {
    const token = `ctx_${this.#seq++}`;
    if (this.#contextCache.size >= MAX_CONTEXT_CACHE) {
      const oldest = this.#contextCache.keys().next().value;
      if (oldest !== undefined) this.#contextCache.delete(oldest);
    }
    this.#contextCache.set(token, entry);
    return token;
  }

  /**
   * Classify a YouTube request (`yt.adapter.classifyRequest`).
   * @param {{ url: string, request_type: string, method?: string, page_url?: string, body_json?: Record<string, unknown> | null, tab_scope?: string | null }} params
   */
  classifyRequest(params) {
    const res = classifyYouTubeRequest(params);
    return {
      matched: res.matched,
      ...(res.kind ? { kind: res.kind } : {}),
      ...(res.scope ? { scope: res.scope } : {}),
      ...(res.target ? { target: res.target } : {}),
      ...(res.is_continuation !== undefined ? { is_continuation: res.is_continuation } : {}),
      ...(res.explicit_scope !== undefined ? { explicit_scope: res.explicit_scope } : {}),
    };
  }

  /**
   * Parse `main_frame_html` or `api_json` once into VideoCard[] and cache AST handle (`yt.adapter.extractCards`).
   * @param {{ kind: 'main_frame_html' | 'api_json', scope: string, raw_text: string, request_url?: string, locale?: string }} params
   */
  extractCards(params) {
    const { kind, scope, raw_text: rawText } = params;

    if (kind === 'main_frame_html') {
      if (this.#onApiContext) {
        const ytcfgCtx = extractYtcfgApiContext(rawText);
        if (ytcfgCtx?.context) this.#onApiContext(ytcfgCtx);
      }
      const located = locateInitialData(rawText);
      if (!located) {
        return {
          cards: [],
          extracted_count: 0,
          is_continuation: false,
          is_reload_command: false,
          passthrough: true,
          passthrough_reason: 'missing_initial_data',
        };
      }
      const htmlAst = parseHtmlDocumentAst(rawText);
      const locale = normalizeLocaleTag(params.locale || htmlAst.htmlLang || 'en');
      const ast = parseFeedDocument({ scope, raw_json: located.data, locale });
      const cards = ast.cards.map((n) => n.card);
      const token = this.#putContext({
        kind,
        rawText,
        rawJson: located.data,
        ast,
        initialSpan: { start: located.start, end: located.end },
      });

      return {
        cards,
        extracted_count: cards.length,
        is_continuation: Boolean(ast.isContinuation),
        is_reload_command: Boolean(ast.isReloadCommand),
        locale,
        context_token: token,
        passthrough: false,
      };
    }

    if (kind === 'api_json') {
      const trimmed = String(rawText || '').trimStart();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        return {
          cards: [],
          extracted_count: 0,
          is_continuation: false,
          is_reload_command: false,
          passthrough: true,
          passthrough_reason: 'non_json_body',
        };
      }
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return {
          cards: [],
          extracted_count: 0,
          is_continuation: false,
          is_reload_command: false,
          passthrough: true,
          passthrough_reason: 'malformed_json',
        };
      }
      if (!parsed || typeof parsed !== 'object') {
        return {
          cards: [],
          extracted_count: 0,
          is_continuation: false,
          is_reload_command: false,
          passthrough: true,
          passthrough_reason: 'non_object_json',
        };
      }

      const prelimAst = parseFeedDocument({
        scope,
        raw_json: parsed,
        locale: normalizeLocaleTag(params.locale || 'en'),
      });

      if (!prelimAst.isContinuation && looksLikeNonTargetBrowseJson(parsed, false)) {
        return {
          cards: [],
          extracted_count: 0,
          is_continuation: false,
          is_reload_command: false,
          passthrough: true,
          passthrough_reason: 'non_target_browse_page',
        };
      }

      const cards = prelimAst.cards.map((n) => n.card);
      const token = this.#putContext({
        kind,
        rawText,
        rawJson: parsed,
        ast: prelimAst,
      });

      return {
        cards,
        extracted_count: cards.length,
        is_continuation: Boolean(prelimAst.isContinuation),
        is_reload_command: Boolean(prelimAst.isReloadCommand),
        locale: prelimAst.locale,
        context_token: token,
        passthrough: false,
      };
    }

    throw new Error(`Unsupported adapter extractCards kind: ${kind}`);
  }

  /**
   * Apply exclusions (`exclude_indices`) and slot-preserving reordering (`ranked_indices`)
   * using cached AST context (or standalone `raw_text` parse) (`yt.adapter.transformFeed`).
   *
   * @param {{
   *   context_token?: string,
   *   kind: 'main_frame_html' | 'api_json',
   *   raw_text?: string,
   *   exclude_indices: number[],
   *   ranked_indices?: number[],
   *   preserve_continuation?: boolean
   * }} params
   */
  transformFeed(params) {
    const excludeIndices = Array.isArray(params.exclude_indices) ? params.exclude_indices : [];
    const rankedIndices = Array.isArray(params.ranked_indices) ? params.ranked_indices : null;

    let ctx = params.context_token ? this.#contextCache.get(params.context_token) : null;
    if (params.context_token) {
      this.#contextCache.delete(params.context_token);
    }

    if (!ctx) {
      if (typeof params.raw_text !== 'string') {
        return { modified: false, removed_count: 0, reordered_count: 0 };
      }
      if (params.kind === 'main_frame_html') {
        const located = locateInitialData(params.raw_text);
        if (!located) return { modified: false, removed_count: 0, reordered_count: 0 };
        const htmlAst = parseHtmlDocumentAst(params.raw_text);
        const ast = parseFeedDocument({
          scope: 'home',
          raw_json: located.data,
          locale: normalizeLocaleTag(htmlAst.htmlLang || 'en'),
        });
        ctx = {
          kind: 'main_frame_html',
          rawText: params.raw_text,
          rawJson: located.data,
          ast,
          initialSpan: { start: located.start, end: located.end },
        };
      } else {
        const parsed = JSON.parse(params.raw_text);
        const ast = parseFeedDocument({ scope: 'home', raw_json: parsed, locale: 'en' });
        ctx = { kind: 'api_json', rawText: params.raw_text, rawJson: parsed, ast };
      }
    }

    const needTransform = excludeIndices.length > 0 || (Array.isArray(rankedIndices) && rankedIndices.length > 1);
    if (!needTransform) {
      return { modified: false, removed_count: 0, reordered_count: 0 };
    }

    const { raw_json, removed_count, reordered_count } = emitTransformedJson(
      ctx.rawJson,
      ctx.ast,
      [],
      excludeIndices,
      rankedIndices,
    );

    if (removed_count === 0 && reordered_count === 0) {
      return { modified: false, removed_count: 0, reordered_count: 0 };
    }

    if (ctx.kind === 'main_frame_html' && ctx.initialSpan) {
      const serialized = serializeJsonForInlineScript(raw_json);
      const outputText =
        ctx.rawText.slice(0, ctx.initialSpan.start) +
        serialized +
        ctx.rawText.slice(ctx.initialSpan.end);
      return {
        modified: true,
        output_text: outputText,
        removed_count,
        reordered_count,
      };
    }

    return {
      modified: true,
      output_text: JSON.stringify(raw_json),
      removed_count,
      reordered_count,
    };
  }
}

/**
 * Factory helper preserving `createYtAdapter` compatibility.
 * @param {ConstructorParameters<typeof YtAdapter>[0]} [deps]
 */
export function createYtAdapter(deps) {
  return new YtAdapter(deps);
}
