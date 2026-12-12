/**
 * @fileoverview Lightweight Isolated World content script (`isolated-world.mjs`).
 * Handles:
 * 1. Confirmed viewport screen display tracking (`IntersectionObserver >= 50%` + 300ms dwell, max 1/nav) -> `yt.history.markShown`
 * 2. Picked tracking (normal left-click + middle/modifier click) -> `yt.history.markPicked`
 * 3. Watched playback progress (`/watch` & `/shorts/`) -> `yt.history.markWatched`
 * 4. Bounded native-scroll viewport-floor nudging preserving scroll `prevY` (`[F-23]`).
 */

import { createLogger } from '../core/logger.mjs';
import { createRpcRequest } from '../core/rpc2.mjs';

let rpcSeq = 1;
async function callBackground(method, params) {
  const req = createRpcRequest(`iso_${rpcSeq++}`, method, params);
  const res = await browser.runtime.sendMessage(req);
  if (res?.error) throw new Error(res.error.message || 'Background RPC error');
  return res?.result;
}

const isoLog = createLogger('isolated', (line) => {
  const lvl = line.includes('[ERROR]') ? 'error' : line.includes('[WARN]') ? 'warn' : 'info';
  void callBackground('yt.ui.appendLog', { level: lvl, scope: 'isolated', line }).catch(() => {});
});
isoLog.info(`Isolated World loaded on ${window.location.pathname}`);

let autoLoadCount = 0;
let userScrolled = false;
let pendingNudgeTimer = null;
let currentScope = '';
let navGeneration = 0;

// ==================== 1. Viewport Screen Display Tracking (`shown_count`) ====================

const SHOWN_DWELL_MS = 300;
const SHOWN_BATCH_DEBOUNCE_MS = 250;

/** @type {Set<string>} */
const reportedShownIds = new Set();
/** @type {Set<string>} */
const pendingShownBatch = new Set();
/** @type {WeakMap<Element, ReturnType<typeof setTimeout>>} */
const dwellTimers = new WeakMap();
let flushShownTimer = null;
let lastVideoWatchKey = '';
let lastReportedWatchPct = -1;

const VISIBLE_CARD_SELECTORS = [
  'ytd-rich-item-renderer',
  'ytd-video-renderer',
  'ytd-compact-video-renderer',
  'ytd-grid-video-renderer',
  'yt-lockup-view-model',
].join(', ');

/**
 * Extract video ID from direct anchor/ancestor only (strict click-pick guard `[R-08]`).
 * @param {EventTarget | null} target
 * @returns {string | null}
 */
function extractVideoIdFromAnchorOnly(target) {
  if (!(target instanceof Element)) return null;
  const anchor = target.closest('a[href]');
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

/**
 * Extract video ID from a card container (for IntersectionObserver card tracking).
 * @param {EventTarget | Element | null} target
 * @returns {string | null}
 */
function extractVideoIdFromElement(target) {
  if (!(target instanceof Element)) return null;
  const anchor = target.matches('a[href]')
    ? target
    : target.closest('a[href]') || target.querySelector('a[href*="/watch"], a[href*="/shorts/"]');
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

function flushShownQueue() {
  if (flushShownTimer !== null) {
    clearTimeout(flushShownTimer);
    flushShownTimer = null;
  }
  if (pendingShownBatch.size === 0) return;
  const ids = [...pendingShownBatch];
  pendingShownBatch.clear();
  const payload = currentScope ? { video_ids: ids, scope: currentScope } : { video_ids: ids };
  void callBackground('yt.history.markShown', payload).catch(() => {});
}

function enqueueShownId(videoId) {
  if (!videoId || reportedShownIds.has(videoId)) return;
  reportedShownIds.add(videoId);
  pendingShownBatch.add(videoId);
  if (flushShownTimer !== null) clearTimeout(flushShownTimer);
  flushShownTimer = setTimeout(flushShownQueue, SHOWN_BATCH_DEBOUNCE_MS);
}

const intersectionObserver =
  typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const el = entry.target;
            const existingTimer = dwellTimers.get(el);
            if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
              if (!existingTimer) {
                const videoId = extractVideoIdFromElement(el);
                if (videoId && !reportedShownIds.has(videoId)) {
                  const genSnapshot = navGeneration;
                  const t = setTimeout(() => {
                    dwellTimers.delete(el);
                    if (genSnapshot !== navGeneration) return;
                    enqueueShownId(videoId);
                  }, SHOWN_DWELL_MS);
                  dwellTimers.set(el, t);
                }
              }
            } else if (existingTimer) {
              clearTimeout(existingTimer);
              dwellTimers.delete(el);
            }
          }
        },
        { threshold: 0.5 },
      )
    : null;

/** @type {WeakMap<Element, number>} */
const cardNavGenerations = new WeakMap();

function observeVisibleCards(root) {
  if (!intersectionObserver || !root) return;
  for (const el of root.querySelectorAll(VISIBLE_CARD_SELECTORS)) {
    if (el.closest('[hidden]')) continue;
    if (el.parentElement && el.parentElement.closest(VISIBLE_CARD_SELECTORS)) continue;
    const prevGen = cardNavGenerations.get(el);
    if (prevGen === navGeneration) continue;
    if (prevGen !== undefined) {
      intersectionObserver.unobserve(el);
    }
    cardNavGenerations.set(el, navGeneration);
    intersectionObserver.observe(el);
  }
}

const domObserver =
  typeof MutationObserver === 'function'
    ? new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const added of m.addedNodes) {
            if (!(added instanceof Element)) continue;
            if (added.matches('video.html5-main-video') || added.querySelector('video.html5-main-video')) {
              attachVideoWatchTracker();
            }
            if (!intersectionObserver) continue;
            if (added.matches(VISIBLE_CARD_SELECTORS) && !(added.parentElement && added.parentElement.closest(VISIBLE_CARD_SELECTORS))) {
              const prevGen = cardNavGenerations.get(added);
              if (prevGen !== navGeneration) {
                if (prevGen !== undefined) intersectionObserver.unobserve(added);
                cardNavGenerations.set(added, navGeneration);
                intersectionObserver.observe(added);
              }
            } else {
              observeVisibleCards(added);
            }
          }
        }
      })
    : null;

if (domObserver && document.documentElement) {
  domObserver.observe(document.documentElement, { childList: true, subtree: true });
}

// ==================== 2. Picked Detection (Left + Middle + Modifier Clicks) ====================

/** @param {MouseEvent} event */
function handlePickEvent(event) {
  const isNormalLeftClick = event.type === 'click' && event.button === 0;
  const isMiddleClick = event.type === 'auxclick' && event.button === 1;
  const isNewTabClick = event.type === 'click' && (event.ctrlKey || event.metaKey || event.shiftKey);
  if (!isNormalLeftClick && !isMiddleClick && !isNewTabClick) return;
  const videoId = extractVideoIdFromAnchorOnly(event.target);
  if (!videoId) return;
  void callBackground('yt.history.markPicked', { video_id: videoId }).catch(() => {});
}

document.addEventListener('auxclick', handlePickEvent, { capture: true });
document.addEventListener('click', handlePickEvent, { capture: true });

// ==================== 3. Watched Playback Progress ====================

function getCurrentWatchVideoId() {
  try {
    const url = new URL(window.location.href);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    if (url.pathname.startsWith('/shorts/')) return url.pathname.split('/')[2] || null;
  } catch {
    return null;
  }
  return null;
}

function attachVideoWatchTracker() {
  const videoEl = document.querySelector('video.html5-main-video');
  if (!videoEl || videoEl.dataset.yourytWatchedAttached === '1') return;
  videoEl.dataset.yourytWatchedAttached = '1';

  const reportProgress = (forceFull = false) => {
    const vid = getCurrentWatchVideoId();
    if (!vid) return;
    if (vid !== lastVideoWatchKey) {
      lastVideoWatchKey = vid;
      lastReportedWatchPct = -1;
    }
    const dur = videoEl.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    const pct = forceFull ? 100 : Math.min(100, Math.round((videoEl.currentTime / dur) * 100));
    if (pct >= 10 && (pct === 100 || pct - lastReportedWatchPct >= 15)) {
      lastReportedWatchPct = pct;
      void callBackground('yt.history.markWatched', {
        video_id: vid,
        watched_percent: pct,
      }).catch(() => {});
    }
  };

  videoEl.addEventListener('timeupdate', () => reportProgress(false), { passive: true });
  videoEl.addEventListener('ended', () => reportProgress(true), { passive: true });
}

// ==================== 4. Manual Scroll Guard & Floor Nudge ====================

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

window.addEventListener('yt-navigate-start', () => {
  // Flush confirmed viewport impressions before resetting page navigation state (`[R-08]`)
  flushShownQueue();
  navGeneration += 1;
  autoLoadCount = 0;
  userScrolled = false;
  currentScope = '';
  lastVideoWatchKey = '';
  lastReportedWatchPct = -1;
  reportedShownIds.clear();
  if (pendingNudgeTimer !== null) {
    clearTimeout(pendingNudgeTimer);
    pendingNudgeTimer = null;
  }
});

window.addEventListener('pagehide', () => flushShownQueue());

/**
 * Locate active feed container for viewport checks.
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

/**
 * Count currently rendered, visible top-level cards within `root`.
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

function scheduleViewportFloorCheck(opts, attempt = 0) {
  const cfg = opts.native_scroll || {};
  if (!cfg.enabled || !opts.scope) return;
  currentScope = opts.scope;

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
    observeVisibleCards(root);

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

    // Restore original `prevY` (`!== 0` safe `[F-23]`) if user hasn't manually scrolled in the meantime
    requestAnimationFrame(() => {
      setTimeout(() => {
        if (!userScrolled && window.scrollY !== prevY) {
          window.scrollTo(0, prevY);
        }
      }, 180);
    });
  }, delay);
}

async function triggerFloorCheckFromSummary() {
  try {
    attachVideoWatchTracker();
    const summary = await callBackground('yt.ui.getPageSummary', {});
    const profile = summary?.active_profile;
    if (!summary?.enabled || !summary?.scope || !profile?.scopes?.[summary.scope]) {
      observeVisibleCards(document.body);
      return;
    }
    currentScope = summary.scope;
    observeVisibleCards(getActiveFeedRoot(summary.scope));
    scheduleViewportFloorCheck({
      scope: summary.scope,
      native_scroll: profile.native_scroll,
    });
  } catch {
    observeVisibleCards(document.body);
  }
}

browser.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'youryt_batch_filtered') {
    currentScope = msg.scope || currentScope;
    observeVisibleCards(getActiveFeedRoot(currentScope));
    scheduleViewportFloorCheck(msg, 0);
  }
});

window.addEventListener('yt-navigate-finish', () => {
  lastReportedWatchPct = -1;
  void triggerFloorCheckFromSummary();
});

if (document.readyState === 'complete' || document.readyState === 'interactive') {
  void triggerFloorCheckFromSummary();
} else {
  document.addEventListener('DOMContentLoaded', () => void triggerFloorCheckFromSummary(), { once: true });
}
