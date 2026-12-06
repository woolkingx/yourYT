/**
 * Lightweight Isolated World content script.
 * All feed filtering happens at the Firefox network layer (`net-interceptor.mjs`);
 * this script handles only:
 * 1. User `picked` detection (middle-click / modifier-click) -> Background `yt.history.markPicked`
 * 2. Local SPA counter reset (`yt-navigate-start`) + first-screen / navigation floor check (`yt-navigate-finish`)
 * 3. Bounded native-scroll viewport-floor nudge when heavy filtering leaves too few visible cards,
 *    using cross-frame `requestAnimationFrame` + `userScrolled` guard so `IntersectionObserver` fires reliably.
 */

import { createLogger } from '../core/logger.mjs';

const isoLog = createLogger('isolated', (line) => {
  console.info(`[yourYT] ${line}`);
  browser.runtime.sendMessage({ type: 'youryt_append_log', line }).catch(() => {});
});
isoLog.info(`Isolated World loaded on ${window.location.pathname}`);

let rpcSeq = 1;
let autoLoadCount = 0;
let userScrolled = false;
let pendingNudgeTimer = null;

/**
 * Send an RPC2 request to the Background script.
 * @param {string} method
 * @param {Record<string, unknown>} params
 */
async function callBackground(method, params) {
  const res = await browser.runtime.sendMessage({
    jsonrpc: '2.0',
    id: `iso_${rpcSeq++}`,
    method,
    params,
  });
  if (res?.error) throw new Error(res.error.message || 'Background RPC error');
  return res?.result;
}

/**
 * Extract video ID from a clicked anchor element.
 * @param {EventTarget | null} target
 * @returns {string | null}
 */
function extractVideoIdFromAnchor(target) {
  const anchor = target instanceof Element ? target.closest('a[href]') : null;
  if (!anchor) return null;
  try {
    const url = new URL(anchor.getAttribute('href') || '', window.location.origin);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    if (url.pathname.startsWith('/shorts/')) return url.pathname.split('/')[2] || null;
  } catch {
    return null;
  }
  return null;
}

/** @param {MouseEvent} event */
function handlePickEvent(event) {
  const isMiddleClick = event.type === 'auxclick' && event.button === 1;
  const isNewTabClick = event.type === 'click' && (event.ctrlKey || event.metaKey || event.shiftKey);
  if (!isMiddleClick && !isNewTabClick) return;
  const videoId = extractVideoIdFromAnchor(event.target);
  if (!videoId) return;
  callBackground('yt.history.markPicked', { video_id: videoId }).catch(() => {});
}

document.addEventListener('auxclick', handlePickEvent, { capture: true });
document.addEventListener('click', handlePickEvent, { capture: true });

// Reset auto-load guard & record manual scroll activity whenever the user interacts
function markManualScroll() {
  autoLoadCount = 0;
  userScrolled = true;
}

window.addEventListener('wheel', markManualScroll, { passive: true });
window.addEventListener('touchmove', markManualScroll, { passive: true });
window.addEventListener('keydown', (e) => {
  if (e.key === 'PageDown' || e.key === 'ArrowDown' || e.key === ' ') {
    markManualScroll();
  }
});

// Reset local counters only on SPA navigation start (never race Background tabSummaries)
window.addEventListener('yt-navigate-start', () => {
  autoLoadCount = 0;
  userScrolled = false;
  if (pendingNudgeTimer !== null) {
    clearTimeout(pendingNudgeTimer);
    pendingNudgeTimer = null;
  }
});

/**
 * Locate the currently visible feed container for the given scope.
 * @param {string} scope
 * @returns {Element}
 */
function getActiveFeedRoot(scope) {
  if (scope === 'watch_next') {
    return document.querySelector('#related') || document.querySelector('#secondary') || document.body;
  }
  if (scope === 'search') {
    return document.querySelector('ytd-search:not([hidden])') || document.querySelector('ytd-search') || document.body;
  }
  return (
    document.querySelector('ytd-browse:not([hidden]) #primary') ||
    document.querySelector('ytd-browse:not([hidden])') ||
    document.body
  );
}

const VISIBLE_CARD_SELECTORS = [
  'ytd-rich-item-renderer',
  'ytd-video-renderer',
  'ytd-compact-video-renderer',
  'ytd-grid-video-renderer',
  'yt-lockup-view-model',
].join(', ');

/**
 * Count currently rendered, visible top-level video cards within `root`,
 * ignoring nested card elements (`yt-lockup-view-model` inside `ytd-rich-item-renderer`).
 * @param {Element} root
 * @returns {number}
 */
export function countVisibleCards(root) {
  let count = 0;
  for (const el of root.querySelectorAll(VISIBLE_CARD_SELECTORS)) {
    if (el.closest('[hidden]')) continue;
    if (el.parentElement && el.parentElement.closest(VISIBLE_CARD_SELECTORS)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) count += 1;
  }
  return count;
}

const FLOOR_RETRY_DELAYS_MS = [350, 600, 1000];

/**
 * Trigger YouTube's native loader safely when visible cards fall below `min_visible_cards`,
 * retrying up to 3 times if DOM `ytd-continuation-item-renderer` is still hydrating and
 * holding scroll across animation frames so native `IntersectionObserver` observes the intersect.
 *
 * @param {{
 *   scope: string,
 *   native_scroll?: { enabled?: boolean, min_visible_cards?: number, max_auto_loads?: number }
 * }} opts
 * @param {number} [attempt]
 */
function scheduleViewportFloorCheck(opts, attempt = 0) {
  const cfg = opts.native_scroll || {};
  if (!cfg.enabled || !opts.scope) return;

  const minVisible = typeof cfg.min_visible_cards === 'number' ? cfg.min_visible_cards : 12;
  const maxAutoLoads = typeof cfg.max_auto_loads === 'number' ? cfg.max_auto_loads : 5;
  if (maxAutoLoads <= 0 || autoLoadCount >= maxAutoLoads) return;

  if (pendingNudgeTimer !== null) {
    clearTimeout(pendingNudgeTimer);
  }

  const delay = FLOOR_RETRY_DELAYS_MS[Math.min(attempt, FLOOR_RETRY_DELAYS_MS.length - 1)];
  pendingNudgeTimer = setTimeout(() => {
    pendingNudgeTimer = null;
    if (autoLoadCount >= maxAutoLoads) return;

    const root = getActiveFeedRoot(opts.scope);
    if (!root) return;

    const visibleCount = countVisibleCards(root);
    if (visibleCount >= minVisible) return;

    const continuationEl = root.querySelector('ytd-continuation-item-renderer');
    if (!continuationEl) {
      if (attempt + 1 < FLOOR_RETRY_DELAYS_MS.length) {
        scheduleViewportFloorCheck(opts, attempt + 1);
      }
      return;
    }

    autoLoadCount += 1;
    userScrolled = false;
    isoLog.info(
      `Native-scroll floor nudge ${autoLoadCount}/${maxAutoLoads} (scope=${opts.scope}, visible=${visibleCount}<${minVisible})`,
    );

    const prevY = window.scrollY;
    continuationEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
    window.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('resize'));

    // Keep the continuation element in view across frames so YouTube's IntersectionObserver triggers;
    // only restore scrollY === 0 if the user has not manually scrolled in the meantime.
    requestAnimationFrame(() => {
      setTimeout(() => {
        if (prevY === 0 && !userScrolled && window.scrollY !== prevY) {
          window.scrollTo(0, 0);
        }
      }, 180);
    });
  }, delay);
}

/**
 * Check active tab summary on initial mount / `yt-navigate-finish` so initial `main_frame`
 * pages that rendered before listener registration still receive viewport-floor protection.
 */
async function triggerFloorCheckFromSummary() {
  try {
    const summary = await callBackground('yt.ui.getPageSummary', {});
    const profile = summary?.active_profile;
    if (!summary?.enabled || !summary?.scope || !profile?.scopes?.[summary.scope]) return;
    scheduleViewportFloorCheck({
      scope: summary.scope,
      native_scroll: profile.native_scroll,
    });
  } catch {
    // Non-fatal during startup.
  }
}

browser.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'youryt_reset_debug') {
    isoLog.clear();
    return;
  }
  if (msg.type === 'youryt_batch_filtered') {
    scheduleViewportFloorCheck(msg, 0);
  }
});

window.addEventListener('yt-navigate-finish', () => {
  void triggerFloorCheckFromSummary();
});

if (document.readyState === 'complete' || document.readyState === 'interactive') {
  void triggerFloorCheckFromSummary();
} else {
  document.addEventListener('DOMContentLoaded', () => void triggerFloorCheckFromSummary(), { once: true });
}
