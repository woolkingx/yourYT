/**
 * Pure 100-point (= 100%) feature scoring, Noisy-OR spam audit, cross-channel
 * coordination detection, and Pin-zone + MMR diversity re-ranking engine.
 * Zero DOM / browser / Node globals (`src/domain/` purity invariant).
 */

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'have', 'are',
  'was', 'not', 'but', 'you', 'how', 'why', 'what', 'when', 'where', 'who',
  'all', 'can', 'will', 'just', 'more', 'out', 'new', 'now', 'video', 'official',
  'full', 'part', 'ep', 'vs', 'ft', 'feat',
]);

const DEFAULT_WEIGHTS = Object.freeze({
  views: 20,
  velocity: 30,
  engagement: 15,
  recency: 25,
  tags: 0,
  duration: 10,
});

/**
 * Clamp a number into `[min, max]`, preserving `+Infinity -> max` and `-Infinity / NaN -> min`.
 * @param {number} n
 * @param {number} min
 * @param {number} max
 */
export function clamp(n, min, max) {
  if (n === Infinity) return max;
  if (!Number.isFinite(n)) return min;
  return n < min ? min : n > max ? max : n;
}

/**
 * Round to 1 decimal place.
 * @param {number} n
 */
export function round1(n) {
  return Math.round(n * 10) / 10;
}

/**
 * Extract normalized semantic tokens/tags from a card's title and explicit tags.
 * @param {Record<string, any>} card
 * @returns {{ explicitTags: string[], derivedTags: string[], allTags: string[], tokenSet: Set<string> }}
 */
export function extractCardTags(card) {
  const explicitTags = Array.isArray(card.tags)
    ? card.tags
        .filter((t) => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim().toLowerCase())
    : [];

  const title = typeof card.title === 'string' ? card.title : '';
  /** @type {Set<string>} */
  const tokenSet = new Set();

  // Extract explicit #hashtags
  const hashMatches = title.match(/#([\p{L}\p{N}_-]{2,32})/gu) || [];
  for (const hm of hashMatches) {
    tokenSet.add(hm.slice(1).toLowerCase());
  }

  // Extract Latin/alphanumeric words (>= 2 chars)
  const latinMatches = title.toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,30}/g) || [];
  for (const w of latinMatches) {
    if (!STOPWORDS.has(w) && !/^\d+$/.test(w)) {
      tokenSet.add(w);
    }
  }

  // Extract CJK chunks and bigrams for resilient Chinese/Japanese/Korean similarity & tag matching
  const cjkChunks = title.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu) || [];
  for (const chunk of cjkChunks) {
    if (chunk.length <= 6) {
      tokenSet.add(chunk);
    }
    const maxLen = Math.min(chunk.length, 24);
    for (let i = 0; i + 2 <= maxLen; i += 1) {
      tokenSet.add(chunk.slice(i, i + 2));
    }
  }

  const derivedTags = Array.from(tokenSet);
  const allTags = explicitTags.length > 0 ? Array.from(new Set([...explicitTags, ...derivedTags])) : derivedTags;
  return { explicitTags, derivedTags, allTags, tokenSet };
}

/**
 * Compute linear-interpolated percentile `p` (`0..1`) on a pre-sorted numeric array.
 * @param {number[]} sorted
 * @param {number} p
 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = clamp(p, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Winsorized `[P5..P95]` Min-Max normalization to `[0, 1]` with safe `n < 4` & zero-span degeneration.
 * @param {Array<number | null>} rawValues
 * @returns {Array<number | null>}
 */
export function winsorizedNormalize(rawValues) {
  const valid = rawValues.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return rawValues.map(() => null);
  if (valid.length === 1) return rawValues.map((v) => (typeof v === 'number' && Number.isFinite(v) ? 0.5 : null));

  const sorted = [...valid].sort((a, b) => a - b);
  const lo = sorted.length >= 4 ? percentile(sorted, 0.05) : sorted[0];
  const hi = sorted.length >= 4 ? percentile(sorted, 0.95) : sorted[sorted.length - 1];
  const span = hi - lo;

  if (span <= 1e-9) {
    return rawValues.map((v) => (typeof v === 'number' && Number.isFinite(v) ? 0.5 : null));
  }

  return rawValues.map((v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    const clamped = clamp(v, lo, hi);
    return (clamped - lo) / span;
  });
}

/**
 * Compute Jaccard similarity between two token Sets.
 * @param {Set<string>} a
 * @param {Set<string>} b
 * @returns {{ jaccard: number, shared: number }}
 */
function tokenJaccard(a, b) {
  if (a.size === 0 || b.size === 0) return { jaccard: 0, shared: 0 };
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const t of small) {
    if (large.has(t)) shared += 1;
  }
  const union = a.size + b.size - shared;
  return { jaccard: union > 0 ? shared / union : 0, shared };
}

/**
 * Compute median of a numeric array.
 * @param {number[]} values
 */
function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return percentile(sorted, 0.5);
}

/**
 * Stable channel identifier for diversity & coordination checks.
 * @param {Record<string, any>} card
 */
function getChannelKey(card) {
  if (typeof card.channel_id === 'string' && card.channel_id) return card.channel_id;
  if (typeof card.channel_name === 'string' && card.channel_name && card.channel_name !== 'Unknown') {
    return card.channel_name.toLowerCase();
  }
  return `anon:${card.video_id}`;
}

/**
 * Score duration sweet-spot utility in `[0, 1]`.
 * Respects user-configured `minSweetSec` down to `0` (only applying the `< 65s` low-utility
 * penalty when the video is shorter than the configured sweet-spot minimum).
 * @param {number | null} durationSec
 * @param {number} minSweetSec
 * @param {number} maxSweetSec
 * @returns {number | null}
 */
function computeDurationUtility(durationSec, minSweetSec, maxSweetSec) {
  if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec < 0) return null;
  const minS = Math.max(0, minSweetSec);
  const maxS = Math.max(minS + 1, maxSweetSec);
  if (durationSec >= minS && durationSec <= maxS) return 1.0;
  if (durationSec < minS) {
    if (durationSec < 65 && minS >= 65) return 0.15;
    const floor = minS >= 65 ? 65 : 0;
    const t = (durationSec - floor) / Math.max(1, minS - floor);
    return 0.35 + 0.65 * clamp(t, 0, 1);
  }
  const overRatio = (durationSec - maxS) / 7200;
  return Math.max(0.45, 1.0 - 0.55 * clamp(overRatio, 0, 1));
}

/**
 * Compute tag-stuffing score (`0..100`) only when explicit tags are available (0 on home feeds).
 * @param {string[]} explicitTags
 * @param {Set<string>} titleTokens
 * @returns {number}
 */
function computeTagStuffingScore(explicitTags, titleTokens) {
  if (explicitTags.length < 12) return 0;
  let overlap = 0;
  for (const tag of explicitTags) {
    const words = tag.split(/\s+/);
    if (words.some((w) => titleTokens.has(w))) {
      overlap += 1;
    }
  }
  const unrelatedRatio = 1 - overlap / explicitTags.length;
  const excessFactor = clamp((explicitTags.length - 10) / 20, 0, 1);
  return round1(clamp(unrelatedRatio * excessFactor * 100, 0, 100));
}

/**
 * Compute batch-level 100-point `base_score`, normalized tags, and Noisy-OR `spam_audit` for every card.
 *
 * @param {Array<Record<string, any>>} cards
 * @param {Record<string, any>} [rankingConfig]
 * @returns {Array<{
 *   base_score: number,
 *   tags: string[],
 *   tokenSet: Set<string>,
 *   channelKey: string,
 *   spam_audit: { risk: number, title_bait: number, tag_stuffing: number, comment_skew: number, cluster_size: number }
 * }>}
 */
export function analyzeBatchFeatures(cards, rankingConfig = {}) {
  const n = cards.length;
  if (n === 0) return [];

  const weightsCfg = { ...DEFAULT_WEIGHTS, ...(rankingConfig.weights || {}) };
  const params = rankingConfig.params || {};
  const halfLife = typeof params.half_life_hours === 'number' && params.half_life_hours > 0 ? params.half_life_hours : 72;
  const durMin = typeof params.duration_min_sec === 'number' ? params.duration_min_sec : 480;
  const durMax = typeof params.duration_max_sec === 'number' ? params.duration_max_sec : 2700;
  const preferredTags = params.preferred_tags && typeof params.preferred_tags === 'object' ? params.preferred_tags : {};
  const hasPreferredTags = Object.keys(preferredTags).length > 0;

  const tagInfos = cards.map((c) => extractCardTags(c));
  const channelKeys = cards.map((c) => getChannelKey(c));

  // Precompute batch engagement & comment/like medians (only if likes/comments exist)
  const rawEngRates = [];
  const rawCommentLikeRatios = [];
  for (const c of cards) {
    if (typeof c.likes === 'number' && typeof c.views === 'number' && c.views > 0) {
      const comments = typeof c.comments === 'number' ? c.comments : 0;
      rawEngRates.push((c.likes + 2 * comments) / c.views);
      if (typeof c.comments === 'number' && c.likes > 0) {
        rawCommentLikeRatios.push(c.comments / c.likes);
      }
    }
  }
  const batchEngMean = rawEngRates.length > 0 ? rawEngRates.reduce((a, b) => a + b, 0) / rawEngRates.length : 0.03;
  const batchEngMedian = rawEngRates.length > 0 ? median(rawEngRates) : 0.03;
  const batchCommentRatioMedian = rawCommentLikeRatios.length > 0 ? median(rawCommentLikeRatios) : 0.1;

  // Raw 6 dimensions
  const rawViews = [];
  const rawVelocity = [];
  const rawEngagement = [];
  const normRecency = [];
  const normTags = [];
  const normDuration = [];

  for (let i = 0; i < n; i += 1) {
    const c = cards[i];
    const views = typeof c.views === 'number' && Number.isFinite(c.views) && c.views >= 0 ? c.views : null;
    const age =
      typeof c.published_age_hours === 'number' && Number.isFinite(c.published_age_hours) && c.published_age_hours >= 0
        ? c.published_age_hours
        : null;

    rawViews.push(views !== null ? Math.log10(views + 1) : null);
    rawVelocity.push(views !== null && age !== null ? Math.log10(views / Math.pow(age + 4, 0.85) + 1) : null);

    if (typeof c.likes === 'number' && views !== null && views > 0) {
      const comments = typeof c.comments === 'number' ? c.comments : 0;
      rawEngagement.push((c.likes + 2 * comments + 2000 * batchEngMean) / (views + 2000));
    } else {
      rawEngagement.push(null);
    }

    normRecency.push(age !== null ? Math.pow(0.5, age / halfLife) : null);

    if (hasPreferredTags) {
      let hitSum = 0;
      const titleLower = typeof c.title === 'string' ? c.title.toLowerCase() : '';
      const tagInfo = tagInfos[i];
      for (const [tagKey, rawW] of Object.entries(preferredTags)) {
        const w = typeof rawW === 'number' && Number.isFinite(rawW) ? rawW / 100 : 0;
        if (!tagKey || w <= 0) continue;
        const needle = tagKey.toLowerCase();
        if (tagInfo.tokenSet.has(needle) || titleLower.includes(needle)) {
          hitSum += w;
        }
      }
      normTags.push(hitSum / (hitSum + 1.5));
    } else {
      normTags.push(null);
    }

    normDuration.push(computeDurationUtility(c.duration_sec, durMin, durMax));
  }

  const normViews = winsorizedNormalize(rawViews);
  const normVelocity = winsorizedNormalize(rawVelocity);
  const normEngagement = winsorizedNormalize(rawEngagement);

  // Cross-channel coordinated flood cluster detection within batch (symmetric upper-triangle)
  const clusterChannelSets = Array.from({ length: n }, (_, i) => new Set([channelKeys[i]]));
  for (let i = 0; i < n; i += 1) {
    const setI = tagInfos[i].tokenSet;
    if (setI.size < 3) continue;
    for (let j = i + 1; j < n; j += 1) {
      if (channelKeys[i] === channelKeys[j]) continue;
      const setJ = tagInfos[j].tokenSet;
      if (setJ.size < 3) continue;
      // Fast Jaccard upper bound: min(|A|, |B|) / max(|A|, |B|) < 0.52 cannot reach 0.52
      const minSz = setI.size < setJ.size ? setI.size : setJ.size;
      const maxSz = setI.size > setJ.size ? setI.size : setJ.size;
      if (minSz / maxSz < 0.52) continue;
      const { jaccard, shared } = tokenJaccard(setI, setJ);
      if (shared >= 3 && jaccard >= 0.52) {
        clusterChannelSets[i].add(channelKeys[j]);
        clusterChannelSets[j].add(channelKeys[i]);
      }
    }
  }
  const clusterSizes = clusterChannelSets.map((s) => s.size);

  // Assemble per-card 100-point base_score & Noisy-OR spam_audit
  const results = [];
  for (let i = 0; i < n; i += 1) {
    const c = cards[i];
    const dims = [
      [weightsCfg.views, normViews[i]],
      [weightsCfg.velocity, normVelocity[i]],
      [weightsCfg.engagement, normEngagement[i]],
      [weightsCfg.recency, normRecency[i]],
      [weightsCfg.tags, normTags[i]],
      [weightsCfg.duration, normDuration[i]],
    ];

    let weightSum = 0;
    let weightedAcc = 0;
    for (const [w, x] of dims) {
      if (typeof w === 'number' && w > 0 && typeof x === 'number' && Number.isFinite(x)) {
        weightSum += w;
        weightedAcc += w * x;
      }
    }
    const baseScore = weightSum > 0 ? round1(clamp((weightedAcc / weightSum) * 100, 0, 100)) : 50;

    // Title/keyword rules are owned exclusively by unified rule_table[] (no hidden scoring heuristics)
    const titleBait = 0;
    const tagStuffing = computeTagStuffingScore(tagInfos[i].explicitTags, tagInfos[i].tokenSet);

    let commentSkew = 0;
    if (typeof c.likes === 'number' && typeof c.views === 'number' && c.views >= 5000) {
      const comments = typeof c.comments === 'number' ? c.comments : 0;
      const engRate = (c.likes + 2 * comments) / c.views;
      if (batchEngMedian > 0 && engRate < 0.25 * batchEngMedian) {
        commentSkew = Math.max(commentSkew, 70);
      }
      if (c.likes > 0 && comments >= 50 && batchCommentRatioMedian > 0) {
        const ratio = comments / c.likes;
        if (ratio > 3 * batchCommentRatioMedian) {
          commentSkew = Math.max(commentSkew, clamp((ratio / (3 * batchCommentRatioMedian)) * 45, 45, 95));
        }
      }
    }
    commentSkew = round1(commentSkew);

    const clusterSize = clusterSizes[i];
    const rBait = titleBait / 100;
    const rStuff = tagStuffing / 100;
    const rSkew = commentSkew / 100;
    const rCluster = clusterSize >= 3 ? clamp((clusterSize - 2) * 0.45, 0, 1) : 0;

    // Noisy-OR composite risk (0..100)
    const noisyOr =
      1 -
      (1 - 0.85 * rBait) *
        (1 - 0.7 * rStuff) *
        (1 - 0.8 * rSkew) *
        (1 - 0.85 * rCluster);
    const risk = round1(clamp(noisyOr * 100, 0, 100));

    results.push({
      base_score: baseScore,
      tags: tagInfos[i].allTags,
      tokenSet: tagInfos[i].tokenSet,
      channelKey: channelKeys[i],
      spam_audit: {
        risk,
        title_bait: titleBait,
        tag_stuffing: tagStuffing,
        comment_skew: commentSkew,
        cluster_size: clusterSize,
      },
    });
  }

  return results;
}

/**
 * Compute Shannon entropy (bits) of tags across the top-K reranked items.
 * @param {Array<{ tokenSet: Set<string> }>} items
 * @param {number} [topK]
 */
export function computeTagEntropyBits(items, topK = 10) {
  const slice = items.slice(0, topK);
  /** @type {Map<string, number>} */
  const counts = new Map();
  let total = 0;
  for (const item of slice) {
    let added = 0;
    for (const t of item.tokenSet) {
      counts.set(t, (counts.get(t) || 0) + 1);
      total += 1;
      added += 1;
      if (added >= 6) break;
    }
  }
  if (total === 0) return 0;
  let entropy = 0;
  for (const c of counts.values()) {
    const p = c / total;
    entropy -= p * Math.log2(p);
  }
  return round1(entropy);
}

/**
 * Re-rank surviving candidates using Pin Protection Zone + MMR diversity + same-channel consecutive throttle.
 *
 * @param {Array<{
 *   original_index: number,
 *   video_id: string,
 *   pinned: boolean,
 *   base_score: number,
 *   rule_weight: number,
 *   ctx_score: number,
 *   matched_rules: string[],
 *   spam_audit: { risk: number, title_bait: number, tag_stuffing: number, comment_skew: number, cluster_size: number },
 *   tokenSet: Set<string>,
 *   channelKey: string
 * }>} candidates
 * @param {{ mmr_lambda?: number, max_consecutive_channel?: number }} [params]
 */
export function rerankCandidatesMmr(candidates, params = {}) {
  const lambdaPct = typeof params.mmr_lambda === 'number' ? clamp(params.mmr_lambda, 0, 100) : 70;
  const lambda = lambdaPct / 100;
  const maxConsecChannel =
    typeof params.max_consecutive_channel === 'number' && params.max_consecutive_channel >= 1
      ? Math.round(params.max_consecutive_channel)
      : 2;

  const pinned = candidates
    .filter((c) => c.pinned)
    .sort((a, b) => b.ctx_score - a.ctx_score || a.original_index - b.original_index);
  const organicPool = candidates.filter((c) => !c.pinned);

  const selected = [];
  for (const p of pinned) {
    selected.push({
      ...p,
      mmr_penalty: 0,
      final_score: round1(p.ctx_score),
    });
  }

  if (organicPool.length > 0) {
    const maxCtx = Math.max(1, ...organicPool.map((c) => c.ctx_score));
    const remaining = organicPool.map((c) => {
      // Seed initial max similarity against any pinned items already placed
      let maxSim = 0;
      for (let p = 0; p < selected.length; p += 1) {
        const { jaccard } = tokenJaccard(c.tokenSet, selected[p].tokenSet);
        if (jaccard > maxSim) maxSim = jaccard;
      }
      return { cand: c, maxSim };
    });

    while (remaining.length > 0) {
      // Check trailing consecutive channel streak
      let streakChannel = null;
      let streakLen = 0;
      for (let k = selected.length - 1; k >= 0; k -= 1) {
        const ch = selected[k].channelKey;
        if (streakChannel === null) {
          streakChannel = ch;
          streakLen = 1;
        } else if (ch === streakChannel) {
          streakLen += 1;
        } else {
          break;
        }
      }
      const hasAlternativeChannel =
        streakLen >= maxConsecChannel && remaining.some((r) => r.cand.channelKey !== streakChannel);

      let bestIdx = -1;
      let bestObj = -Infinity;
      let bestPenaltyPct = 0;

      for (let i = 0; i < remaining.length; i += 1) {
        const { cand, maxSim } = remaining[i];
        // Strictly enforce max_consecutive_channel whenever an alternative channel is available
        if (hasAlternativeChannel && cand.channelKey === streakChannel) continue;
        const normRel = cand.ctx_score / maxCtx;
        const mmrObj = lambda * normRel - (1 - lambda) * maxSim;
        const penaltyPct = clamp((1 - lambda) * maxSim * 100, 0, 100);

        if (
          bestIdx === -1 ||
          mmrObj > bestObj + 1e-9 ||
          (Math.abs(mmrObj - bestObj) <= 1e-9 && cand.original_index < remaining[bestIdx].cand.original_index)
        ) {
          bestObj = mmrObj;
          bestIdx = i;
          bestPenaltyPct = penaltyPct;
        }
      }
      if (bestIdx === -1) bestIdx = 0;

      const [{ cand: picked }] = remaining.splice(bestIdx, 1);
      const finalScore = round1(Math.max(0, picked.ctx_score * (1 - bestPenaltyPct / 100)));
      selected.push({
        ...picked,
        mmr_penalty: round1(bestPenaltyPct),
        final_score: finalScore,
      });

      // Incrementally update maxSim for remaining items against the newly picked item (O(N) per step)
      if (1 - lambda > 0) {
        for (let i = 0; i < remaining.length; i += 1) {
          const { jaccard } = tokenJaccard(remaining[i].cand.tokenSet, picked.tokenSet);
          if (jaccard > remaining[i].maxSim) {
            remaining[i].maxSim = jaccard;
          }
        }
      }
    }
  }

  return selected;
}
