/**
 * Zero-dependency JSON Schema Draft-07 validator and default applier.
 * Environment-agnostic: runs identically in Firefox 115+ MV2 and Node.js.
 */

/**
 * Resolve a JSON pointer (`#/a/b`) within a schema document.
 * @param {Record<string, unknown>} doc
 * @param {string} pointer
 * @returns {Record<string, unknown> | null}
 */
function resolvePointer(doc, pointer) {
  if (!pointer || pointer === '#') return doc;
  if (!pointer.startsWith('#/')) return null;
  const parts = pointer
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = /** @type {unknown} */ (doc);
  for (const part of parts) {
    if (cur && typeof cur === 'object' && Object.hasOwn(cur, part)) {
      cur = /** @type {Record<string, unknown>} */ (cur)[part];
    } else {
      return null;
    }
  }
  return cur && typeof cur === 'object' ? /** @type {Record<string, unknown>} */ (cur) : null;
}

/**
 * Resolve a `$ref` string against `schemaMap` (keyed by `$id` or basename).
 * @param {string} ref
 * @param {Record<string, unknown>} currentRoot
 * @param {Map<string, Record<string, unknown>>} schemaMap
 * @returns {{ schema: Record<string, unknown>, root: Record<string, unknown> } | null}
 */
function resolveRef(ref, currentRoot, schemaMap) {
  const [filePart, hashPart] = ref.split('#');
  let targetRoot = currentRoot;
  if (filePart) {
    const baseName = filePart.split('/').pop() || filePart;
    targetRoot = schemaMap.get(filePart) || schemaMap.get(baseName) || null;
    if (!targetRoot) return null;
  }
  const pointer = hashPart !== undefined ? `#${hashPart}` : '#';
  const resolved = resolvePointer(targetRoot, pointer);
  if (!resolved) return null;
  return { schema: resolved, root: targetRoot };
}

/**
 * Check if a JS value matches a single Draft-07 type string.
 * @param {unknown} value
 * @param {string} typeName
 * @returns {boolean}
 */
function matchesSingleType(value, typeName) {
  switch (typeName) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    default:
      return false;
  }
}

/**
 * Validate a value against a Draft-07 schema.
 * @param {Record<string, unknown>} schema
 * @param {unknown} value
 * @param {Map<string, Record<string, unknown>>} [schemaMap]
 * @param {Record<string, unknown>} [rootSchema]
 * @param {string} [path]
 * @param {Array<{ path: string, message: string }>} [errors]
 * @returns {{ valid: boolean, errors: Array<{ path: string, message: string }> }}
 */
export function validateSchema(
  schema,
  value,
  schemaMap = new Map(),
  rootSchema = schema,
  path = '$',
  errors = [],
) {
  if (!schema || typeof schema !== 'object') {
    return { valid: true, errors };
  }

  if (typeof schema.$ref === 'string') {
    const target = resolveRef(schema.$ref, rootSchema, schemaMap);
    if (!target) {
      errors.push({ path, message: `Unresolved $ref: ${schema.$ref}` });
      return { valid: false, errors };
    }
    return validateSchema(target.schema, value, schemaMap, target.root, path, errors);
  }

  if ('const' in schema && value !== schema.const) {
    errors.push({ path, message: `Expected constant ${JSON.stringify(schema.const)}` });
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push({ path, message: `Value must be one of ${JSON.stringify(schema.enum)}` });
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesSingleType(value, t))) {
      errors.push({ path, message: `Expected type ${allowed.join(' | ')}` });
      return { valid: false, errors };
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push({ path, message: `String length must be >= ${schema.minLength}` });
    }
    if (typeof schema.pattern === 'string') {
      try {
        const re = new RegExp(schema.pattern);
        if (!re.test(value)) {
          errors.push({ path, message: `String does not match pattern ${schema.pattern}` });
        }
      } catch (err) {
        errors.push({ path, message: `Invalid schema regex pattern "${schema.pattern}": ${err?.message || err}` });
      }
    }
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      errors.push({ path, message: 'Number must be finite' });
    } else {
      if (typeof schema.minimum === 'number' && value < schema.minimum) {
        errors.push({ path, message: `Number must be >= ${schema.minimum}` });
      }
      if (typeof schema.maximum === 'number' && value > schema.maximum) {
        errors.push({ path, message: `Number must be <= ${schema.maximum}` });
      }
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    const itemSchema = /** @type {Record<string, unknown>} */ (schema.items);
    for (let i = 0; i < value.length; i += 1) {
      validateSchema(itemSchema, value[i], schemaMap, rootSchema, `${path}[${i}]`, errors);
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = /** @type {Record<string, unknown>} */ (value);
    const props = /** @type {Record<string, Record<string, unknown>>} */ (schema.properties || {});

    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in obj) || obj[reqKey] === undefined) {
          errors.push({ path: `${path}.${reqKey}`, message: `Missing required property "${reqKey}"` });
        }
      }
    }

    for (const [key, propVal] of Object.entries(obj)) {
      if (propVal === undefined) continue;
      if (key in props) {
        validateSchema(props[key], propVal, schemaMap, rootSchema, `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push({ path: `${path}.${key}`, message: `Additional property "${key}" is not allowed` });
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateSchema(
          /** @type {Record<string, unknown>} */ (schema.additionalProperties),
          propVal,
          schemaMap,
          rootSchema,
          `${path}.${key}`,
          errors,
        );
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Recursively apply Draft-07 `default` values onto a cloned value.
 * @param {Record<string, unknown>} schema
 * @param {unknown} value
 * @param {Map<string, Record<string, unknown>>} [schemaMap]
 * @param {Record<string, unknown>} [rootSchema]
 * @returns {unknown}
 */
export function applySchemaDefaults(schema, value, schemaMap = new Map(), rootSchema = schema) {
  if (!schema || typeof schema !== 'object') return value;

  if (typeof schema.$ref === 'string') {
    const target = resolveRef(schema.$ref, rootSchema, schemaMap);
    if (!target) return value;
    return applySchemaDefaults(target.schema, value, schemaMap, target.root);
  }

  let current = value;
  if (current === undefined && 'default' in schema) {
    current = structuredClone(schema.default);
  }

  if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
    const props = /** @type {Record<string, Record<string, unknown>>} */ (schema.properties || {});
    const result = /** @type {Record<string, unknown>} */ ({ ...current });
    for (const [key, propSchema] of Object.entries(props)) {
      if (result[key] === undefined) {
        const defaulted = applySchemaDefaults(propSchema, undefined, schemaMap, rootSchema);
        if (defaulted !== undefined) {
          result[key] = defaulted;
        }
      } else {
        result[key] = applySchemaDefaults(propSchema, result[key], schemaMap, rootSchema);
      }
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      const addSchema = /** @type {Record<string, unknown>} */ (schema.additionalProperties);
      for (const key of Object.keys(result)) {
        if (!(key in props) && result[key] !== undefined) {
          result[key] = applySchemaDefaults(addSchema, result[key], schemaMap, rootSchema);
        }
      }
    }
    return result;
  }

  if (Array.isArray(current) && schema.items && typeof schema.items === 'object') {
    const itemSchema = /** @type {Record<string, unknown>} */ (schema.items);
    return current.map((item) => applySchemaDefaults(itemSchema, item, schemaMap, rootSchema));
  }

  return current;
}

/**
 * Build a schema registry Map keyed by `$id` and basename.
 * @param {Record<string, unknown>[]} schemas
 * @returns {Map<string, Record<string, unknown>>}
 */
export function createSchemaRegistry(schemas) {
  const map = new Map();
  for (const s of schemas) {
    if (s && typeof s.$id === 'string') {
      map.set(s.$id, s);
      const base = s.$id.split('/').pop();
      if (base && base !== s.$id) map.set(base, s);
    }
  }
  return map;
}
