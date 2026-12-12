/**
 * @fileoverview Thin Firefox MV2 `webRequest.filterResponseData` network adapter.
 * Guards 304/empty bodies and negative `tabId` pre-hydration states (`[F-12]`, `[F-23]`),
 * delegating classification and batch transformation cleanly to `background.mjs` RPC pipeline.
 */

const REQUEST_URLS = [
  'https://www.youtube.com/*',
  'https://www.youtube.com/youtubei/v1/browse*',
  'https://www.youtube.com/youtubei/v1/search*',
  'https://www.youtube.com/youtubei/v1/next*',
];

/**
 * Decode `webRequest.onBeforeRequest` `requestBody.raw` bytes as JSON if present.
 * @param {any} requestBody
 * @returns {Record<string, unknown> | null}
 */
export function parseRequestBodyJson(requestBody) {
  const rawList = requestBody?.raw;
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  try {
    const decoder = new TextDecoder('utf-8');
    let text = '';
    for (const part of rawList) {
      if (part?.bytes) {
        text += decoder.decode(part.bytes, { stream: true });
      }
    }
    text += decoder.decode();
    if (!text.trim().startsWith('{')) return null;
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Merge `ArrayBuffer[]` chunks into one `Uint8Array`.
 * @param {ArrayBuffer[]} chunks
 * @returns {Uint8Array}
 */
function concatChunks(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(new Uint8Array(c), offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Safely resolve effective positive tabId for a request (`[F-12]`).
 * @param {number} rawTabId
 * @returns {Promise<{ tabId: number, ephemeral: boolean }>}
 */
async function resolveEffectiveTabId(rawTabId) {
  if (typeof rawTabId === 'number' && rawTabId >= 0) {
    return { tabId: rawTabId, ephemeral: false };
  }
  try {
    const active = await browser.tabs.query({ active: true, currentWindow: true });
    const cand = active?.find((t) => typeof t?.id === 'number' && t.id >= 0);
    if (cand && typeof cand.id === 'number') {
      return { tabId: cand.id, ephemeral: true };
    }
  } catch {
    // Ignore tab query restriction.
  }
  return { tabId: -1, ephemeral: true };
}

/**
 * Install the Firefox MV2 `webRequest.onBeforeRequest` stream filter adapter.
 *
 * @param {{
 *   isReady?: () => boolean,
 *   isEnabled: () => boolean,
 *   isScopeEnabled: (scope: string) => boolean,
 *   getTabScope: (tabId: number) => string | null,
 *   classifyRequest: (params: Record<string, unknown>) => {
 *     matched: boolean,
 *     kind?: string,
 *     scope?: string,
 *     is_continuation?: boolean,
 *     explicit_scope?: boolean
 *   },
 *   onMainFrameNavigation?: (tabId: number, url: string, scope?: string) => void,
 *   onNonTargetOrDisabledNavigation?: (tabId: number) => void,
 *   onApiContext?: (ctx: { context: Record<string, unknown>, api_key: string | null }) => void,
 *   onFilterPayload: (payload: {
 *     tabId: number,
 *     ephemeral: boolean,
 *     url: string,
 *     kind: 'main_frame_html' | 'api_json',
 *     scope: string,
 *     explicitScope: boolean,
 *     isContinuation: boolean,
 *     rawText: string,
 *     locale?: string
 *   }) => Promise<{ modified: boolean, outputText?: string, passthrough?: boolean }>,
 *   logError?: (msg: string) => void
 * }} deps
 */
export function installNetworkInterceptor(deps) {
  if (!browser?.webRequest?.filterResponseData) {
    deps.logError?.('webRequest.filterResponseData unavailable');
    return;
  }

  /** @type {Map<string, string>} */
  const requestLanguages = new Map();
  const MAX_LANG_ENTRIES = 512;

  function setRequestLanguage(requestId, lang) {
    if (!requestId || !lang) return;
    if (requestLanguages.size >= MAX_LANG_ENTRIES && !requestLanguages.has(requestId)) {
      const oldestKey = requestLanguages.keys().next().value;
      if (oldestKey !== undefined) requestLanguages.delete(oldestKey);
    }
    requestLanguages.set(requestId, lang);
  }

  function clearRequestLanguage(requestId) {
    if (requestId) requestLanguages.delete(requestId);
  }

  function trackRequestLanguage(details) {
    if (details.requestId && Array.isArray(details.requestHeaders)) {
      const al = details.requestHeaders.find((h) => h?.name?.toLowerCase() === 'accept-language')?.value;
      if (al) {
        const primary = String(al).split(',')[0]?.split(';')[0]?.trim();
        if (primary) setRequestLanguage(details.requestId, primary);
      }
    }
  }

  browser.webRequest.onBeforeSendHeaders.addListener(
    trackRequestLanguage,
    { urls: REQUEST_URLS, types: ['main_frame', 'xmlhttprequest'] },
    ['requestHeaders'],
  );

  const cleanupListener = (details) => clearRequestLanguage(details?.requestId);
  browser.webRequest.onCompleted?.addListener(
    cleanupListener,
    { urls: REQUEST_URLS, types: ['main_frame', 'xmlhttprequest'] },
  );
  browser.webRequest.onErrorOccurred?.addListener(
    cleanupListener,
    { urls: REQUEST_URLS, types: ['main_frame', 'xmlhttprequest'] },
  );

  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      const booted = typeof deps.isReady === 'function' ? deps.isReady() : true;
      if (booted && !deps.isEnabled()) {
        clearRequestLanguage(details.requestId);
        return;
      }
      if (details.type !== 'main_frame' && details.type !== 'xmlhttprequest') {
        clearRequestLanguage(details.requestId);
        return;
      }

      const bodyJson = details.type === 'xmlhttprequest' ? parseRequestBodyJson(details.requestBody) : null;
      if (bodyJson?.context && typeof bodyJson.context === 'object' && deps.onApiContext) {
        let apiKey = null;
        try {
          apiKey = new URL(details.url).searchParams.get('key');
        } catch {
          apiKey = null;
        }
        deps.onApiContext({ context: bodyJson.context, api_key: apiKey });
      }

      const tabScopeHint = typeof details.tabId === 'number' && details.tabId >= 0
        ? deps.getTabScope(details.tabId)
        : null;

      const classified = deps.classifyRequest({
        url: details.url,
        request_type: details.type,
        method: details.method,
        page_url: details.documentUrl || details.originUrl || '',
        body_json: bodyJson,
        tab_scope: tabScopeHint,
      });

      if (!classified?.matched || !classified.scope) {
        clearRequestLanguage(details.requestId);
        if (details.type === 'main_frame' && typeof details.tabId === 'number' && details.tabId >= 0) {
          deps.onMainFrameNavigation?.(details.tabId, details.url);
          deps.onNonTargetOrDisabledNavigation?.(details.tabId);
        }
        return;
      }

      const payloadKind = details.type === 'main_frame' ? 'main_frame_html' : 'api_json';
      const scope = classified.scope;
      const explicitScope = Boolean(classified.explicit_scope ?? (details.type === 'main_frame' || bodyJson?.browseId));
      const isCont = Boolean(
        classified.is_continuation ||
          (typeof bodyJson?.continuation === 'string' && bodyJson.continuation.length > 0),
      );

      // Avoid buffering main_frame/XHR if booted and this scope is explicitly disabled
      if (booted && explicitScope && !deps.isScopeEnabled(scope)) {
        clearRequestLanguage(details.requestId);
        if (typeof details.tabId === 'number' && details.tabId >= 0) {
          if (details.type === 'main_frame') {
            deps.onMainFrameNavigation?.(details.tabId, details.url, scope);
          }
          deps.onNonTargetOrDisabledNavigation?.(details.tabId);
        }
        return;
      }

      if (details.type === 'main_frame' && typeof details.tabId === 'number' && details.tabId >= 0) {
        deps.onMainFrameNavigation?.(details.tabId, details.url, scope);
      }

      const filter = browser.webRequest.filterResponseData(details.requestId);
      const chunks = [];

      filter.ondata = (event) => {
        if (event.data && event.data.byteLength > 0) {
          chunks.push(event.data);
        }
      };

      filter.onstop = async () => {
        const reqLocale = requestLanguages.get(details.requestId);
        requestLanguages.delete(details.requestId);

        if (chunks.length === 0) {
          filter.close();
          return;
        }

        const combined = concatChunks(chunks);
        let closed = false;
        const safeWriteClose = (bytesOrText) => {
          if (closed) return;
          closed = true;
          try {
            if (typeof bytesOrText === 'string') {
              filter.write(new TextEncoder().encode(bytesOrText));
            } else {
              filter.write(bytesOrText);
            }
          } catch {
            // Stream already errored/disconnected.
          }
          try {
            filter.close();
          } catch {
            // Ignore duplicate close.
          }
        };

        try {
          const { tabId, ephemeral } = await resolveEffectiveTabId(details.tabId);
          const rawText = new TextDecoder('utf-8').decode(combined);
          const res = await deps.onFilterPayload({
            tabId,
            ephemeral,
            url: details.url,
            kind: payloadKind,
            scope,
            explicitScope,
            isContinuation: isCont,
            rawText,
            locale: reqLocale,
          });
          if (res?.modified && typeof res.outputText === 'string') {
            safeWriteClose(res.outputText);
          } else {
            safeWriteClose(combined);
          }
        } catch (err) {
          deps.logError?.(`Stream handler fallback: ${err instanceof Error ? err.message : String(err)}`);
          safeWriteClose(combined);
        }
      };

      filter.onerror = () => {
        requestLanguages.delete(details.requestId);
        try {
          filter.close();
        } catch {
          // Ignore close error.
        }
      };
    },
    { urls: REQUEST_URLS, types: ['main_frame', 'xmlhttprequest'] },
    ['blocking', 'requestBody'],
  );
}
