/**
 * @fileoverview `yt.filter` domain object (`class YtFilter`).
 * Encapsulates scoped `#dedup` (`PageDedupTracker`) and `#evaluator` (`RuleTableEvaluator`),
 * coordinating scoring, cluster spam audit, pure 3-action rules (`drop` / `boost` / `demote`),
 * dual history evaluation (`history.shown` vs `history.api_loaded`), and VideoRecord deltas.
 */

import { PageDedupTracker } from './dedup.mjs';
import { RuleTableEvaluator } from './rule-engine.mjs';
import { computeBatchBaseScores, computeBatchSpamSignals, rerankSurvivingCards } from './scoring.mjs';

const STATIC_FEEDBACK_FIELDS = new Set(['channel', 'title', 'any', 'tag', 'video_id']);
const POSITIVE_MATCH_OPS = new Set(['is', 'contains', 'regex']);
const HOUR_MS = 3600_000;

/**
 * Construct an updated `videoRecord` DTO delta for `yt.history.recordBatch`
 * without cross-importing internals from `src/yt/history/`.
 * @param {string} videoId
 * @param {Record<string, unknown> | null} stored
 * @param {{ title: string, channel_name: string, action: string, weight: number, matched_rules: string[], nowMs: number, ttlHours: number }} receipt
 */
function buildReceiptDeltaRecord(videoId, stored, receipt) {
  const s = stored && typeof stored === 'object' ? stored : {};
  const ttlMs = Math.max(1, Math.min(720, Math.round(receipt.ttlHours || 168))) * HOUR_MS;
  const now = receipt.nowMs;
  const prevFirst = typeof s.first_seen_at === 'number' && s.first_seen_at > 0 ? s.first_seen_at : now;
  return {
    video_id: videoId,
    title: receipt.title || (typeof s.title === 'string' ? s.title : ''),
    channel_name: receipt.channel_name || (typeof s.channel_name === 'string' ? s.channel_name : ''),
    api_count: Math.max(0, Number(s.api_count ?? 0)) + 1,
    shown_count: Math.max(0, Number(s.shown_count ?? 0)),
    first_seen_at: Math.min(prevFirst, now),
    last_seen_at: Math.max(Number(s.last_seen_at ?? 0), now),
    last_shown_at: Math.max(0, Number(s.last_shown_at ?? 0)),
    expires_at: Math.max(Number(s.expires_at ?? 0), now + ttlMs),
    picked: Boolean(s.picked),
    picked_at: Math.max(0, Number(s.picked_at ?? 0)),
    watched_percent: Math.max(0, Math.min(100, Math.round(Number(s.watched_percent ?? 0)))),
    watched_at: Math.max(0, Number(s.watched_at ?? 0)),
    blocked: Boolean(s.blocked),
    blocked_at: Math.max(0, Number(s.blocked_at ?? 0)),
    last_action: receipt.action,
    last_weight: Math.max(10, Math.min(300, Number(receipt.weight || 100))),
    last_rules: [...receipt.matched_rules],
    dropped_count: Math.max(0, Number(s.dropped_count ?? 0)) + (receipt.action === 'dropped' ? 1 : 0),
  };
}

/**
 * Stateful `yt.filter` domain class.
 */
export class YtFilter {
  /** @type {() => number} */
  #nowFn;
  /** @type {PageDedupTracker} */
  #dedup = new PageDedupTracker();
  /** @type {RuleTableEvaluator} */
  #evaluator = new RuleTableEvaluator();

  /**
   * @param {{ nowFn?: () => number }} [deps]
   */
  constructor({ nowFn = () => Date.now() } = {}) {
    this.#nowFn = nowFn;
  }

  /**
   * Evaluate a single batch of VideoCards against active FilterProfile & History VideoRecords.
   *
   * @param {{
   *   tab_id: number,
   *   scope: string,
   *   is_continuation?: boolean,
   *   is_reload_command?: boolean,
   *   cards: Record<string, unknown>[],
   *   profile: Record<string, unknown>,
   *   history_records?: Record<string, Record<string, unknown>>,
   *   now_ms?: number
   * }} params
   */
  evaluateBatch(params) {
    const tabId = Number(params.tab_id ?? -1);
    const scope = String(params.scope || 'home');
    const cards = Array.isArray(params.cards) ? params.cards : [];
    const profile = params.profile || {};
    const historyRecords = params.history_records && typeof params.history_records === 'object'
      ? params.history_records
      : {};
    const now = typeof params.now_ms === 'number' && Number.isFinite(params.now_ms)
      ? params.now_ms
      : this.#nowFn();
    const ttlHours = Number(profile.history_cache?.ttl_hours ?? 168);
    const ruleTable = Array.isArray(profile.rule_table) ? profile.rule_table : [];

    // `[F-20]`: Skip seenInPage mutation & rule filtering when scope is disabled
    if (!profile.scopes?.[scope]) {
      return {
        excluded_indices: [],
        decisions: [],
        history_records_delta: [],
        feedback_candidates: [],
        stats: {
          received: cards.length,
          kept: cards.length,
          ranked: 0,
          filtered: 0,
          boosted: 0,
          demoted: 0,
          by_rule: {},
        },
      };
    }

    // Reset page dedup on initial load or SPA/chip reload commands (`[F-07]`)
    if (!params.is_continuation || params.is_reload_command) {
      this.#dedup.resetPage(tabId);
    }

    const { baseScores, tokenSets } = computeBatchBaseScores(cards, profile.ranking || {});
    const spamSignals = computeBatchSpamSignals(cards, tokenSets);
    const compiledRules = this.#evaluator.compileRules(ruleTable);

    /** @type {number[]} */
    const excludedIndices = [];
    /** @type {Record<string, unknown>[]} */
    const decisions = [];
    /** @type {Record<string, unknown>[]} */
    const feedbackCandidates = [];
    /** @type {Record<string, number>} */
    const byRule = {};
    /** @type {Map<string, Record<string, unknown>>} */
    const deltaByVideoId = new Map();

    const surviving = [];
    let keptCount = 0;
    let filteredCount = 0;
    let boostedCount = 0;
    let demotedCount = 0;

    const fbCfg = profile.feedback || {};

    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      const videoId = String(card.video_id || '');
      const baseScore = baseScores[i] ?? 50;
      const spam = spamSignals[i] || { risk: 0, cluster_size: 1, tag_stuffing: 0, comment_skew: 0 };
      const stored = videoId && historyRecords[videoId] ? historyRecords[videoId] : null;
      const priorShown = Number(stored?.shown_count ?? 0);
      const arrivalApi = Number(stored?.api_count ?? 0) + 1;

      if (!card.is_ad && videoId && this.#dedup.hasSeen(tabId, videoId)) {
        excludedIndices.push(i);
        filteredCount += 1;
        byRule.intra_page_dedup = (byRule.intra_page_dedup || 0) + 1;
        decisions.push({
          index: i,
          video_id: videoId,
          title: String(card.title || ''),
          channel_name: String(card.channel_name || ''),
          action: 'dropped',
          weight: 100,
          reason: 'intra_page_dedup',
          matched_rules: ['intra_page_dedup'],
          base_score: baseScore,
          rule_multiplier: 1,
          mmr_penalty: 0,
          final_score: baseScore,
          spam_risk: spam.risk,
          original_rank: i,
          new_rank: i,
          api_count: Number(stored?.api_count ?? 1),
          shown_count: priorShown,
        });
        continue;
      }

      if (!card.is_ad && videoId) {
        this.#dedup.markSeen(tabId, videoId);
      }

      const evalRes = this.#evaluator.evaluateCard(compiledRules, {
        card,
        record: stored,
        base_score: baseScore,
        spam,
      });

      for (const rid of evalRes.matched_rules) {
        byRule[rid] = (byRule[rid] || 0) + 1;
      }

      const action = evalRes.action;
      if (evalRes.dropped) {
        excludedIndices.push(i);
        filteredCount += 1;
      } else {
        keptCount += 1;
        if (action === 'boosted') boostedCount += 1;
        else if (action === 'demoted') demotedCount += 1;

        surviving.push({
          decisionIdx: decisions.length,
          index: i,
          channel_key: String(card.channel_id || card.channel_name || '').toLowerCase(),
          ctx_score: baseScore * evalRes.multiplier,
          tokens: tokenSets[i],
        });
      }

      if (!card.is_ad && videoId && !deltaByVideoId.has(videoId)) {
        deltaByVideoId.set(
          videoId,
          buildReceiptDeltaRecord(videoId, stored, {
            title: String(card.title || ''),
            channel_name: String(card.channel_name || ''),
            action,
            weight: evalRes.weight,
            matched_rules: evalRes.matched_rules,
            nowMs: now,
            ttlHours,
          }),
        );
      }

      if (
        evalRes.dropped &&
        evalRes.drop_rule &&
        fbCfg.enabled &&
        !card.is_ad &&
        videoId &&
        card.feedback_tokens &&
        typeof card.feedback_tokens === 'object' &&
        STATIC_FEEDBACK_FIELDS.has(evalRes.drop_rule.field) &&
        POSITIVE_MATCH_OPS.has(evalRes.drop_rule.op)
      ) {
        const chTok = card.feedback_tokens.dont_recommend_channel;
        const niTok = card.feedback_tokens.not_interested;
        if (evalRes.drop_rule.field === 'channel' && fbCfg.on_block_channel && card.channel_id && typeof chTok === 'string' && chTok.length > 0) {
          feedbackCandidates.push({
            video_id: videoId,
            channel_id: String(card.channel_id),
            feedback_type: 'dont_recommend_channel',
            feedback_token: chTok,
            reason: `rule:${evalRes.drop_rule.id}`,
          });
        } else if (evalRes.drop_rule.field !== 'channel' && fbCfg.on_filter_rules && typeof niTok === 'string' && niTok.length > 0) {
          feedbackCandidates.push({
            video_id: videoId,
            feedback_type: 'not_interested',
            feedback_token: niTok,
            reason: `rule:${evalRes.drop_rule.id}`,
          });
        }
      }

      decisions.push({
        index: i,
        video_id: videoId || `idx_${i}`,
        title: String(card.title || ''),
        channel_name: String(card.channel_name || ''),
        action,
        weight: evalRes.weight,
        reason: evalRes.drop_rule
          ? evalRes.drop_rule.id
          : evalRes.matched_rules.length > 0
            ? evalRes.matched_rules.join(',')
            : 'kept',
        matched_rules: evalRes.matched_rules,
        base_score: baseScore,
        rule_multiplier: evalRes.multiplier,
        mmr_penalty: 0,
        final_score: Math.round(baseScore * evalRes.multiplier * 100) / 100,
        spam_risk: spam.risk,
        original_rank: i,
        new_rank: i,
        api_count: !card.is_ad && videoId ? arrivalApi : 0,
        shown_count: priorShown,
      });
    }

    let rankedIndices;
    let rankedCount = 0;
    const rankingActive = Boolean(profile.ranking?.enabled && profile.ranking?.scopes?.[scope]);
    if (rankingActive && surviving.length > 1) {
      const { ordered } = rerankSurvivingCards(surviving, profile.ranking?.params || {});
      rankedIndices = ordered.map((o) => o.index);
      rankedCount = ordered.length;
      const byIndex = new Map(surviving.map((s) => [s.index, s.decisionIdx]));
      for (let rIdx = 0; rIdx < ordered.length; rIdx += 1) {
        const o = ordered[rIdx];
        const dIdx = byIndex.get(o.index);
        if (dIdx !== undefined && decisions[dIdx]) {
          decisions[dIdx].mmr_penalty = o.mmr_penalty;
          decisions[dIdx].final_score = o.final_score;
          decisions[dIdx].new_rank = rIdx;
        }
      }
    } else if (surviving.length > 0) {
      rankedIndices = surviving.map((s) => s.index);
      rankedCount = 0;
    }

    return {
      excluded_indices: excludedIndices,
      ...(rankedIndices ? { ranked_indices: rankedIndices } : {}),
      decisions,
      history_records_delta: [...deltaByVideoId.values()],
      feedback_candidates: feedbackCandidates,
      stats: {
        received: cards.length,
        kept: keptCount,
        ranked: rankedCount,
        filtered: filteredCount,
        boosted: boostedCount,
        demoted: demotedCount,
        by_rule: byRule,
      },
    };
  }

  resetPage({ tab_id }) {
    return this.#dedup.resetPage(tab_id);
  }

  exportState(params) {
    return this.#dedup.exportState(params?.tab_id);
  }

  hydrateState({ tabs }) {
    return this.#dedup.hydrateState(tabs);
  }
}

/**
 * Factory helper preserving `createYtFilter` compatibility.
 * @param {ConstructorParameters<typeof YtFilter>[0]} [deps]
 */
export function createYtFilter(deps) {
  return new YtFilter(deps);
}
