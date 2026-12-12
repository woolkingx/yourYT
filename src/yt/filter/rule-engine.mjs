/**
 * @fileoverview Unified 3-action flat Rule Table evaluator (`class RuleTableEvaluator`, `yt.filter`).
 * Supports strictly `drop` / `boost` (101–300%) / `demote` (10–99%) with zero `pin`/`soft` overrides,
 * instance-scoped safe `#regexCache`, and consistent handling of empty candidate arrays `[F-15]`.
 */

/**
 * Stateful flat rule-table evaluator owning its compiled `#regexCache` `[F-20]`.
 */
export class RuleTableEvaluator {
  /** @type {Map<string, RegExp | null>} */
  #regexCache = new Map();

  #getRegex(pattern) {
    if (this.#regexCache.has(pattern)) return this.#regexCache.get(pattern);
    let re = null;
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      re = null;
    }
    if (this.#regexCache.size > 500) this.#regexCache.clear();
    this.#regexCache.set(pattern, re);
    return re;
  }

  #readFieldValue(field, ctx) {
    const { card, record, base_score, spam } = ctx;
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
      case 'is_subscribed':
        return Boolean(card.is_subscribed);
      case 'watched_percent': {
        const cw = typeof card.watched_percent === 'number' && Number.isFinite(card.watched_percent) ? card.watched_percent : 0;
        const rw = typeof record?.watched_percent === 'number' && Number.isFinite(record.watched_percent) ? record.watched_percent : 0;
        return Math.max(cw, rw);
      }
      case 'views':
        return typeof card.views === 'number' && Number.isFinite(card.views) ? card.views : null;
      case 'duration_sec':
        return typeof card.duration_sec === 'number' && Number.isFinite(card.duration_sec) ? card.duration_sec : null;
      case 'age_hours':
        return typeof card.published_age_hours === 'number' && Number.isFinite(card.published_age_hours)
          ? card.published_age_hours
          : null;
      case 'history.shown':
        return Number(record?.shown_count ?? 0);
      case 'history.api_loaded':
        // Zero off-by-one shift: receipt count including current arrival
        return Number(record?.api_count ?? 0) + 1;
      case 'history.picked':
        return Boolean(record?.picked);
      case 'history.watched':
        return Number(record?.watched_percent ?? 0);
      case 'history.blocked':
        return Boolean(record?.blocked);
      case 'history.last_action':
        return record ? String(record.last_action || 'kept') : null;
      case 'history.dropped_count':
        return Number(record?.dropped_count ?? 0);
      case 'base_score':
        return Number.isFinite(base_score) ? base_score : null;
      case 'spam.risk':
        return spam.risk;
      case 'spam.cluster_size':
        return spam.cluster_size;
      case 'spam.tag_stuffing':
        return spam.tag_stuffing;
      case 'spam.comment_skew':
        return spam.comment_skew;
      case 'title':
        return typeof card.title === 'string' && card.title ? [card.title] : null;
      case 'channel': {
        const list = [card.channel_id, card.channel_name].filter((s) => typeof s === 'string' && s.trim().length > 0);
        return list.length > 0 ? list : null;
      }
      case 'tag': {
        const tags = Array.isArray(card.tags)
          ? card.tags.filter((s) => typeof s === 'string' && s.trim().length > 0)
          : [];
        return tags.length > 0 ? tags : null;
      }
      case 'video_id':
        return typeof card.video_id === 'string' && card.video_id ? [card.video_id] : null;
      case 'any': {
        const list = [
          card.video_id,
          card.title,
          card.channel_name,
          card.channel_id,
          ...(Array.isArray(card.tags) ? card.tags : []),
        ].filter((s) => typeof s === 'string' && s.trim().length > 0);
        return list.length > 0 ? list : null;
      }
      default:
        return null;
    }
  }

  #matchSingleRule(entry, rawVal) {
    if (rawVal === null || rawVal === undefined) {
      return { matched: false, multiplier: 1 };
    }

    const rule = entry.rule;
    const op = rule.op;
    const target = rule.value;
    const action = rule.action;
    const weightPct = typeof rule.weight === 'number' && Number.isFinite(rule.weight) ? rule.weight : 100;

    if (typeof rawVal === 'boolean') {
      if (op === 'is') return { matched: rawVal === Boolean(target), multiplier: weightPct / 100 };
      if (op === 'is_not') return { matched: rawVal !== Boolean(target), multiplier: weightPct / 100 };
      return { matched: false, multiplier: 1 };
    }

    if (typeof rawVal === 'number') {
      const thresh = Number(target);
      if (!Number.isFinite(thresh)) return { matched: false, multiplier: 1 };
      if (op === 'gte') return { matched: rawVal >= thresh, multiplier: weightPct / 100 };
      if (op === 'gt') return { matched: rawVal > thresh, multiplier: weightPct / 100 };
      if (op === 'lte') return { matched: rawVal <= thresh, multiplier: weightPct / 100 };
      if (op === 'lt') return { matched: rawVal < thresh, multiplier: weightPct / 100 };
      if (op === 'progressive') {
        if (rawVal < thresh) return { matched: false, multiplier: 1 };
        const steps = Math.floor(rawVal - thresh) + 1;
        const stepFactor = action === 'boost'
          ? Math.max(1.01, Math.min(3.0, weightPct / 100))
          : Math.max(0.1, Math.min(0.99, weightPct / 100));
        return { matched: true, multiplier: Math.pow(stepFactor, steps) };
      }
      return { matched: false, multiplier: 1 };
    }

    if (typeof rawVal === 'string') {
      const norm = rawVal.toLowerCase();
      const tNorm = entry.compiledLower ?? String(target ?? '').trim().toLowerCase();
      if (op === 'is') return { matched: norm === tNorm, multiplier: weightPct / 100 };
      if (op === 'is_not') return { matched: norm !== tNorm, multiplier: weightPct / 100 };
      return { matched: false, multiplier: 1 };
    }

    if (Array.isArray(rawVal)) {
      if (rawVal.length === 0) return { matched: false, multiplier: 1 };

      if (op === 'regex') {
        const re = entry.compiledRegex ?? (typeof target === 'string' && target.trim() ? this.#getRegex(target.trim()) : null);
        if (!re) return { matched: false, multiplier: 1 };
        const hit = rawVal.some((s) => re.test(s));
        return { matched: hit, multiplier: weightPct / 100 };
      }

      const terms = entry.compiledTerms ?? String(target ?? '')
        .trim()
        .split('|')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (terms.length === 0) return { matched: false, multiplier: 1 };

      if (op === 'is') {
        for (let i = 0; i < rawVal.length; i += 1) {
          const c = String(rawVal[i]).toLowerCase();
          for (let k = 0; k < terms.length; k += 1) {
            if (c === terms[k]) return { matched: true, multiplier: weightPct / 100 };
          }
        }
        return { matched: false, multiplier: 1 };
      }
      if (op === 'is_not') {
        for (let i = 0; i < rawVal.length; i += 1) {
          const c = String(rawVal[i]).toLowerCase();
          for (let k = 0; k < terms.length; k += 1) {
            if (c === terms[k]) return { matched: false, multiplier: 1 };
          }
        }
        return { matched: true, multiplier: weightPct / 100 };
      }
      if (op === 'contains') {
        for (let i = 0; i < rawVal.length; i += 1) {
          const c = String(rawVal[i]).toLowerCase();
          for (let k = 0; k < terms.length; k += 1) {
            if (c.includes(terms[k])) return { matched: true, multiplier: weightPct / 100 };
          }
        }
        return { matched: false, multiplier: 1 };
      }
      if (op === 'not_contains') {
        for (let i = 0; i < rawVal.length; i += 1) {
          const c = String(rawVal[i]).toLowerCase();
          for (let k = 0; k < terms.length; k += 1) {
            if (c.includes(terms[k])) return { matched: false, multiplier: 1 };
          }
        }
        return { matched: true, multiplier: weightPct / 100 };
      }
    }

    return { matched: false, multiplier: 1 };
  }

  /**
   * Compile enabled rules once per batch (`O(R)` instead of `O(N * R)`).
   * @param {Record<string, unknown>[]} ruleTable
   */
  compileRules(ruleTable) {
    const out = [];
    for (const rule of Array.isArray(ruleTable) ? ruleTable : []) {
      if (!rule || rule.enabled === false) continue;
      let compiledTerms = null;
      let compiledLower = null;
      let compiledRegex = null;
      if (typeof rule.value === 'string') {
        const str = rule.value.trim();
        if (rule.op === 'regex') {
          compiledRegex = str ? this.#getRegex(str) : null;
        } else {
          compiledLower = str.toLowerCase();
          compiledTerms = str
            .split('|')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
        }
      }
      out.push({ rule, compiledTerms, compiledLower, compiledRegex });
    }
    return out;
  }

  /**
   * Evaluate all enabled rules in `rule_table[]` for a single card.
   *
   * @param {Record<string, unknown>[] | ReturnType<RuleTableEvaluator['compileRules']>} compiledOrRaw
   * @param {{
   *   card: Record<string, unknown>,
   *   record?: Record<string, unknown> | null,
   *   base_score: number,
   *   spam: { risk: number, cluster_size: number, tag_stuffing: number, comment_skew: number }
   * }} ctx
   */
  evaluateCard(compiledOrRaw, ctx) {
    /** @type {string[]} */
    const matchedRules = [];
    /** @type {Record<string, unknown> | null} */
    let dropRule = null;
    let multiplier = 1.0;

    const list = Array.isArray(compiledOrRaw) && compiledOrRaw.length > 0 && 'rule' in compiledOrRaw[0]
      ? compiledOrRaw
      : this.compileRules(compiledOrRaw);

    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      const rule = entry.rule;
      const val = this.#readFieldValue(rule.field, ctx);
      const res = this.#matchSingleRule(entry, val);
      if (!res.matched) continue;

      matchedRules.push(rule.id);
      if (rule.action === 'drop') {
        if (!dropRule) dropRule = rule;
      } else if (rule.action === 'boost' || rule.action === 'demote') {
        multiplier *= res.multiplier;
      }
    }

    const clampedMultiplier = Math.max(0.1, Math.min(3.0, multiplier));
    const weightPct = Math.round(clampedMultiplier * 10000) / 100;

    if (dropRule) {
      return {
        dropped: true,
        action: 'dropped',
        drop_rule: dropRule,
        matched_rules: matchedRules,
        multiplier: 1.0,
        weight: 100,
      };
    }

    let action = 'kept';
    if (weightPct > 100.01) action = 'boosted';
    else if (weightPct < 99.99) action = 'demoted';

    return {
      dropped: false,
      action,
      drop_rule: null,
      matched_rules: matchedRules,
      multiplier: clampedMultiplier,
      weight: weightPct,
    };
  }
}

/**
 * Factory helper preserving `createRuleEvaluator` compatibility.
 */
export function createRuleEvaluator() {
  return new RuleTableEvaluator();
}
