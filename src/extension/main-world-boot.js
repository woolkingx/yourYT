/**
 * Main World synchronous bootstrap (`document_start`).
 * Installs `window.ytInitialData` and `window.fetch` hooks immediately,
 * maintaining a synchronous `exclude_video_ids` mirror pushed from Isolated World.
 */
(() => {
  if (window.__yourYtMainInstalled) return;
  window.__yourYtMainInstalled = true;

  const CHANNEL = 'yourYT_bridge';
  let enabled = true;
  let excludeSet = new Set();
  let lastBrowseTemplate = null;
  let lastFeedbackTemplate = null;
  let isolatedReady = false;
  let pendingInitialData = null;
  let initialDataGen = 0;
  function emitMainLog(level, msg) {
    const line = `[main-world] [${level}] ${msg}`;
    if (level === 'ERROR') console.error('[yourYT]', line);
    else console.info('[yourYT]', line);
    window.postMessage(
      { channel: CHANNEL, direction: 'main_to_isolated_log', line },
      window.location.origin,
    );
  }
  emitMainLog('INFO', `Main World boot installed on ${window.location.pathname}`);
  let reqSeq = 1;
  const pending = new Map();

  function detectScope() {
    const path = window.location.pathname;
    if (path === '/' || path === '') return 'home';
    if (path.startsWith('/watch')) return 'watch_next';
    if (path.startsWith('/results')) return 'search';
    if (path.startsWith('/feed/subscriptions')) return 'subscriptions';
    return null;
  }

  function callIsolated(method, params) {
    const id = `mw_${reqSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'main_to_isolated',
          rpc: { jsonrpc: '2.0', id, method, params },
        },
        window.location.origin,
      );
    });
  }

  function stripSyncByIds(node, idSet) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        const item = node[i];
        const inner = item && item.richItemRenderer ? item.richItemRenderer.content : item;
        const renderer =
          inner &&
          (inner.lockupViewModel ||
            inner.videoRenderer ||
            inner.gridVideoRenderer ||
            inner.compactVideoRenderer ||
            inner.reelItemRenderer ||
            inner.shortsLockupViewModel);
        const vid =
          renderer &&
          (renderer.contentId ||
            renderer.videoId ||
            renderer?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId);
        if (typeof vid === 'string' && idSet.has(vid)) {
          node.splice(i, 1);
          continue;
        }
        stripSyncByIds(item, idSet);
      }
      return;
    }
    for (const val of Object.values(node)) {
      stripSyncByIds(val, idSet);
    }
  }

  // 1. Synchronous ytInitialData hook
  let storedInitialData = window.ytInitialData;
  try {
    Object.defineProperty(window, 'ytInitialData', {
      configurable: true,
      enumerable: true,
      get() {
        return storedInitialData;
      },
      set(val) {
        storedInitialData = val;
        if (enabled && val && typeof val === 'object') {
          if (excludeSet.size > 0) {
            stripSyncByIds(storedInitialData, excludeSet);
          }
          const scope = detectScope();
          emitMainLog('INFO', `ytInitialData assigned (scope=${scope || 'none'})`);
          if (scope) {
            initialDataGen += 1;
            const payload = { scope, raw_json: storedInitialData };
            if (!isolatedReady) {
              pendingInitialData = payload;
            } else {
              pendingInitialData = null;
              callIsolated('yt.internal.processInitialData', payload).catch((err) => {
                emitMainLog('ERROR', `processInitialData failed: ${err?.message || err}`);
              });
            }
          }
        }
      },
    });
  } catch {
    // Ignore if ytInitialData was already non-configurable.
  }

  // 2. Native fetch hook for /youtubei/v1/*
  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    const isYtFeedApi =
      url.includes('/youtubei/v1/browse') ||
      url.includes('/youtubei/v1/search') ||
      url.includes('/youtubei/v1/next');

    if (isYtFeedApi && init && typeof init.body === 'string') {
      lastBrowseTemplate = { url, headers: init.headers || {}, body: init.body };
    }
    if (url.includes('/youtubei/v1/feedback') && init && typeof init.body === 'string') {
      lastFeedbackTemplate = { url, headers: init.headers || {}, body: init.body };
    }

    const res = await origFetch(input, init);
    if (!enabled || !isYtFeedApi || !res.ok) return res;

    const scope = detectScope();
    if (!scope) return res;

    try {
      const cloned = res.clone();
      const json = await cloned.json();
      emitMainLog('INFO', `fetch intercepted ${url.split('?')[0]} (scope=${scope})`);
      const processed = await callIsolated('yt.internal.processFeedResponse', { scope, raw_json: json });
      if (processed && processed.raw_json) {
        return new Response(JSON.stringify(processed.raw_json), {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
      }
    } catch (err) {
      emitMainLog('ERROR', `fetch intercept error: ${err?.message || err}`);
    }
    return res;
  };

  // 3. Message listener for Isolated World responses, sync mirror updates, and continuation/feedback requests
  window.addEventListener('message', async (event) => {
    if (event.source !== window || !event.data || event.data.channel !== CHANNEL) return;
    const msg = event.data;

    if (msg.direction === 'isolated_to_main_reply' && msg.rpc) {
      const entry = pending.get(msg.rpc.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.rpc.id);
      if (msg.rpc.error) entry.reject(new Error(msg.rpc.error.message || 'RPC error'));
      else entry.resolve(msg.rpc.result);
      return;
    }

    if (msg.direction === 'isolated_to_main_ready' || msg.direction === 'isolated_to_main_sync') {
      isolatedReady = true;
      if (typeof msg.enabled === 'boolean') enabled = msg.enabled;
      if (Array.isArray(msg.exclude_video_ids)) {
        excludeSet = new Set(msg.exclude_video_ids);
      }
      if (enabled && pendingInitialData) {
        const toSend = pendingInitialData;
        pendingInitialData = null;
        callIsolated('yt.internal.processInitialData', toSend).catch((err) => {
          emitMainLog('ERROR', `replay processInitialData failed: ${err?.message || err}`);
        });
      }
      return;
    }

    if (msg.direction === 'isolated_to_main_exec' && msg.rpc) {
      const { id, method, params } = msg.rpc;
      try {
        let result = null;
        const ytcfgData = window.ytcfg && window.ytcfg.data_ ? window.ytcfg.data_ : null;
        const fallbackContext = ytcfgData?.INNERTUBE_CONTEXT || null;
        const fallbackKey = ytcfgData?.INNERTUBE_API_KEY || '';

        if (method === 'yt.internal.fetchContinuation') {
          if (lastBrowseTemplate) {
            const bodyObj = JSON.parse(lastBrowseTemplate.body);
            bodyObj.continuation = params.token;
            const r = await origFetch(lastBrowseTemplate.url, {
              method: 'POST',
              headers: lastBrowseTemplate.headers,
              body: JSON.stringify(bodyObj),
              credentials: 'include',
            });
            result = { raw_json: r.ok ? await r.json() : null };
          } else if (fallbackContext) {
            const url = `/youtubei/v1/browse${fallbackKey ? `?key=${encodeURIComponent(fallbackKey)}` : ''}`;
            const r = await origFetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ context: fallbackContext, continuation: params.token }),
              credentials: 'include',
            });
            result = { raw_json: r.ok ? await r.json() : null };
          } else {
            result = { raw_json: null };
          }
        } else if (method === 'yt.internal.sendFeedback') {
          const tpl = lastFeedbackTemplate || lastBrowseTemplate;
          if (tpl) {
            const baseBody = JSON.parse(tpl.body);
            const r = await origFetch('/youtubei/v1/feedback', {
              method: 'POST',
              headers: tpl.headers,
              body: JSON.stringify({
                context: baseBody.context,
                feedbackTokens: [params.feedback_token],
              }),
              credentials: 'include',
            });
            result = { ok: r.ok, status: r.status };
          } else if (fallbackContext) {
            const url = `/youtubei/v1/feedback${fallbackKey ? `?key=${encodeURIComponent(fallbackKey)}` : ''}`;
            const r = await origFetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                context: fallbackContext,
                feedbackTokens: [params.feedback_token],
              }),
              credentials: 'include',
            });
            result = { ok: r.ok, status: r.status };
          } else {
            result = { ok: false, status: 0 };
          }
        }
        window.postMessage(
          {
            channel: CHANNEL,
            direction: 'main_to_isolated_reply',
            rpc: { jsonrpc: '2.0', id, result },
          },
          window.location.origin,
        );
      } catch (err) {
        window.postMessage(
          {
            channel: CHANNEL,
            direction: 'main_to_isolated_reply',
            rpc: { jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } },
          },
          window.location.origin,
        );
      }
    }
  });
})();
