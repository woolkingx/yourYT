import { applySchemaDefaults, validateSchema } from '../core/schema-validator.mjs';
import { createRpcErrorObject, RPC2_ERROR_CODES } from '../core/rpc2.mjs';

/**
 * Create a default `FilterProfile` strictly derived from `yt.filter_profile.schema.json`.
 * @param {Record<string, unknown>} profileSchema
 * @param {Map<string, Record<string, unknown>>} schemaMap
 * @returns {Record<string, any>}
 */
export function buildDefaultProfile(profileSchema, schemaMap) {
  return /** @type {Record<string, any>} */ (
    applySchemaDefaults(
      profileSchema,
      {
        id: 'default',
        name: 'Default',
        scopes: {},
        history_cache: {},
        native_scroll: {},
        rules: {},
        feedback: {},
      },
      schemaMap,
    )
  );
}

/**
 * Migrate legacy v0.1.0 `backfill` profile fields into `native_scroll`.
 * @param {Record<string, any>} raw
 * @returns {Record<string, any>}
 */
export function migrateLegacyProfile(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if (!Object.hasOwn(raw, 'backfill')) return raw;
  const copy = { ...raw };
  const bf = copy.backfill;
  delete copy.backfill;
  if (!copy.native_scroll && bf && typeof bf === 'object') {
    const minCards = typeof bf.min_cards === 'number' ? Math.max(1, Math.min(60, Math.round(bf.min_cards))) : 12;
    const maxPages = typeof bf.max_pages === 'number' ? Math.max(0, Math.min(20, Math.round(bf.max_pages))) : 5;
    copy.native_scroll = {
      enabled: bf.enabled !== false,
      min_visible_cards: minCards,
      max_auto_loads: maxPages,
    };
  }
  return copy;
}

/**
 * `yt.profile` domain node: manages multiple Draft-07 `FilterProfile` configurations
 * over an injected storage port (`{ load(): Promise<bundle|null>, save(bundle): Promise<void> }`).
 *
 * @param {{
 *   storagePort: { load: () => Promise<any>, save: (bundle: any) => Promise<void> },
 *   profileSchema: Record<string, unknown>,
 *   schemaMap: Map<string, Record<string, unknown>>
 * }} deps
 */
export function createYtProfile({ storagePort, profileSchema, schemaMap }) {
  /**
   * Ensure a valid `{ active_profile_id, profiles }` state exists.
   * @returns {Promise<{ active_profile_id: string, profiles: Array<Record<string, any>> }>}
   */
  async function loadBundle() {
    const raw = await storagePort.load();
    if (raw && Array.isArray(raw.profiles) && raw.profiles.length > 0) {
      const profiles = raw.profiles.map((p) =>
        /** @type {Record<string, any>} */ (applySchemaDefaults(profileSchema, migrateLegacyProfile(p), schemaMap)),
      );
      const activeId =
        typeof raw.active_profile_id === 'string' && profiles.some((p) => p.id === raw.active_profile_id)
          ? raw.active_profile_id
          : profiles[0].id;
      return { active_profile_id: activeId, profiles };
    }
    const def = buildDefaultProfile(profileSchema, schemaMap);
    const initial = { active_profile_id: def.id, profiles: [def] };
    await storagePort.save(initial);
    return initial;
  }

  async function list() {
    return loadBundle();
  }

  /**
   * @param {{ profile_id: string }} payload
   */
  async function switchActive(payload) {
    const bundle = await loadBundle();
    if (!bundle.profiles.some((p) => p.id === payload.profile_id)) {
      throw createRpcErrorObject(RPC2_ERROR_CODES.INVALID_PARAMS, `Unknown profile_id: ${payload.profile_id}`);
    }
    const next = { ...bundle, active_profile_id: payload.profile_id };
    await storagePort.save(next);
    return { active_profile_id: next.active_profile_id };
  }

  /**
   * @param {{ profile: Record<string, any> }} payload
   */
  async function upsert(payload) {
    const normalized = /** @type {Record<string, any>} */ (
      applySchemaDefaults(profileSchema, migrateLegacyProfile(payload.profile), schemaMap)
    );
    const check = validateSchema(profileSchema, normalized, schemaMap);
    if (!check.valid) {
      throw createRpcErrorObject(RPC2_ERROR_CODES.INVALID_PARAMS, 'Invalid FilterProfile', check.errors);
    }

    const bundle = await loadBundle();
    const idx = bundle.profiles.findIndex((p) => p.id === normalized.id);
    const profiles = [...bundle.profiles];
    if (idx >= 0) {
      profiles[idx] = normalized;
    } else {
      profiles.push(normalized);
    }
    await storagePort.save({ active_profile_id: bundle.active_profile_id, profiles });
    return { profile: normalized };
  }

  /**
   * @param {{ mode: 'export' | 'import', bundle?: { active_profile_id: string, profiles: Array<Record<string, any>> } }} payload
   */
  async function exportImport(payload) {
    if (payload.mode === 'export') {
      return loadBundle();
    }
    if (!payload.bundle || !Array.isArray(payload.bundle.profiles) || payload.bundle.profiles.length === 0) {
      throw createRpcErrorObject(RPC2_ERROR_CODES.INVALID_PARAMS, 'Import requires a non-empty profiles bundle');
    }
    const normalizedProfiles = [];
    for (const p of payload.bundle.profiles) {
      const normalized = /** @type {Record<string, any>} */ (
        applySchemaDefaults(profileSchema, migrateLegacyProfile(p), schemaMap)
      );
      const check = validateSchema(profileSchema, normalized, schemaMap);
      if (!check.valid) {
        throw createRpcErrorObject(RPC2_ERROR_CODES.INVALID_PARAMS, `Invalid profile "${p?.id}" in import bundle`, check.errors);
      }
      normalizedProfiles.push(normalized);
    }
    const activeId = normalizedProfiles.some((p) => p.id === payload.bundle?.active_profile_id)
      ? payload.bundle.active_profile_id
      : normalizedProfiles[0].id;
    const next = { active_profile_id: activeId, profiles: normalizedProfiles };
    await storagePort.save(next);
    return next;
  }

  return Object.freeze({
    list,
    switchActive,
    upsert,
    exportImport,
  });
}
