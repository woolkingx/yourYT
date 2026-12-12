/**
 * Typed YouTube Feed AST (`Parse -> Transform -> Emit`).
 * Pure ESM with zero browser/DOM/Node globals.
 *
 * Models YouTube `ytInitialData` and `/youtubei/v1/{browse,search,next}` responses
 * into explicit AST nodes (`FeedDocument`, `CardNode`, `ShelfNode`, `ContinuationNode`),
 * preserving non-feed UI targets (`comments-section`, `live-chat`), supporting 2026
 * `lockupViewModel` `sheetViewModel` / `collectionThumbnailViewModel` / `gridShelfViewModel`,
 * and emitting changes bottom-up by path depth for zero array index shifting.
 */

import {
  normalizeLocaleTag,
  parseRelativeAgeHoursWithLocale,
  parseViewsWithLocale,
} from './locale-parser.mjs';

export const CONTINUATION_ENVELOPE_KEYS = [
  'onResponseReceivedActions',
  'onResponseReceivedCommands',
  'onResponseReceivedEndpoints',
];

const NON_FEED_TARGET_RE = /(?:comment|live-chat|chat|transcript|shopping|engagement-panel)/i;

const AD_RENDERER_KEYS = new Set([
  'adSlotRenderer',
  'inFeedAdLayoutRenderer',
  'promotedSparklesWebRenderer',
  'promotedVideoRenderer',
  'statementBannerRenderer',
  'searchPyvRenderer',
  'displayAdRenderer',
  'promotedSparklesTextSearchRenderer',
]);

const LEGACY_VIDEO_RENDERER_KEYS = new Set([
  'videoRenderer',
  'gridVideoRenderer',
  'compactVideoRenderer',
  'reelItemRenderer',
  'radioRenderer',
  'playlistRenderer',
  'compactPlaylistRenderer',
  'compactRadioRenderer',
  'gridPlaylistRenderer',
  'movieRenderer',
]);

const CHANNEL_BLOCK_LABEL_RE = /channel|頻道|频道|チャンネル|채널|kanal|chaîne|canal/i;
const NOT_INTERESTED_LABEL_RE = /not interested|沒興趣|不感興趣|不感兴趣|興味なし|관심 없음/i;
const MEMBERS_ONLY_BADGE_RE = /members only|會員專屬|会员专享|メンバー限定|회원 전용|nur für mitglieder|solo para miembros/i;

/**
 * Extract plain string from YouTube `{ simpleText }`, `{ runs }`, or `{ content }` field.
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
 * Check whether an action object in `onResponseReceived*` targets a non-feed surface (comments, chat, etc.).
 * @param {Record<string, any>} actionItem
 * @returns {boolean}
 */
function isNonFeedActionTarget(actionItem) {
  const targetId =
    actionItem?.appendContinuationItemsAction?.targetId ||
    actionItem?.reloadContinuationItemsCommand?.targetId ||
    '';
  return typeof targetId === 'string' && NON_FEED_TARGET_RE.test(targetId);
}

/**
 * Extract `not_interested` and `dont_recommend_channel` tokens from classic `menuRenderer.items`.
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
    const label = extractYtText(svc?.text);
    if (
      icon === 'REMOVE' ||
      icon === 'BLOCK' ||
      icon === 'DO_NOT_DISTURB' ||
      CHANNEL_BLOCK_LABEL_RE.test(label)
    ) {
      tokens.dont_recommend_channel = token;
    } else if (!tokens.not_interested || NOT_INTERESTED_LABEL_RE.test(label)) {
      tokens.not_interested = token;
    }
  }
  return tokens;
}

/**
 * Extract `not_interested` and `dont_recommend_channel` tokens from 2026 `lockupViewModel` `sheetViewModel`.
 * @param {Record<string, any>} metaVm
 * @returns {{ not_interested: string | null, dont_recommend_channel: string | null }}
 */
function extractLockupSheetFeedbackTokens(metaVm) {
  const tokens = { not_interested: null, dont_recommend_channel: null };
  const listItems =
    metaVm?.menuButton?.buttonViewModel?.onTap?.innertubeCommand?.showSheetCommand?.panelLoadingStrategy?.inlineContent
      ?.sheetViewModel?.content?.listViewModel?.listItems;
  if (!Array.isArray(listItems)) return tokens;

  for (const item of listItems) {
    const lvm = item?.listItemViewModel;
    if (!lvm) continue;
    const cmd = lvm.rendererContext?.commandContext?.onTap?.innertubeCommand;
    const token = cmd?.feedbackEndpoint?.feedbackToken;
    if (typeof token !== 'string' || !token) continue;

    const imageName = lvm.leadingImage?.sources?.[0]?.clientResource?.imageName || '';
    const label = extractYtText(lvm.title);
    if (
      imageName === 'DO_NOT_DISTURB' ||
      imageName === 'REMOVE' ||
      imageName === 'BLOCK' ||
      CHANNEL_BLOCK_LABEL_RE.test(label)
    ) {
      tokens.dont_recommend_channel = token;
    } else if (!tokens.not_interested || imageName === 'EYE_OFF' || NOT_INTERESTED_LABEL_RE.test(label)) {
      tokens.not_interested = token;
    }
  }
  return tokens;
}

/**
 * Extractor for `lockupViewModel` (YouTube 2025/2026 primary card renderer).
 * @param {Record<string, any>} node
 * @param {string} scope
 * @param {string} locale
 */
function extractLockupViewModel(node, scope, locale) {
  const contentType = String(node.contentType || '');
  const tapCmd = node.rendererContext?.commandContext?.onTap?.innertubeCommand;
  const videoId =
    node.contentId ||
    tapCmd?.watchEndpoint?.videoId ||
    tapCmd?.reelWatchEndpoint?.videoId;
  if (typeof videoId !== 'string' || videoId.length === 0) return null;

  const metaVm = node.metadata?.lockupMetadataViewModel || {};
  const title = extractYtText(metaVm.title) || '';
  const rows = metaVm.metadata?.contentMetadataViewModel?.metadataRows || [];

  let channelId =
    metaVm.image?.decoratedAvatarViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand?.browseEndpoint
      ?.browseId || null;
  let channelName = 'Unknown';
  let views = null;
  let publishedAgeHours = null;

  if (Array.isArray(rows)) {
    // Extract fallback channel_id from commandRuns in metadataRows (e.g. playlist lockups without avatar)
    if (!channelId) {
      for (const row of rows) {
        for (const part of row?.metadataParts || []) {
          const runs = part?.text?.commandRuns;
          if (!Array.isArray(runs)) continue;
          for (const run of runs) {
            const bid = run?.onTap?.innertubeCommand?.browseEndpoint?.browseId;
            if (typeof bid === 'string' && bid) {
              channelId = bid;
              break;
            }
          }
          if (channelId) break;
        }
        if (channelId) break;
      }
    }

    let consumedRow0AsChannel = false;
    const firstPart = rows[0]?.metadataParts?.[0];
    if (firstPart?.text) {
      const candidateText = extractYtText(firstPart.text);
      const hasBrowseCmd = Boolean(
        firstPart.text?.commandRuns?.some((r) => r?.onTap?.innertubeCommand?.browseEndpoint?.browseId),
      );
      const looksLikeAge = parseRelativeAgeHoursWithLocale(candidateText, locale) !== null;
      const looksLikeViews = !looksLikeAge && parseViewsWithLocale(candidateText, locale) !== null && /\d/.test(candidateText) && (rows.length === 1 || (rows[0]?.metadataParts?.length || 0) > 1);
      if (candidateText && (hasBrowseCmd || (!looksLikeAge && !looksLikeViews))) {
        channelName = candidateText;
        consumedRow0AsChannel = true;
      }
    }

    for (let r = 0; r < rows.length; r += 1) {
      const parts = rows[r]?.metadataParts;
      if (!Array.isArray(parts)) continue;
      const startPart = r === 0 && consumedRow0AsChannel ? 1 : 0;
      for (let p = startPart; p < parts.length; p += 1) {
        const part = parts[p];
        const txt = extractYtText(part?.text);
        const a11y = typeof part?.accessibilityLabel === 'string' ? part.accessibilityLabel : '';
        if (!txt && !a11y) continue;
        if (publishedAgeHours === null) {
          const age =
            parseRelativeAgeHoursWithLocale(txt, locale) ??
            parseRelativeAgeHoursWithLocale(a11y, locale);
          if (age !== null) {
            publishedAgeHours = age;
            continue;
          }
        }
        if (views === null) {
          const v =
            parseViewsWithLocale(txt, locale) ??
            parseViewsWithLocale(a11y, locale);
          if (v !== null) views = v;
        }
      }
    }
  }

  if (publishedAgeHours === null) {
    const metaA11y = metaVm.metadata?.contentMetadataViewModel?.accessibilityLabel;
    if (typeof metaA11y === 'string' && metaA11y) {
      publishedAgeHours = parseRelativeAgeHoursWithLocale(metaA11y, locale);
    }
  }
  if (publishedAgeHours === null) {
    const rawCtxA11y = node.rendererContext?.accessibilityContext?.label;
    if (typeof rawCtxA11y === 'string' && rawCtxA11y) {
      // Strip leading video title / channel prefix so title digits (e.g. "10 Hours of Rain") never trigger max_age_hours.
      let tailA11y = rawCtxA11y;
      if (title && tailA11y.startsWith(title)) {
        tailA11y = tailA11y.slice(title.length).trim();
      } else {
        tailA11y = '';
      }
      if (channelName && channelName !== 'Unknown') {
        const chPos = tailA11y.indexOf(channelName);
        if (chPos >= 0) tailA11y = tailA11y.slice(chPos + channelName.length).trim();
      }
      if (tailA11y) {
        publishedAgeHours = parseRelativeAgeHoursWithLocale(tailA11y, locale);
      }
    }
  }

  let durationSec = null;
  let watchedPercent = 0;
  let isLive = false;
  const badgeLabels = [];

  const overlays =
    node.contentImage?.thumbnailViewModel?.overlays ||
    node.contentImage?.collectionThumbnailViewModel?.primaryThumbnail?.thumbnailViewModel?.overlays ||
    [];
  for (const ov of overlays) {
    const badges =
      ov?.thumbnailBottomOverlayViewModel?.badges ||
      ov?.thumbnailOverlayBadgeViewModel?.thumbnailBadges ||
      [];
    for (const b of badges) {
      const bvm = b?.thumbnailBadgeViewModel;
      if (!bvm) continue;
      const bText = String(bvm.text || '');
      if (bText) badgeLabels.push(bText);
      if (/live|直播|라이브|ライブ/i.test(bText) || bvm.badgeStyle === 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE') {
        isLive = true;
      }
      if (durationSec === null) {
        durationSec = parseDurationSec(bText);
      }
    }
    const pct = ov?.thumbnailBottomOverlayViewModel?.progressBar?.thumbnailOverlayProgressBarViewModel?.startPercent;
    if (typeof pct === 'number' && pct >= 0 && pct <= 100) {
      watchedPercent = Math.round(pct);
    } else {
      const legacyPct = ov?.thumbnailOverlayResumePlaybackRenderer?.percentDurationWatched;
      if (typeof legacyPct === 'number' && legacyPct >= 0 && legacyPct <= 100) {
        watchedPercent = Math.round(legacyPct);
      }
    }
  }

  // Also check metadata badges on lockupMetadataViewModel if present
  const metaBadges = metaVm.metadata?.contentMetadataViewModel?.badges || [];
  if (Array.isArray(metaBadges)) {
    for (const b of metaBadges) {
      const lbl = b?.metadataBadgeRenderer?.label || b?.badgeViewModel?.badgeText || '';
      if (lbl) badgeLabels.push(String(lbl));
    }
  }

  const tapUrl = tapCmd?.commandMetadata?.webCommandMetadata?.url || '';
  const isShort =
    contentType.includes('SHORTS') ||
    tapUrl.startsWith('/shorts/') ||
    Boolean(tapCmd?.reelWatchEndpoint);
  const isMix = contentType.includes('MIX') || contentType.includes('PLAYLIST');
  const isMembersOnly = badgeLabels.some((b) => MEMBERS_ONLY_BADGE_RE.test(b));
  const isSubscribed =
    node.subscribeButton?.subscribeButtonRenderer?.subscribed ??
    metaVm.subscribeButton?.subscribeButtonRenderer?.subscribed ??
    (scope === 'subscriptions' ? true : null);

  const sheetTokens = extractLockupSheetFeedbackTokens(metaVm);
  const legacyTokens = extractFeedbackTokens(node);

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
    is_subscribed: typeof isSubscribed === 'boolean' ? isSubscribed : null,
    badges: badgeLabels,
    raw_type: 'lockupViewModel',
    feedback_tokens: {
      not_interested: sheetTokens.not_interested || legacyTokens.not_interested,
      dont_recommend_channel: sheetTokens.dont_recommend_channel || legacyTokens.dont_recommend_channel,
    },
  };
}

/**
 * Extractor for `shortsLockupViewModel`.
 * @param {Record<string, any>} node
 * @param {string} scope
 * @param {string} locale
 */
function extractShortsLockupViewModel(node, scope, locale) {
  const videoId =
    node.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId ||
    node.entityId ||
    node.videoId;
  if (typeof videoId !== 'string' || videoId.length === 0) return null;

  const overlayMeta = node.overlayMetadata || {};
  const title =
    extractYtText(overlayMeta.primaryText) ||
    extractYtText(node.title) ||
    String(node.accessibilityText || '').split(',')[0].trim() ||
    '';
  const secondaryText = extractYtText(overlayMeta.secondaryText);
  const views = parseViewsWithLocale(secondaryText, locale);
  const publishedAgeHours =
    parseRelativeAgeHoursWithLocale(secondaryText, locale) ??
    parseRelativeAgeHoursWithLocale(String(node.accessibilityText || ''), locale);

  return {
    video_id: videoId,
    title,
    channel_id: null,
    channel_name: 'Shorts',
    scope,
    views,
    published_age_hours: publishedAgeHours,
    duration_sec: null,
    watched_percent: 0,
    is_short: true,
    is_live: false,
    is_ad: false,
    is_mix: false,
    is_members_only: false,
    is_subscribed: null,
    badges: ['SHORTS'],
    raw_type: 'shortsLockupViewModel',
    feedback_tokens: { not_interested: null, dont_recommend_channel: null },
  };
}

/**
 * Extractor for ad / sponsored containers with collision-free synthetic ID fallback.
 * @param {string} rawType
 * @param {Record<string, any>} node
 * @param {string} scope
 * @param {number} adSeq
 */
function extractAdRenderer(rawType, node, scope, adSeq) {
  const stableId =
    node.adSlotMetadata?.slotId ||
    node.adSlotMetadata?.adSlotId ||
    node.videoId ||
    node.trackingParams ||
    node.impressionEndpoints?.[0]?.clickTrackingParams ||
    null;
  const titleText = extractYtText(node.title || node.headline) || 'Sponsored';
  const adId = stableId ? String(stableId) : `ad_slot_${adSeq}_${titleText.slice(0, 16)}`;

  return {
    video_id: adId,
    title: titleText,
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

/**
 * Extractor for classic video / playlist renderers.
 * @param {string} rawType
 * @param {Record<string, any>} node
 * @param {string} scope
 * @param {string} locale
 */
function extractLegacyVideoRenderer(rawType, node, scope, locale) {
  const videoId =
    node.videoId ||
    node.playlistId ||
    node.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId;
  if (typeof videoId !== 'string' || videoId.length === 0) return null;

  const isShort =
    rawType === 'reelItemRenderer' ||
    node.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url?.startsWith('/shorts/');
  const isMix =
    rawType === 'radioRenderer' ||
    rawType === 'compactRadioRenderer' ||
    Boolean(node.playlistId && String(node.playlistId).startsWith('RD'));

  const badgeLabels = [];
  if (Array.isArray(node.badges)) {
    for (const b of node.badges) {
      const label = b?.metadataBadgeRenderer?.label || b?.metadataBadgeRenderer?.style || '';
      if (label) badgeLabels.push(String(label));
    }
  }

  const isLive =
    badgeLabels.some((b) => /live|直播|라이브|ライブ/i.test(b)) ||
    Boolean(node.thumbnailOverlays?.some((o) => o?.thumbnailOverlayTimeStatusRenderer?.style === 'LIVE'));
  const isMembersOnly = badgeLabels.some((b) => MEMBERS_ONLY_BADGE_RE.test(b));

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
      node.thumbnailOverlays?.find((o) => o?.thumbnailOverlayTimeStatusRenderer)?.thumbnailOverlayTimeStatusRenderer
        ?.text,
    );

  return {
    video_id: videoId,
    title: extractYtText(node.title || node.headline) || '',
    channel_id: channelId,
    channel_name: channelName,
    scope,
    views: parseViewsWithLocale(extractYtText(node.viewCountText || node.shortViewCountText), locale),
    published_age_hours: parseRelativeAgeHoursWithLocale(extractYtText(node.publishedTimeText), locale),
    duration_sec: parseDurationSec(durationText),
    watched_percent: watchedPercent,
    is_short: Boolean(isShort),
    is_live: Boolean(isLive),
    is_ad: false,
    is_mix: Boolean(isMix),
    is_members_only: Boolean(isMembersOnly),
    is_subscribed:
      typeof node.subscribeButton?.subscribeButtonRenderer?.subscribed === 'boolean'
        ? node.subscribeButton.subscribeButtonRenderer.subscribed
        : scope === 'subscriptions'
          ? true
          : null,
    badges: badgeLabels,
    raw_type: rawType,
    feedback_tokens: extractFeedbackTokens(node),
  };
}

/**
 * Unwrap a `richItemRenderer` or `richSectionRenderer` banner into `{ rawType, node }`.
 * @param {unknown} item
 * @returns {{ rawType: string, node: Record<string, any> } | null}
 */
function unwrapCardContainer(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const obj = /** @type {Record<string, any>} */ (item);
  if (obj.richItemRenderer?.content) {
    return unwrapCardContainer(obj.richItemRenderer.content);
  }
  if (obj.richSectionRenderer?.content?.statementBannerRenderer) {
    return {
      rawType: 'statementBannerRenderer',
      node: obj.richSectionRenderer.content.statementBannerRenderer,
    };
  }
  if (obj.lockupViewModel && typeof obj.lockupViewModel === 'object') {
    return { rawType: 'lockupViewModel', node: obj.lockupViewModel };
  }
  if (obj.shortsLockupViewModel && typeof obj.shortsLockupViewModel === 'object') {
    return { rawType: 'shortsLockupViewModel', node: obj.shortsLockupViewModel };
  }
  for (const key of AD_RENDERER_KEYS) {
    if (obj[key] && typeof obj[key] === 'object') return { rawType: key, node: obj[key] };
  }
  for (const key of LEGACY_VIDEO_RENDERER_KEYS) {
    if (obj[key] && typeof obj[key] === 'object') return { rawType: key, node: obj[key] };
  }
  return null;
}

/**
 * Detect whether a JSON item is a removable shelf container and return the relative path
 * to its inner items array.
 * @param {unknown} item
 * @returns {Array<string> | null}
 */
function getShelfListRelPath(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const obj = /** @type {Record<string, any>} */ (item);
  if (Array.isArray(obj.richSectionRenderer?.content?.richShelfRenderer?.contents)) {
    return ['richSectionRenderer', 'content', 'richShelfRenderer', 'contents'];
  }
  if (Array.isArray(obj.richSectionRenderer?.content?.reelShelfRenderer?.items)) {
    return ['richSectionRenderer', 'content', 'reelShelfRenderer', 'items'];
  }
  if (Array.isArray(obj.reelShelfRenderer?.items)) {
    return ['reelShelfRenderer', 'items'];
  }
  if (Array.isArray(obj.gridShelfViewModel?.contents)) {
    return ['gridShelfViewModel', 'contents'];
  }
  if (Array.isArray(obj.shelfRenderer?.content?.verticalListRenderer?.items)) {
    return ['shelfRenderer', 'content', 'verticalListRenderer', 'items'];
  }
  if (Array.isArray(obj.shelfRenderer?.content?.horizontalListRenderer?.items)) {
    return ['shelfRenderer', 'content', 'horizontalListRenderer', 'items'];
  }
  if (Array.isArray(obj.shelfRenderer?.content?.expandedShelfContentsRenderer?.items)) {
    return ['shelfRenderer', 'content', 'expandedShelfContentsRenderer', 'items'];
  }
  if (Array.isArray(obj.horizontalCardListRenderer?.cards)) {
    return ['horizontalCardListRenderer', 'cards'];
  }
  if (Array.isArray(obj.richGridRowRenderer?.contents)) {
    return ['richGridRowRenderer', 'contents'];
  }
  return null;
}

/**
 * Classify whether `rawJson` contains feed continuation actions and distinguish
 * progressive `appendContinuationItemsAction` from chip/filter `reloadContinuationItemsCommand` (`[F-07]`).
 * @param {Record<string, any>} rawJson
 * @returns {{ isContinuation: boolean, isReloadCommand: boolean }}
 */
export function classifyContinuationEnvelope(rawJson) {
  if (!rawJson || typeof rawJson !== 'object') {
    return { isContinuation: false, isReloadCommand: false };
  }
  let isContinuation = false;
  let isReloadCommand = false;
  for (const key of CONTINUATION_ENVELOPE_KEYS) {
    const arr = rawJson[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      if (isNonFeedActionTarget(item)) continue;
      if (item.reloadContinuationItemsCommand) {
        isContinuation = true;
        isReloadCommand = true;
      } else if (item.appendContinuationItemsAction) {
        isContinuation = true;
      }
    }
  }
  return { isContinuation, isReloadCommand };
}

/**
 * Determine whether `rawJson` contains an actual feed continuation action.
 * @param {Record<string, any>} rawJson
 * @returns {boolean}
 */
export function hasContinuationEnvelope(rawJson) {
  return classifyContinuationEnvelope(rawJson).isContinuation;
}

/**
 * Parse a YouTube API / `ytInitialData` JSON object into a typed `FeedDocument` AST.
 *
 * @param {{
 *   scope: 'home' | 'watch_next' | 'search' | 'subscriptions',
 *   raw_json: Record<string, any>,
 *   locale?: string
 * }} payload
 */
export function parseFeedDocument(payload) {
  const { scope, raw_json: rawJson } = payload;
  const locale = normalizeLocaleTag(payload.locale);
  const { isContinuation, isReloadCommand } = classifyContinuationEnvelope(rawJson);

  /** @type {Array<{ kind: 'CardNode', arrayPath: Array<string | number>, index: number, rawType: string, rawNode: Record<string, any>, card: Record<string, any> }>} */
  const cards = [];
  /** @type {Array<{ kind: 'ShelfNode', arrayPath: Array<string | number>, index: number, listPath: Array<string | number> }>} */
  const shelves = [];
  /** @type {Array<{ kind: 'ContinuationNode', token: string, arrayPath: Array<string | number>, index: number }>} */
  const continuations = [];

  let adSeq = 0;

  /**
   * Dispatch card extraction by renderer key.
   * @param {string} rawType
   * @param {Record<string, any>} node
   */
  function extractCard(rawType, node) {
    if (rawType === 'lockupViewModel') return extractLockupViewModel(node, scope, locale);
    if (rawType === 'shortsLockupViewModel') return extractShortsLockupViewModel(node, scope, locale);
    if (AD_RENDERER_KEYS.has(rawType)) {
      adSeq += 1;
      return extractAdRenderer(rawType, node, scope, adSeq);
    }
    return extractLegacyVideoRenderer(rawType, node, scope, locale);
  }

  /**
   * Walk structured subtrees while tracking exact path coordinates for zero-shift bottom-up emission.
   * @param {unknown} cur
   * @param {Array<string | number>} path
   */
  function visit(cur, path) {
    if (!cur || typeof cur !== 'object') return;

    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) {
        const el = cur[i];
        if (!el || typeof el !== 'object' || Array.isArray(el)) continue;
        const obj = /** @type {Record<string, any>} */ (el);

        // Skip non-feed comment / live-chat / engagement continuation actions.
        if (isNonFeedActionTarget(obj)) {
          continue;
        }

        // First-class ContinuationNode (never stripped)
        const contToken = obj.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
        if (typeof contToken === 'string' && contToken.length > 0) {
          continuations.push({
            kind: 'ContinuationNode',
            token: contToken,
            arrayPath: [...path],
            index: i,
          });
          continue;
        }

        // First-class CardNode
        const unwrapped = unwrapCardContainer(obj);
        if (unwrapped) {
          const card = extractCard(unwrapped.rawType, unwrapped.node);
          if (card) {
            cards.push({
              kind: 'CardNode',
              arrayPath: [...path],
              index: i,
              rawType: unwrapped.rawType,
              rawNode: unwrapped.node,
              card,
            });
            continue;
          }
        }

        // Track removable ShelfNode and recurse into its child items
        const shelfRel = getShelfListRelPath(obj);
        if (shelfRel) {
          shelves.push({
            kind: 'ShelfNode',
            arrayPath: [...path],
            index: i,
            listPath: [...path, i, ...shelfRel],
          });
        }

        visit(obj, [...path, i]);
      }
      return;
    }

    for (const [k, v] of Object.entries(/** @type {Record<string, any>} */ (cur))) {
      visit(v, [...path, k]);
    }
  }

  // Scan every present feed envelope (never treat `contents` and `onResponseReceived*` as mutually exclusive).
  let visitedKnownRoot = false;
  if (rawJson?.contents) {
    if (scope === 'watch_next' && rawJson.contents?.twoColumnWatchNextResults?.secondaryResults) {
      visit(rawJson.contents.twoColumnWatchNextResults.secondaryResults, [
        'contents',
        'twoColumnWatchNextResults',
        'secondaryResults',
      ]);
    } else {
      visit(rawJson.contents, ['contents']);
    }
    visitedKnownRoot = true;
  }

  for (const envKey of CONTINUATION_ENVELOPE_KEYS) {
    if (Array.isArray(rawJson?.[envKey]) && rawJson[envKey].length > 0) {
      visit(rawJson[envKey], [envKey]);
      visitedKnownRoot = true;
    }
  }

  if (!visitedKnownRoot) {
    visit(rawJson, []);
  }

  return {
    kind: 'FeedDocument',
    scope,
    locale,
    isContinuation,
    isReloadCommand,
    cards,
    shelves,
    continuations,
    raw_nodes: cards.map((c) => c.rawNode),
  };
}

/**
 * Resolve a path array inside a cloned JSON object.
 * @param {any} root
 * @param {Array<string | number>} path
 */
function resolvePath(root, path) {
  let cur = root;
  for (const seg of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * Serialize a canonical string key for an array path.
 * @param {Array<string | number>} path
 */
function pathKey(path) {
  return JSON.stringify(path);
}

/**
 * Determine the top-level wrapper key of an array slot item (e.g. `richItemRenderer`,
 * `videoRenderer`, `lockupViewModel`) so slot-preserving reordering only permutes
 * structurally compatible container items.
 * @param {unknown} item
 * @returns {string}
 */
function getSlotWrapperKind(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return 'unknown';
  const keys = Object.keys(/** @type {Record<string, unknown>} */ (item));
  const preferred = keys.find((k) => k.endsWith('Renderer') || k.endsWith('ViewModel'));
  return preferred || (keys.length > 0 ? keys[0] : 'unknown');
}

/**
 * Determine the reorder group key for a card's `arrayPath`.
 * Cards inside `richGridRowRenderer.contents` share their parent grid's group so
 * reordering can move cards smoothly across grid rows while preserving per-row structure.
 * @param {Array<string | number>} arrayPath
 * @returns {string}
 */
function getReorderGroupKey(arrayPath) {
  const len = arrayPath.length;
  if (
    len >= 3 &&
    arrayPath[len - 1] === 'contents' &&
    arrayPath[len - 2] === 'richGridRowRenderer' &&
    typeof arrayPath[len - 3] === 'number'
  ) {
    return `grid_rows:${JSON.stringify(arrayPath.slice(0, len - 3))}`;
  }
  return `array:${JSON.stringify(arrayPath)}`;
}

/**
 * Emit a transformed (stripped + slot-preserving reordered) clone of `rawJson` using exact
 * AST node coordinates.
 *
 * Phase 1 (Reorder before splice): Groups surviving `CardNode` slots by `(containerGroup, wrapperKind)`
 * and permutes ONLY surviving card slots in-place according to `rankedIndices`, leaving dropped
 * indices, non-card sections (`richSectionRenderer`), and `ContinuationNode`s untouched.
 * Phase 2 (Bottom-up strip): Processes removals in a dynamic depth-descending loop (deepest ->
 * shallowest), bubbling newly emptied nested shelves up without array index shifting.
 *
 * @param {Record<string, any>} rawJson
 * @param {ReturnType<typeof parseFeedDocument>} ast
 * @param {string[]} excludeVideoIds
 * @param {number[] | null} [excludeIndices]
 * @param {number[] | null} [rankedIndices]
 * @returns {{ raw_json: Record<string, any>, removed_count: number, reordered_count: number }}
 */
export function emitTransformedJson(
  rawJson,
  ast,
  excludeVideoIds,
  excludeIndices = null,
  rankedIndices = null,
) {
  const hasIndexList = Array.isArray(excludeIndices);
  const excludeSet = hasIndexList ? null : new Set(excludeVideoIds);
  const cloned = structuredClone(rawJson);

  /** @type {Set<number>} */
  const excludedCardIdxSet = new Set();
  /** @type {Array<(typeof ast.cards)[number]>} */
  const targets = [];
  if (hasIndexList) {
    for (const idx of excludeIndices) {
      if (typeof idx === 'number' && idx >= 0 && idx < ast.cards.length && !excludedCardIdxSet.has(idx)) {
        excludedCardIdxSet.add(idx);
        targets.push(ast.cards[idx]);
      }
    }
  } else if (excludeSet && excludeSet.size > 0) {
    for (let i = 0; i < ast.cards.length; i += 1) {
      const node = ast.cards[i];
      if (excludeSet.has(node.card.video_id)) {
        excludedCardIdxSet.add(i);
        targets.push(node);
      }
    }
  }

  // Phase 1: Slot-preserving in-place reorder of surviving cards before any removal splice
  let reorderedCount = 0;
  if (Array.isArray(rankedIndices) && rankedIndices.length > 1) {
    /** @type {Map<number, number>} */
    const rankOrderMap = new Map();
    for (let pos = 0; pos < rankedIndices.length; pos += 1) {
      rankOrderMap.set(rankedIndices[pos], pos);
    }

    /** @type {Map<string, Array<{ cardIdx: number, arrayPath: Array<string | number>, index: number, rank: number }>>} */
    const slotGroups = new Map();
    for (let i = 0; i < ast.cards.length; i += 1) {
      if (excludedCardIdxSet.has(i)) continue;
      const rank = rankOrderMap.get(i);
      if (rank === undefined) continue;
      const node = ast.cards[i];
      const arr = resolvePath(cloned, node.arrayPath);
      if (!Array.isArray(arr) || node.index < 0 || node.index >= arr.length) continue;
      const slotItem = arr[node.index];
      if (!slotItem || typeof slotItem !== 'object' || 'continuationItemRenderer' in slotItem) continue;

      const wrapperKind = getSlotWrapperKind(slotItem);
      const groupKey = `${getReorderGroupKey(node.arrayPath)}::${wrapperKind}`;
      let group = slotGroups.get(groupKey);
      if (!group) {
        group = [];
        slotGroups.set(groupKey, group);
      }
      group.push({ cardIdx: i, arrayPath: node.arrayPath, index: node.index, rank });
    }

    for (const group of slotGroups.values()) {
      if (group.length < 2) continue;
      const sortedByRank = [...group].sort((a, b) => a.rank - b.rank || a.cardIdx - b.cardIdx);
      let changed = false;
      for (let k = 0; k < group.length; k += 1) {
        if (sortedByRank[k].cardIdx !== group[k].cardIdx) {
          changed = true;
          break;
        }
      }
      if (!changed) continue;

      const sortedValues = sortedByRank.map((entry) => {
        const srcArr = resolvePath(cloned, entry.arrayPath);
        return srcArr[entry.index];
      });
      for (let k = 0; k < group.length; k += 1) {
        const dest = group[k];
        const destArr = resolvePath(cloned, dest.arrayPath);
        destArr[dest.index] = sortedValues[k];
        if (sortedByRank[k].cardIdx !== dest.cardIdx) {
          reorderedCount += 1;
        }
      }
    }
  }

  if (targets.length === 0) {
    return { raw_json: cloned, removed_count: 0, reordered_count: reorderedCount };
  }

  /** @type {Map<string, (typeof ast.shelves)[number]>} */
  const shelfByListKey = new Map();
  let maxDepth = 0;
  for (const shelf of ast.shelves) {
    shelfByListKey.set(pathKey(shelf.listPath), shelf);
    if (shelf.listPath.length > maxDepth) maxDepth = shelf.listPath.length;
    if (shelf.arrayPath.length > maxDepth) maxDepth = shelf.arrayPath.length;
  }

  /** @type {Map<number, Map<string, { arrayPath: Array<string | number>, indexSet: Set<number> }>>} */
  const remByDepth = new Map();

  /**
   * @param {Array<string | number>} arrayPath
   * @param {number} index
   */
  function enqueueRemoval(arrayPath, index) {
    const d = arrayPath.length;
    if (d > maxDepth) maxDepth = d;
    let levelMap = remByDepth.get(d);
    if (!levelMap) {
      levelMap = new Map();
      remByDepth.set(d, levelMap);
    }
    const key = pathKey(arrayPath);
    let bucket = levelMap.get(key);
    if (!bucket) {
      bucket = { arrayPath, indexSet: new Set() };
      levelMap.set(key, bucket);
    }
    bucket.indexSet.add(index);
  }

  for (const node of targets) {
    enqueueRemoval(node.arrayPath, node.index);
  }

  let removedCount = 0;

  // Phase 2: Dynamic bottom-up loop: deepest arrays mutate first, then bubble emptied shelves up to shallower depths.
  for (let d = maxDepth; d >= 0; d -= 1) {
    const levelMap = remByDepth.get(d);
    if (!levelMap) continue;

    for (const [key, { arrayPath, indexSet }] of levelMap.entries()) {
      const arr = resolvePath(cloned, arrayPath);
      if (!Array.isArray(arr)) continue;

      const sortedIndices = [...indexSet].sort((a, b) => b - a);
      let removedHere = false;
      for (const idx of sortedIndices) {
        if (idx < 0 || idx >= arr.length) continue;
        const item = arr[idx];
        if (item && typeof item === 'object' && 'continuationItemRenderer' in item) continue;
        arr.splice(idx, 1);
        removedCount += 1;
        removedHere = true;
      }

      if (removedHere && arr.length === 0) {
        const ownerShelf = shelfByListKey.get(key);
        if (ownerShelf) {
          enqueueRemoval(ownerShelf.arrayPath, ownerShelf.index);
        }
      }
    }
  }

  // Compact surviving items densely across `richGridRowRenderer` rows to eliminate layout holes (`[F-08]`).
  /** @type {Map<string, Array<string | number>>} */
  const touchedGridParents = new Map();
  for (const node of targets) {
    const ap = node.arrayPath;
    if (
      ap.length >= 3 &&
      ap[ap.length - 1] === 'contents' &&
      ap[ap.length - 2] === 'richGridRowRenderer' &&
      typeof ap[ap.length - 3] === 'number'
    ) {
      const parentPath = ap.slice(0, ap.length - 3);
      touchedGridParents.set(pathKey(parentPath), parentPath);
    }
  }

  if (touchedGridParents.size > 0) {
    /** @type {Map<string, number>} */
    const origRowSizes = new Map();
    for (const c of ast.cards) {
      const ap = c.arrayPath;
      if (
        ap.length >= 3 &&
        ap[ap.length - 1] === 'contents' &&
        ap[ap.length - 2] === 'richGridRowRenderer'
      ) {
        const rk = pathKey(ap);
        origRowSizes.set(rk, Math.max(origRowSizes.get(rk) || 0, c.index + 1));
      }
    }

    for (const parentPath of touchedGridParents.values()) {
      const gridArr = resolvePath(cloned, parentPath);
      if (!Array.isArray(gridArr)) continue;

      const rowIndices = [];
      const capacities = [];
      const allItems = [];
      for (let r = 0; r < gridArr.length; r += 1) {
        const entry = gridArr[r];
        const contents = entry?.richGridRowRenderer?.contents;
        if (!Array.isArray(contents)) continue;
        rowIndices.push(r);
        const origKey = pathKey([...parentPath, r, 'richGridRowRenderer', 'contents']);
        capacities.push(Math.max(contents.length, origRowSizes.get(origKey) || 3));
        for (const it of contents) allItems.push(it);
      }

      if (rowIndices.length === 0) continue;
      let cursor = 0;
      const emptyRowPositions = [];
      for (let k = 0; k < rowIndices.length; k += 1) {
        const r = rowIndices[k];
        const cap = capacities[k];
        const slice = allItems.slice(cursor, cursor + cap);
        cursor += slice.length;
        gridArr[r].richGridRowRenderer.contents = slice;
        if (slice.length === 0) {
          emptyRowPositions.push(r);
        }
      }
      for (let e = emptyRowPositions.length - 1; e >= 0; e -= 1) {
        gridArr.splice(emptyRowPositions[e], 1);
      }
    }
  }

  return { raw_json: cloned, removed_count: removedCount, reordered_count: reorderedCount };
}

/**
 * Emit a stripped clone of `rawJson` using exact AST node coordinates (backward-compatible wrapper).
 *
 * @param {Record<string, any>} rawJson
 * @param {ReturnType<typeof parseFeedDocument>} ast
 * @param {string[]} excludeVideoIds
 * @param {number[] | null} [excludeIndices]
 * @returns {{ raw_json: Record<string, any>, removed_count: number }}
 */
export function emitStrippedJson(rawJson, ast, excludeVideoIds, excludeIndices = null) {
  const { raw_json, removed_count } = emitTransformedJson(rawJson, ast, excludeVideoIds, excludeIndices, null);
  return { raw_json, removed_count };
}
