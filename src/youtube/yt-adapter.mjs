/**
 * `yt.adapter` node: recursive YouTube JSON renderer scanner, multi-locale
 * text normalizer, feedback token extractor, and safe node stripper.
 */

const CARD_RENDERER_KEYS = new Set([
  'videoRenderer',
  'gridVideoRenderer',
  'compactVideoRenderer',
  'reelItemRenderer',
  'shortsLockupViewModel',
  'lockupViewModel',
  'adSlotRenderer',
  'promotedSparklesWebRenderer',
  'radioRenderer',
]);

/**
 * Extract plain string from YouTube `{ simpleText }` or `{ runs }` field.
 * @param {unknown} field
 * @returns {string}
 */
export function extractYtText(field) {
  if (typeof field === 'string') return field;
  if (!field || typeof field !== 'object') return '';
  const obj = /** @type {Record<string, any>} */ (field);
  if (typeof obj.simpleText === 'string') return obj.simpleText;
  if (Array.isArray(obj.runs)) {
    return obj.runs.map((r) => (typeof r?.text === 'string' ? r.text : '')).join('');
  }
  if (typeof obj.content === 'string') return obj.content;
  return '';
}

/**
 * Normalize multi-locale view count text (e.g. `12K views`, `1.2萬次觀看`) to integer.
 * @param {string} text
 * @returns {number | null}
 */
export function parseViewsText(text) {
  if (!text) return null;
  const cleaned = text.replace(/[\u00a0\u202f]/g, ' ').trim();
  if (/\d+\s*\/\s*\d+/.test(cleaned)) return null;
  if (/no views|沒有觀看次數|無觀看次數|没有观看次数|視聴回数なし|조회수 없음/i.test(cleaned)) return 0;

  const match = cleaned.match(/(\d+(?:[.,\s]\d{3})*(?:[.,]\d+)?|\d+(?:[.,]\d+)?)\s*(mrd\.?|mio\.?|mil|md|k|m|b|千|萬|万|億|亿|만|억)?(?=\s|$|[^\p{L}])/iu);
  if (!match) return null;

  let numStr = match[1].replace(/\s+/g, '');
  if (/^\d{1,3}(?:\.\d{3})+$/.test(numStr)) {
    numStr = numStr.replace(/\./g, '');
  } else if (/^\d{1,3}(?:,\d{3})+$/.test(numStr)) {
    numStr = numStr.replace(/,/g, '');
  } else {
    numStr = numStr.replace(/,/g, '.');
  }
  const num = Number.parseFloat(numStr);
  if (!Number.isFinite(num)) return null;

  const unit = (match[2] || '').replace(/\.$/, '').toLowerCase();
  const multipliers = {
    k: 1e3,
    mil: 1e3,
    '千': 1e3,
    m: 1e6,
    mio: 1e6,
    b: 1e9,
    md: 1e9,
    mrd: 1e9,
    '萬': 1e4,
    '万': 1e4,
    '만': 1e4,
    '億': 1e8,
    '亿': 1e8,
    '억': 1e8,
  };
  return Math.round(num * (multipliers[unit] || 1));
}

/**
 * Normalize multi-locale relative publish time text to hours.
 * @param {string} text
 * @returns {number | null}
 */
export function parsePublishedAgeHours(text) {
  if (!text) return null;
  if (/just now|剛剛|刚刚|たった今|방금/i.test(text)) return 0;
  const match = text.match(
    /([\d.]+)\s*(secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|wks?|weeks?|mos?|months?|yrs?|years?|秒|分鐘|分钟|分|小時|小时|時間|天|日|週|周|週間|個\s*月|个月|か月|ヶ月|カ月|年|초|분|시간|일|주|개월|년|segundos?|minutos?|horas?|d[ií]as?|semanas?|m[eê]s(?:es)?|a[nñ]os?|secondes?|heures?|jours?|semaines?|mois|ans?|Sekunden?|Minuten?|Stunden?|Tage?n?|Wochen?|Monate?n?|Jahre?n?)/i,
  );
  if (!match) return null;
  const val = Number.parseFloat(match[1]);
  if (!Number.isFinite(val)) return null;

  const unit = match[2].replace(/\s+/g, '').toLowerCase();
  if (/^(sec|second|seconde|segundo|sekunde|秒|초)/.test(unit)) return val / 3600;
  if (/^(min|minute|minuto|分|분)/.test(unit)) return val / 60;
  if (/^(hr|hour|hora|heure|stunde|小時|小时|時間|시간)/.test(unit)) return val;
  if (/^(day|d[ií]a|jour|tag|天|日|일)/.test(unit) && !unit.startsWith('週') && !unit.startsWith('周')) {
    return val * 24;
  }
  if (/^(wk|week|semana|semaine|woche|週|周|주)/.test(unit)) return val * 24 * 7;
  if (/^(mo|month|m[eê]s|mois|monat|個月|个月|か月|ヶ月|カ月|개월)/.test(unit)) return val * 24 * 30;
  if (/^(yr|year|a[nñ]o|an|jahr|年|년)/.test(unit)) return val * 24 * 365;
  return null;
}

/**
 * Normalize `HH:MM:SS` or `MM:SS` duration string to seconds.
 * @param {string} text
 * @returns {number | null}
 */
export function parseDurationSec(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!/^\d+(?::\d{1,2}){1,2}$/.test(trimmed)) return null;
  const parts = trimmed.split(':').map((p) => Number.parseInt(p, 10));
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

/**
 * Extract `not_interested` and `dont_recommend_channel` tokens from menu items.
 * @param {Record<string, any>} renderer
 * @returns {{ not_interested: string | null, dont_recommend_channel: string | null }}
 */
function extractFeedbackTokens(renderer) {
  const tokens = { not_interested: null, dont_recommend_channel: null };
  const items = renderer?.menu?.menuRenderer?.items;
  if (!Array.isArray(items)) return tokens;

  for (const item of items) {
    const svc = item?.menuServiceItemRenderer;
    const token = svc?.serviceEndpoint?.feedbackEndpoint?.feedbackToken;
    if (typeof token !== 'string' || !token) continue;

    const icon = svc?.icon?.iconType || '';
    const label = extractYtText(svc?.text).toLowerCase();
    if (icon === 'REMOVE' || icon === 'BLOCK' || label.includes('channel') || label.includes('頻道') || label.includes('频道')) {
      tokens.dont_recommend_channel = token;
    } else if (!tokens.not_interested) {
      tokens.not_interested = token;
    }
  }
  return tokens;
}

/**
 * Normalize a single YouTube renderer node into `VideoCard` (or `null` if non-card).
 * @param {string} rawType
 * @param {Record<string, any>} node
 * @param {'home' | 'watch_next' | 'search' | 'subscriptions'} scope
 * @returns {Record<string, any> | null}
 */
function normalizeLockupViewModel(node, scope) {
  const contentType = String(node.contentType || '');
  const videoId =
    node.contentId ||
    node.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId;
  if (typeof videoId !== 'string' || videoId.length === 0) return null;

  const metaVm = node.metadata?.lockupMetadataViewModel || {};
  const title = extractYtText(metaVm.title) || '';
  const channelId =
    metaVm.image?.decoratedAvatarViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand?.browseEndpoint
      ?.browseId || null;

  const rows = metaVm.metadata?.contentMetadataViewModel?.metadataRows || [];
  let channelName = 'Unknown';
  let views = null;
  let publishedAgeHours = null;

  if (Array.isArray(rows)) {
    if (rows[0]?.metadataParts?.[0]?.text) {
      channelName = extractYtText(rows[0].metadataParts[0].text) || 'Unknown';
    }
    for (let r = 0; r < rows.length; r += 1) {
      const parts = rows[r]?.metadataParts;
      if (!Array.isArray(parts)) continue;
      const startPart = r === 0 ? 1 : 0;
      for (let p = startPart; p < parts.length; p += 1) {
        const part = parts[p];
        const txt = extractYtText(part?.text);
        const a11y = typeof part?.accessibilityLabel === 'string' ? part.accessibilityLabel : '';
        if (!txt && !a11y) continue;
        if (publishedAgeHours === null) {
          const age = parsePublishedAgeHours(txt) ?? parsePublishedAgeHours(a11y);
          if (age !== null) {
            publishedAgeHours = age;
            continue;
          }
        }
        if (views === null) {
          const v = parseViewsText(a11y || txt);
          if (v !== null) views = v;
        }
      }
    }
  }

  if (publishedAgeHours === null) {
    const fallbackA11y =
      node.rendererContext?.accessibilityContext?.label ||
      metaVm.metadata?.contentMetadataViewModel?.accessibilityLabel ||
      '';
    if (typeof fallbackA11y === 'string' && fallbackA11y) {
      publishedAgeHours = parsePublishedAgeHours(fallbackA11y);
    }
  }

  let durationSec = null;
  let watchedPercent = 0;
  let isLive = false;
  const badgeLabels = [];
  const overlays = node.contentImage?.thumbnailViewModel?.overlays || [];
  for (const ov of overlays) {
    const badges = ov?.thumbnailBottomOverlayViewModel?.badges || ov?.thumbnailOverlayBadgeViewModel?.thumbnailBadges || [];
    for (const b of badges) {
      const bvm = b?.thumbnailBadgeViewModel;
      if (!bvm) continue;
      const bText = String(bvm.text || '');
      if (bText) badgeLabels.push(bText);
      if (/live|直播/i.test(bText) || bvm.badgeStyle === 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE') {
        isLive = true;
      }
      if (durationSec === null) {
        durationSec = parseDurationSec(bText);
      }
    }
    const pct = ov?.thumbnailBottomOverlayViewModel?.progressBar?.thumbnailOverlayProgressBarViewModel?.startPercent;
    if (typeof pct === 'number' && pct >= 0 && pct <= 100) {
      watchedPercent = Math.round(pct);
    }
  }

  const tapUrl = node.rendererContext?.commandContext?.onTap?.innertubeCommand?.commandMetadata?.webCommandMetadata?.url || '';
  const isShort = tapUrl.startsWith('/shorts/');
  const isMix = contentType.includes('MIX') || contentType.includes('PLAYLIST');
  const isMembersOnly = badgeLabels.some((b) => /members only|會員專屬|会员专享/i.test(b));

  return {
    video_id: videoId,
    title,
    channel_id: channelId,
    channel_name: channelName,
    scope,
    views,
    published_age_hours: publishedAgeHours,
    duration_sec: durationSec,
    watched_percent: watchedPercent,
    is_short: Boolean(isShort),
    is_live: Boolean(isLive),
    is_ad: false,
    is_mix: Boolean(isMix),
    is_members_only: Boolean(isMembersOnly),
    is_subscribed: null,
    badges: badgeLabels,
    raw_type: 'lockupViewModel',
    feedback_tokens: { not_interested: null, dont_recommend_channel: null },
  };
}

function normalizeRenderer(rawType, node, scope) {
  if (rawType === 'lockupViewModel') {
    return normalizeLockupViewModel(node, scope);
  }
  if (rawType === 'adSlotRenderer' || rawType === 'promotedSparklesWebRenderer') {
    const adId =
      node.adSlotMetadata?.slotId ||
      node.adSlotMetadata?.adSlotId ||
      node.videoId ||
      node.trackingParams ||
      node.impressionEndpoints?.[0]?.clickTrackingParams ||
      `ad_${extractYtText(node.title).slice(0, 24) || 'slot'}`;
    return {
      video_id: String(adId),
      title: extractYtText(node.title) || 'Sponsored',
      channel_id: null,
      channel_name: 'Ad',
      scope,
      views: null,
      published_age_hours: null,
      duration_sec: null,
      watched_percent: 0,
      is_short: false,
      is_live: false,
      is_ad: true,
      is_mix: false,
      is_members_only: false,
      is_subscribed: null,
      badges: ['AD'],
      raw_type: rawType,
      feedback_tokens: { not_interested: null, dont_recommend_channel: null },
    };
  }

  const videoId = node.videoId || node.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId;
  if (typeof videoId !== 'string' || videoId.length === 0) return null;

  const isShort =
    rawType === 'reelItemRenderer' ||
    rawType === 'shortsLockupViewModel' ||
    node.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url?.startsWith('/shorts/');

  const isMix = rawType === 'radioRenderer' || Boolean(node.playlistId && String(node.playlistId).startsWith('RD'));

  const badgeLabels = [];
  if (Array.isArray(node.badges)) {
    for (const b of node.badges) {
      const label = b?.metadataBadgeRenderer?.label || b?.metadataBadgeRenderer?.style || '';
      if (label) badgeLabels.push(String(label));
    }
  }

  const isLive =
    badgeLabels.some((b) => /live|直播/i.test(b)) ||
    Boolean(node.thumbnailOverlays?.some((o) => o?.thumbnailOverlayTimeStatusRenderer?.style === 'LIVE'));

  const isMembersOnly = badgeLabels.some((b) => /members only|會員專屬|会员专享/i.test(b));

  const ownerRuns = node.ownerText?.runs || node.shortBylineText?.runs || node.longBylineText?.runs;
  const channelName = extractYtText(node.ownerText || node.shortBylineText || node.longBylineText) || 'Unknown';
  const channelId = Array.isArray(ownerRuns)
    ? ownerRuns[0]?.navigationEndpoint?.browseEndpoint?.browseId || null
    : null;

  let watchedPercent = 0;
  if (Array.isArray(node.thumbnailOverlays)) {
    for (const overlay of node.thumbnailOverlays) {
      const pct = overlay?.thumbnailOverlayResumePlaybackRenderer?.percentDurationWatched;
      if (typeof pct === 'number' && pct >= 0 && pct <= 100) {
        watchedPercent = Math.round(pct);
      }
    }
  }

  const durationText =
    extractYtText(node.lengthText) ||
    extractYtText(
      node.thumbnailOverlays?.find((o) => o?.thumbnailOverlayTimeStatusRenderer)?.thumbnailOverlayTimeStatusRenderer?.text,
    );

  return {
    video_id: videoId,
    title: extractYtText(node.title || node.headline) || '',
    channel_id: channelId,
    channel_name: channelName,
    scope,
    views: parseViewsText(extractYtText(node.viewCountText || node.shortViewCountText)),
    published_age_hours: parsePublishedAgeHours(extractYtText(node.publishedTimeText)),
    duration_sec: parseDurationSec(durationText),
    watched_percent: watchedPercent,
    is_short: Boolean(isShort),
    is_live: Boolean(isLive),
    is_ad: false,
    is_mix: Boolean(isMix),
    is_members_only: Boolean(isMembersOnly),
    is_subscribed: null,
    badges: badgeLabels,
    raw_type: rawType,
    feedback_tokens: extractFeedbackTokens(node),
  };
}

/**
 * Unwrap a `richItemRenderer` or direct renderer container to `{ rawType, node }`.
 * @param {unknown} item
 * @returns {{ rawType: string, node: Record<string, any> } | null}
 */
function unwrapContainer(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const obj = /** @type {Record<string, any>} */ (item);
  if (obj.richItemRenderer?.content) {
    return unwrapContainer(obj.richItemRenderer.content);
  }
  for (const key of CARD_RENDERER_KEYS) {
    if (obj[key] && typeof obj[key] === 'object') {
      return { rawType: key, node: obj[key] };
    }
  }
  return null;
}

/**
 * Recursively scan YouTube JSON for normalized cards, raw nodes, and continuation token.
 * @param {{ scope: 'home' | 'watch_next' | 'search' | 'subscriptions', raw_json: Record<string, any> }} payload
 */
export function extractCardsWithRaw(payload) {
  const { scope, raw_json: rawJson } = payload;
  const cards = [];
  /** @type {Record<string, Record<string, any>>} */
  const rawNodesById = {};
  let continuationToken = null;

  /** @param {unknown} cur */
  function walk(cur) {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const el of cur) walk(el);
      return;
    }

    const obj = /** @type {Record<string, any>} */ (cur);
    if (!continuationToken && obj.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token) {
      continuationToken = String(obj.continuationItemRenderer.continuationEndpoint.continuationCommand.token);
    }

    const unwrapped = unwrapContainer(obj);
    if (unwrapped) {
      const card = normalizeRenderer(unwrapped.rawType, unwrapped.node, scope);
      if (card) {
        cards.push(card);
        rawNodesById[card.video_id] = unwrapped.node;
        return;
      }
    }

    for (const val of Object.values(obj)) {
      walk(val);
    }
  }

  const walkRoot =
    scope === 'watch_next' && rawJson?.contents?.twoColumnWatchNextResults?.secondaryResults
      ? rawJson.contents.twoColumnWatchNextResults.secondaryResults
      : rawJson;
  walk(walkRoot);
  return {
    cards,
    continuation_token: continuationToken,
    raw_nodes_by_id: rawNodesById,
  };
}

/**
 * `yt.adapter` node implementing `extractCards` and `stripCards`.
 */
export const ytAdapter = Object.freeze({
  /**
   * @param {{ scope: 'home' | 'watch_next' | 'search' | 'subscriptions', raw_json: Record<string, any> }} payload
   */
  extractCards(payload) {
    const { cards, continuation_token: continuationToken } = extractCardsWithRaw(payload);
    return { cards, continuation_token: continuationToken };
  },

  /**
   * Remove excluded video/ad containers from `raw_json` in place on a cloned structure.
   * @param {{ scope: string, raw_json: Record<string, any>, exclude_video_ids: string[] }} payload
   */
  stripCards(payload) {
    const excludeSet = new Set(payload.exclude_video_ids);
    const cloned = structuredClone(payload.raw_json);
    let removedCount = 0;

    /** @param {unknown} cur */
    function stripWalk(cur) {
      if (!cur || typeof cur !== 'object') return;
      if (Array.isArray(cur)) {
        for (let i = cur.length - 1; i >= 0; i -= 1) {
          const item = cur[i];
          const unwrapped = unwrapContainer(item);
          if (unwrapped) {
            const card = normalizeRenderer(unwrapped.rawType, unwrapped.node, /** @type {any} */ (payload.scope));
            if (card && excludeSet.has(card.video_id)) {
              cur.splice(i, 1);
              removedCount += 1;
            }
            continue;
          }
          stripWalk(item);
        }
        return;
      }
      for (const val of Object.values(cur)) {
        stripWalk(val);
      }
    }

    stripWalk(cloned);
    return { raw_json: cloned, removed_count: removedCount };
  },

  /**
   * Merge surviving items from backfilled continuation pages into the primary response's
   * item array (just before any `continuationItemRenderer`), returning the updated `raw_json`.
   * @param {{ raw_json: Record<string, any>, backfill_pages: Array<{ raw_json: Record<string, any>, excluded_video_ids: string[] }> }} payload
   */
  mergeBackfillPages(payload) {
    const cloned = structuredClone(payload.raw_json);
    const scope = payload.scope || 'home';
    const collectedItems = [];

    for (const page of payload.backfill_pages) {
      const stripped = ytAdapter.stripCards({
        scope,
        raw_json: page.raw_json,
        exclude_video_ids: page.excluded_video_ids || [],
      }).raw_json;

      /** @param {unknown} cur */
      function collectWalk(cur) {
        if (!cur || typeof cur !== 'object') return;
        if (Array.isArray(cur)) {
          for (const el of cur) {
            if (unwrapContainer(el)) {
              collectedItems.push(el);
            } else {
              collectWalk(el);
            }
          }
          return;
        }
        for (const val of Object.values(cur)) {
          collectWalk(val);
        }
      }
      collectWalk(stripped);
    }

    if (collectedItems.length === 0) return cloned;

    let inserted = false;
    /** @param {unknown} cur */
    function insertWalk(cur) {
      if (inserted || !cur || typeof cur !== 'object') return;
      if (Array.isArray(cur)) {
        const hasCards = cur.some((el) => Boolean(unwrapContainer(el)));
        const contIdx = cur.findIndex((el) => Boolean(el && typeof el === 'object' && 'continuationItemRenderer' in el));
        if (hasCards) {
          if (contIdx >= 0) {
            cur.splice(contIdx, 0, ...collectedItems);
          } else {
            cur.push(...collectedItems);
          }
          inserted = true;
          return;
        }
        for (const el of cur) insertWalk(el);
        return;
      }
      for (const val of Object.values(cur)) insertWalk(val);
    }

    const insertRoot =
      scope === 'watch_next' && cloned?.contents?.twoColumnWatchNextResults?.secondaryResults
        ? cloned.contents.twoColumnWatchNextResults.secondaryResults
        : cloned;
    insertWalk(insertRoot);
    return cloned;
  },
});
