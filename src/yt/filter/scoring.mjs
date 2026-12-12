/**
 * @fileoverview 100-point Scoring, Winsorized [P5..P95] normalization,
 * sub-quadratic inverted-index cluster spam detection, and uniform MMR + channel-throttled reranking (`yt.filter`).
 */

const TOKEN_RE = /[\p{L}\p{N}]{2,}/gu;

/**
 * Clamp finite number or fallback.
 * @param {unknown} v
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampFinite(v, min, max, fallback) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
}

/**
 * Extract normalized token set for a card (title + explicit/derived tags).
 * @param {Record<string, unknown>} card
 * @returns {Set<string>}
 */
export function tokenizeCardText(card) {
  const tokens = new Set();
  const text = `${card.title || ''} ${(Array.isArray(card.tags) ? card.tags : []).join(' ')}`.toLowerCase();
  const matches = text.match(TOKEN_RE);
  if (matches) {
    for (const tok of matches) {
      if (tok.length >= 2) tokens.add(tok);
    }
  }
  return tokens;
}

/**
 * Jaccard similarity on precomputed token sets.
 * @param {Set<string>} a
 * @param {Set<string>} b
 * @returns {number}
 */
export function jaccardSets(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let small = a;
  let large = b;
  if (a.size > b.size) {
    small = b;
    large = a;
  }
  let inter = 0;
  for (const t of small) {
    if (large.has(t)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Compute median of finite numbers.
 * @param {number[]} values
 * @returns {number}
 */
function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Winsorized [P5..P95] Min-Max normalization mapped into [0, 1].
 * @param {(number | null)[]} values
 * @returns {(number | null)[]}
 */
export function winsorizedNormalize(values) {
  const finite = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (finite.length === 0) return values.map(() => null);
  const sorted = [...finite].sort((a, b) => a - b);
  const loIdx = Math.floor((sorted.length - 1) * 0.05);
  const hiIdx = Math.ceil((sorted.length - 1) * 0.95);
  const lo = sorted[loIdx];
  const hi = sorted[hiIdx];
  const span = hi - lo;

  return values.map((v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    if (span <= 1e-12) return 0.5;
    const clamped = Math.max(lo, Math.min(hi, v));
    return (clamped - lo) / span;
  });
}

/**
 * Duration utility curve in [0, 1].
 * Shorts (<65s) get 0.15; target sweet spot [durMin..durMax] gets 1.0.
 * @param {number | null | undefined} durSec
 * @param {number} durMin
 * @param {number} durMax
 * @returns {number | null}
 */
function computeDurationUtility(durSec, durMin, durMax) {
  if (typeof durSec !== 'number' || !Number.isFinite(durSec) || durSec < 0) return null;
  if (durSec < 65) return 0.15;
  if (durSec >= durMin && durSec <= durMax) return 1.0;
  if (durSec < durMin) {
    const ratio = (durSec - 65) / Math.max(1, durMin - 65);
    return 0.4 + 0.6 * Math.max(0, ratio);
  }
  const overRatio = Math.min(1, (durSec - durMax) / Math.max(600, durMax));
  return Math.max(0.35, 1.0 - 0.55 * overRatio);
}

/**
 * Compute objective 5-feature `base_score` (0..100 scale) for each card in the batch.
 * Automatically renormalizes feature weights when `likes`/`comments` or other optional fields are absent.
 *
 * @param {Record<string, unknown>[]} cards
 * @param {Record<string, unknown>} rankingConfig
 * @returns {{ baseScores: number[], tokenSets: Set<string>[] }}
 */
export function computeBatchBaseScores(cards, rankingConfig = {}) {
  const weightsIn = rankingConfig.weights && typeof rankingConfig.weights === 'object' ? rankingConfig.weights : {};
  const paramsIn = rankingConfig.params && typeof rankingConfig.params === 'object' ? rankingConfig.params : {};

  const halfLife = clampFinite(paramsIn.half_life_hours, 1, 720, 72);
  const durMin = clampFinite(paramsIn.duration_min_sec, 0, 14400, 480);
  const durMax = clampFinite(paramsIn.duration_max_sec, Math.max(60, durMin), 28800, 2700);

  const wViews = clampFinite(weightsIn.views, 0, 100, 20);
  const wVel = clampFinite(weightsIn.velocity, 0, 100, 35);
  const wEng = clampFinite(weightsIn.engagement, 0, 100, 15);
  const wRec = clampFinite(weightsIn.recency, 0, 100, 20);
  const wDur = clampFinite(weightsIn.duration, 0, 100, 10);

  const rawViews = [];
  const rawVelocity = [];
  const rawRecency = [];
  const rawDuration = [];
  const engPairs = [];
  const tokenSets = [];

  for (const c of cards) {
    tokenSets.push(tokenizeCardText(c));
    const views = typeof c.views === 'number' && Number.isFinite(c.views) && c.views >= 0 ? c.views : null;
    const age = typeof c.published_age_hours === 'number' && Number.isFinite(c.published_age_hours) && c.published_age_hours >= 0
      ? c.published_age_hours
      : null;

    rawViews.push(views !== null ? Math.log10(views + 1) : null);
    rawVelocity.push(views !== null && age !== null ? Math.log10(views / Math.pow(age + 4, 0.85) + 1) : null);
    rawRecency.push(age !== null ? Math.pow(0.5, age / halfLife) : null);
    rawDuration.push(computeDurationUtility(c.duration_sec, durMin, durMax));

    const likes = typeof c.likes === 'number' && Number.isFinite(c.likes) && c.likes >= 0 ? c.likes : null;
    const comments = typeof c.comments === 'number' && Number.isFinite(c.comments) && c.comments >= 0 ? c.comments : null;
    if (views !== null && likes !== null) {
      engPairs.push((likes + 2 * (comments ?? 0)) / Math.max(1, views));
    }
  }

  const muEng = median(engPairs);
  const rawEng = cards.map((c) => {
    const views = typeof c.views === 'number' && Number.isFinite(c.views) && c.views >= 0 ? c.views : null;
    const likes = typeof c.likes === 'number' && Number.isFinite(c.likes) && c.likes >= 0 ? c.likes : null;
    const comments = typeof c.comments === 'number' && Number.isFinite(c.comments) && c.comments >= 0 ? c.comments : 0;
    if (views === null || likes === null) return null;
    return (likes + 2 * comments + 2000 * muEng) / (views + 2000);
  });

  const normViews = winsorizedNormalize(rawViews);
  const normVel = winsorizedNormalize(rawVelocity);
  const normEng = winsorizedNormalize(rawEng);
  const normRec = winsorizedNormalize(rawRecency);

  const baseScores = cards.map((_, i) => {
    const dims = [
      [wViews, normViews[i]],
      [wVel, normVel[i]],
      [wEng, normEng[i]],
      [wRec, normRec[i]],
      [wDur, rawDuration[i]],
    ];
    let weightSum = 0;
    let scoreSum = 0;
    for (const [w, val] of dims) {
      if (w > 0 && typeof val === 'number' && Number.isFinite(val)) {
        weightSum += w;
        scoreSum += w * val;
      }
    }
    if (weightSum <= 0) return 50;
    return Math.round((scoreSum / weightSum) * 10000) / 100;
  });

  return { baseScores, tokenSets };
}

/**
 * Compute structural batch spam signals (`risk`, `cluster_size`, `tag_stuffing`, `comment_skew`)
 * using an inverted token-bucket index to avoid full O(N^2) scans `[F-19]`.
 * Zero `title_bait` heuristics — clickbait keywords live purely in `rule_table[]`.
 *
 * @param {Record<string, unknown>[]} cards
 * @param {Set<string>[]} [precomputedTokens]
 * @returns {{ risk: number, cluster_size: number, tag_stuffing: number, comment_skew: number }[]}
 */
export function computeBatchSpamSignals(cards, precomputedTokens) {
  const n = cards.length;
  const tokenSets = precomputedTokens || cards.map((c) => tokenizeCardText(c));
  const titleTokenSets = cards.map((c) => {
    const s = new Set();
    const m = String(c.title || '').toLowerCase().match(TOKEN_RE);
    if (m) for (const t of m) s.add(t);
    return s;
  });

  // Batch interaction median for ghost-buy / astroturf detection
  const engRates = [];
  for (const c of cards) {
    if (
      typeof c.views === 'number' &&
      Number.isFinite(c.views) &&
      c.views > 0 &&
      typeof c.likes === 'number' &&
      Number.isFinite(c.likes) &&
      c.likes >= 0
    ) {
      const comments = typeof c.comments === 'number' && Number.isFinite(c.comments) && c.comments >= 0 ? c.comments : 0;
      engRates.push((c.likes + 2 * comments) / c.views);
    }
  }
  const medEng = median(engRates);

  // Inverted index: token -> indices sharing that token
  /** @type {Map<string, number[]>} */
  const inverted = new Map();
  for (let i = 0; i < n; i += 1) {
    for (const tok of titleTokenSets[i]) {
      let arr = inverted.get(tok);
      if (!arr) {
        arr = [];
        inverted.set(tok, arr);
      }
      arr.push(i);
    }
  }

  // Count distinct channels overlapping each card above similarity threshold
  const maxPostingFreq = Math.max(4, Math.floor(n * 0.65));
  /** @type {Set<string>[]} */
  const clusterChannels = Array.from({ length: n }, (_, i) => {
    const ch = String(cards[i]?.channel_id || cards[i]?.channel_name || `idx_${i}`).toLowerCase();
    return new Set([ch]);
  });

  /** @type {Map<number, number>} */
  const overlapCounter = new Map();
  for (let i = 0; i < n; i += 1) {
    const ti = titleTokenSets[i];
    if (ti.size < 2) continue;
    overlapCounter.clear();

    for (const tok of ti) {
      const postings = inverted.get(tok);
      if (!postings || postings.length <= 1 || postings.length > maxPostingFreq) continue;
      for (const j of postings) {
        if (j <= i) continue;
        overlapCounter.set(j, (overlapCounter.get(j) || 0) + 1);
      }
    }

    const chi = String(cards[i]?.channel_id || cards[i]?.channel_name || `idx_${i}`).toLowerCase();
    for (const [j, shared] of overlapCounter.entries()) {
      if (shared < 2) continue;
      const chj = String(cards[j]?.channel_id || cards[j]?.channel_name || `idx_${j}`).toLowerCase();
      if (chi === chj) continue;
      const sim = jaccardSets(ti, titleTokenSets[j]);
      if (sim >= 0.45) {
        clusterChannels[i].add(chj);
        clusterChannels[j].add(chi);
      }
    }
  }

  return cards.map((c, i) => {
    const clusterSize = clusterChannels[i].size;
    const clusterRisk = clusterSize >= 3 ? Math.min(1, (clusterSize - 2) * 0.35) : 0;

    // Tag stuffing only if explicit card.tags[] exist
    let tagStuffing = 0;
    const tags = Array.isArray(c.tags) ? c.tags : [];
    if (tags.length >= 10) {
      const titleTokens = titleTokenSets[i];
      let matchCount = 0;
      for (const tg of tags) {
        const tgLow = String(tg).toLowerCase();
        if (titleTokens.has(tgLow) || String(c.title || '').toLowerCase().includes(tgLow)) {
          matchCount += 1;
        }
      }
      const overlapRatio = matchCount / tags.length;
      if (overlapRatio < 0.25) {
        tagStuffing = Math.min(1, ((tags.length - 8) / 14) * (1 - overlapRatio));
      }
    }

    // Comment/like skew only when likes & comments exist (`Number.isFinite`)
    let commentSkew = 0;
    const views = typeof c.views === 'number' && Number.isFinite(c.views) && c.views >= 0 ? c.views : null;
    const likes = typeof c.likes === 'number' && Number.isFinite(c.likes) && c.likes >= 0 ? c.likes : null;
    const comments = typeof c.comments === 'number' && Number.isFinite(c.comments) && c.comments >= 0 ? c.comments : null;
    if (views !== null && likes !== null) {
      if (views >= 25_000 && medEng > 0) {
        const rate = (likes + 2 * (comments ?? 0)) / views;
        if (rate < 0.25 * medEng) {
          commentSkew = Math.max(commentSkew, Math.min(1, 0.55 + (0.25 * medEng - rate) / Math.max(1e-6, medEng)));
        }
      }
      if (comments !== null && comments >= 40 && likes > 0 && comments / likes > 0.65) {
        commentSkew = Math.max(commentSkew, Math.min(1, ((comments / likes) - 0.65) / 1.5));
      }
    }

    // Noisy-OR composite risk on 0..100 scale
    const prod =
      (1 - 0.85 * clusterRisk) *
      (1 - 0.65 * tagStuffing) *
      (1 - 0.75 * commentSkew);
    const risk = Math.round((1 - prod) * 10000) / 100;

    return {
      risk: Math.max(0, Math.min(100, risk)),
      cluster_size: clusterSize,
      tag_stuffing: Math.round(tagStuffing * 10000) / 100,
      comment_skew: Math.round(commentSkew * 10000) / 100,
    };
  });
}

/**
 * Uniform MMR diversity + same-channel consecutive throttling over all surviving cards.
 * Strictly zero `pin` or Pin-Shield split zones (`[INV-01]`).
 *
 * @param {{
 *   index: number,
 *   channel_key: string,
 *   ctx_score: number,
 *   tokens: Set<string>
 * }[]} candidates
 * @param {{ mmr_lambda?: number, max_consecutive_channel?: number }} [params]
 * @returns {{ ordered: { index: number, mmr_penalty: number, final_score: number }[] }}
 */
export function rerankSurvivingCards(candidates, params = {}) {
  const mmrLambda = clampFinite(params.mmr_lambda, 0, 100, 70) / 100;
  const maxConsec = Math.max(1, Math.min(10, Math.round(clampFinite(params.max_consecutive_channel, 1, 10, 2))));
  const invLambdaPenalty = (1 - mmrLambda) * 100;

  const pool = candidates.map((c) => ({
    index: c.index,
    channel_key: c.channel_key || '',
    baseWeighted: mmrLambda * (Number.isFinite(c.ctx_score) ? c.ctx_score : 0),
    tokens: c.tokens,
    maxSim: 0,
  }));

  /** @type {{ index: number, mmr_penalty: number, final_score: number }[]} */
  const ordered = [];
  let streakChannel = '';
  let streakCount = 0;

  while (pool.length > 0) {
    let bestPos = 0;
    let bestFinal = -Infinity;
    let bestPenalty = 0;

    for (let i = 0; i < pool.length; i += 1) {
      const cand = pool[i];
      const channelOverCap = cand.channel_key !== '' && cand.channel_key === streakChannel && streakCount >= maxConsec;
      const simPen = invLambdaPenalty * cand.maxSim;
      const mmrPenalty = simPen + (channelOverCap ? 35 : 0);
      const finalScore = cand.baseWeighted - mmrPenalty;

      if (finalScore > bestFinal) {
        bestFinal = finalScore;
        bestPos = i;
        bestPenalty = Math.round(mmrPenalty * 100) / 100;
      }
    }

    const chosen = pool[bestPos];
    const lastIdx = pool.length - 1;
    if (bestPos !== lastIdx) pool[bestPos] = pool[lastIdx];
    pool.pop();

    if (chosen.channel_key && chosen.channel_key === streakChannel) {
      streakCount += 1;
    } else {
      streakChannel = chosen.channel_key;
      streakCount = 1;
    }

    ordered.push({
      index: chosen.index,
      mmr_penalty: bestPenalty,
      final_score: Math.round((Number.isFinite(bestFinal) ? bestFinal : 0) * 100) / 100,
    });

    // Incremental update against newly chosen item (`O(N^2 / 2)` instead of `12 * O(N^2 / 2)`)
    if (invLambdaPenalty > 0 && chosen.tokens.size > 0) {
      for (let i = 0; i < pool.length; i += 1) {
        const cand = pool[i];
        const sim = jaccardSets(cand.tokens, chosen.tokens);
        if (sim > cand.maxSim) cand.maxSim = sim;
      }
    }
  }

  return { ordered };
}
