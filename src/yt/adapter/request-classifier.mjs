/**
 * @fileoverview Pure YouTube HTTP/HTML request & browse classification (`yt.adapter`).
 * Extracted cleanly from `net-interceptor.mjs` so routing truth stays domain-owned and testable.
 */

const EXPLICIT_BROWSE_SCOPES = {
  FEwhat_to_watch: 'home',
  FEsubscriptions: 'subscriptions',
};

const SCOPE_PATH_MAP = {
  home: '/',
  watch_next: '/watch',
  search: '/results',
  subscriptions: '/feed/subscriptions',
};

/**
 * Derive a target scope from a YouTube page URL pathname if it matches one of the 4 supported scopes.
 * @param {string | undefined | null} urlStr
 * @returns {'home' | 'watch_next' | 'search' | 'subscriptions' | null}
 */
export function inferScopeFromPageUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return null;
  try {
    const pathname = new URL(urlStr).pathname;
    if (pathname === '/' || pathname === '') return 'home';
    if (pathname.startsWith('/watch')) return 'watch_next';
    if (pathname.startsWith('/results')) return 'search';
    if (pathname.startsWith('/feed/subscriptions')) return 'subscriptions';
  } catch {
    return null;
  }
  return null;
}

/**
 * Classify a YouTube main_frame or `/youtubei/v1/*` request into scope and payload kind.
 *
 * @param {{
 *   url: string,
 *   request_type: string,
 *   method?: string,
 *   page_url?: string,
 *   body_json?: Record<string, unknown> | null,
 *   tab_scope?: string | null
 * }} info
 * @returns {{
 *   matched: boolean,
 *   kind?: 'main_frame' | 'browse' | 'search' | 'next' | 'other',
 *   scope?: 'home' | 'watch_next' | 'search' | 'subscriptions',
 *   target?: string,
 *   is_continuation?: boolean,
 *   explicit_scope?: boolean
 * }}
 */
export function classifyYouTubeRequest({
  url,
  request_type,
  body_json = null,
  tab_scope = null,
  page_url = null,
}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { matched: false };
  }
  const pathname = parsedUrl.pathname;

  if (request_type === 'main_frame') {
    const scope = inferScopeFromPageUrl(url);
    if (!scope) return { matched: false };
    return {
      matched: true,
      kind: 'main_frame',
      scope,
      target: SCOPE_PATH_MAP[scope],
      is_continuation: false,
      explicit_scope: true,
    };
  }

  if (request_type === 'xmlhttprequest' || request_type === 'fetch') {
    const hasContinuation =
      typeof body_json?.continuation === 'string' && body_json.continuation.length > 0;

    if (pathname.startsWith('/youtubei/v1/search')) {
      return {
        matched: true,
        kind: 'search',
        scope: 'search',
        target: pathname,
        is_continuation: hasContinuation,
        explicit_scope: true,
      };
    }

    if (pathname.startsWith('/youtubei/v1/next')) {
      return {
        matched: true,
        kind: 'next',
        scope: 'watch_next',
        target: pathname,
        is_continuation: hasContinuation,
        explicit_scope: true,
      };
    }

    if (pathname.startsWith('/youtubei/v1/browse')) {
      const browseId = typeof body_json?.browseId === 'string' ? body_json.browseId : '';
      if (browseId && Object.hasOwn(EXPLICIT_BROWSE_SCOPES, browseId)) {
        const scope = EXPLICIT_BROWSE_SCOPES[browseId];
        return {
          matched: true,
          kind: 'browse',
          scope,
          target: browseId,
          is_continuation: hasContinuation,
          explicit_scope: true,
        };
      }
      if (browseId && !hasContinuation) {
        return { matched: false, kind: 'browse', target: browseId };
      }
      const pageDerived = inferScopeFromPageUrl(page_url);
      const effectiveTabScope = tab_scope === 'subscriptions' || tab_scope === 'home' ? tab_scope : null;
      const inherited =
        effectiveTabScope ||
        (pageDerived === 'subscriptions' || pageDerived === 'home' ? pageDerived : 'home');
      if (hasContinuation || !body_json || !browseId) {
        return {
          matched: true,
          kind: 'browse',
          scope: inherited,
          target: pathname,
          is_continuation: hasContinuation,
          explicit_scope: false,
        };
      }
      return { matched: false, kind: 'browse', target: pathname };
    }
  }

  return { matched: false };
}

/**
 * Detect whether an ambiguous `/browse` JSON payload is actually a non-target browse page
 * (e.g. channel header, library, playlist, or history) when request body metadata is absent.
 * @param {Record<string, unknown>} rawJson
 * @param {boolean} isCont
 * @returns {boolean}
 */
export function looksLikeNonTargetBrowseJson(rawJson, isCont) {
  if (isCont || !rawJson || typeof rawJson !== 'object') return false;
  const header = /** @type {Record<string, unknown> | undefined} */ (rawJson.header);
  if (!header || typeof header !== 'object') return false;
  if (
    header.c4TabbedHeaderRenderer ||
    header.pageHeaderRenderer ||
    header.carouselHeaderRenderer ||
    header.playlistHeaderRenderer ||
    header.interactiveTabbedHeaderRenderer
  ) {
    return true;
  }
  return false;
}
