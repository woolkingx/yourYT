import { validateSchema } from './schema-validator.mjs';

export const RPC2_ERROR_CODES = Object.freeze({
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

/**
 * Create a typed Error with a stable `code` and optional `data`.
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 * @returns {Error & { code: number, data?: unknown }}
 */
export function createRpcErrorObject(code, message, data) {
  const err = /** @type {Error & { code: number, data?: unknown }} */ (new Error(message));
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}

/**
 * Build a canonical JSON-RPC 2.0 Request envelope.
 * @param {string | number} id
 * @param {string} method
 * @param {Record<string, unknown>} params
 * @returns {{ jsonrpc: '2.0', id: string | number, method: string, params: Record<string, unknown> }}
 */
export function createRpcRequest(id, method, params) {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params,
  };
}

/**
 * Build a canonical JSON-RPC 2.0 Success Response envelope.
 * @param {string | number | null} id
 * @param {unknown} result
 * @returns {{ jsonrpc: '2.0', id: string | number | null, result: unknown }}
 */
export function createRpcSuccess(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

/**
 * Build a canonical JSON-RPC 2.0 Error Response envelope.
 * @param {string | number | null} id
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 * @returns {{ jsonrpc: '2.0', id: string | number | null, error: { code: number, message: string, data?: unknown } }}
 */
export function createRpcFailure(id, code, message, data) {
  const error = data !== undefined ? { code, message, data } : { code, message };
  return {
    jsonrpc: '2.0',
    id,
    error,
  };
}

/**
 * Resolve `definitions['<methodName>.params'|'<methodName>.result']` from a method schema file.
 * Supports arbitrary `dot.path` depths (`>= 3` segments: `<root>.<node>.<sub...>.<method>`).
 * @param {string} fullMethod
 * @param {Map<string, Record<string, unknown>>} schemaMap
 * @param {'params' | 'result'} part
 * @returns {{ schema: Record<string, unknown>, root: Record<string, unknown> } | null}
 */
function findMethodSchema(fullMethod, schemaMap, part) {
  if (typeof fullMethod !== 'string') return null;
  const segments = fullMethod.split('.');
  if (segments.length < 3 || segments.some((s) => s.length === 0)) return null;
  const nodeId = `${segments[0]}.${segments[1]}.schema.json`;
  const methodName = segments.slice(2).join('.');
  const root = schemaMap.get(nodeId);
  if (!root || typeof root.definitions !== 'object' || !root.definitions) return null;
  const defKey = `${methodName}.${part}`;
  const defs = /** @type {Record<string, Record<string, unknown>>} */ (root.definitions);
  if (!(defKey in defs)) return null;
  return { schema: defs[defKey], root };
}

/**
 * Create a unified dispatcher supporting both direct `call(method, payload)`
 * and JSON-RPC 2.0 `handleRpc(request)` under the exact same Draft-07 contracts.
 *
 * @param {{ schemaMap?: Map<string, Record<string, unknown>> }} [options]
 */
export function createRpcDispatcher(options = {}) {
  const schemaMap = options.schemaMap || new Map();
  /** @type {Map<string, (payload: any) => Promise<any> | any>} */
  const handlers = new Map();

  /**
   * Register a `yt.<node>.<method>` handler.
   * @param {string} method
   * @param {(payload: any) => Promise<any> | any} handler
   */
  function register(method, handler) {
    handlers.set(method, handler);
  }

  /**
   * Invoke a registered method directly with `payload` (`fn.call` equivalence).
   * @param {string} method
   * @param {Record<string, unknown>} payload
   * @returns {Promise<unknown>}
   */
  async function call(method, payload) {
    const handler = handlers.get(method);
    if (!handler) {
      throw createRpcErrorObject(RPC2_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }

    if (schemaMap.size > 0) {
      const paramEntry = findMethodSchema(method, schemaMap, 'params');
      if (!paramEntry) {
        throw createRpcErrorObject(RPC2_ERROR_CODES.INTERNAL_ERROR, `Missing params schema for ${method}`);
      }
      const check = validateSchema(paramEntry.schema, payload, schemaMap, paramEntry.root);
      if (!check.valid) {
        throw createRpcErrorObject(RPC2_ERROR_CODES.INVALID_PARAMS, `Invalid params for ${method}`, check.errors);
      }
    }

    const result = await handler(payload);

    if (schemaMap.size > 0) {
      const resultEntry = findMethodSchema(method, schemaMap, 'result');
      if (!resultEntry) {
        throw createRpcErrorObject(RPC2_ERROR_CODES.INTERNAL_ERROR, `Missing result schema for ${method}`);
      }
      const check = validateSchema(resultEntry.schema, result, schemaMap, resultEntry.root);
      if (!check.valid) {
        throw createRpcErrorObject(RPC2_ERROR_CODES.INTERNAL_ERROR, `Invalid result from ${method}`, check.errors);
      }
    }

    return result;
  }

  /**
   * Handle a JSON-RPC 2.0 request envelope (`rpc2 json` equivalence).
   * @param {unknown} request
   * @returns {Promise<Record<string, unknown>>}
   */
  async function handleRpc(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return createRpcFailure(null, RPC2_ERROR_CODES.INVALID_REQUEST, 'Invalid RPC2 request');
    }
    const req = /** @type {Record<string, unknown>} */ (request);
    const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || id === null || !req.params || typeof req.params !== 'object' || Array.isArray(req.params)) {
      return createRpcFailure(id, RPC2_ERROR_CODES.INVALID_REQUEST, 'Malformed RPC2 envelope');
    }

    try {
      const result = await call(req.method, /** @type {Record<string, unknown>} */ (req.params));
      return createRpcSuccess(id, result);
    } catch (err) {
      const e = /** @type {Error & { code?: number, data?: unknown }} */ (err);
      const code = typeof e.code === 'number' ? e.code : RPC2_ERROR_CODES.INTERNAL_ERROR;
      return createRpcFailure(id, code, e.message || 'Internal error', e.data);
    }
  }

  return Object.freeze({
    register,
    call,
    handleRpc,
  });
}
