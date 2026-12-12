/**
 * @fileoverview Shared RPC2 transport, timeout, host permission, and storage helpers
 * for Popup (`panel/`) and Options (`options/`). Strictly isolated from `src/yt/`.
 */

import { createRpcRequest } from '../../core/rpc2.mjs';

let rpcSeq = 1;

/**
 * Send a JSON-RPC 2.0 request to Background with timeout safety.
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
export async function rpc(method, params = {}, timeoutMs = 4500) {
  const req = createRpcRequest(`ui_${rpcSeq++}`, method, params);
  const res = await withTimeout(
    browser.runtime.sendMessage(req),
    timeoutMs,
    `RPC ${method}`,
  );
  if (res?.error) {
    throw new Error(res.error.message || `RPC ${method} failed`);
  }
  return res?.result;
}

/**
 * Bound any async browser call with a timeout guard.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms),
    ),
  ]);
}

/**
 * Check whether Firefox currently grants host permission on YouTube.
 * @returns {Promise<boolean>}
 */
export async function hasYoutubeHostPermission() {
  try {
    if (!browser.permissions?.contains) return true;
    return await browser.permissions.contains({ origins: ['https://www.youtube.com/*'] });
  } catch {
    return true;
  }
}

/**
 * Request YouTube host permission from Firefox (call inside user click handler).
 * @returns {Promise<boolean>}
 */
export async function requestYoutubeHostPermission() {
  if (!browser.permissions?.request) return true;
  return browser.permissions.request({ origins: ['https://www.youtube.com/*'] });
}

/**
 * Save a FilterProfile cleanly via `yt.profile.upsert` with error handling.
 * @param {Record<string, unknown>} profile
 * @returns {Promise<{ active_profile_id: string, profile: Record<string, unknown> }>}
 */
export function saveProfileRpc(profile) {
  return rpc('yt.profile.upsert', { profile });
}
