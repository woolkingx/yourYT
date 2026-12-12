import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const schemasDir = join(rootDir, 'schemas');
const strictContracts = process.argv.includes('--strict-contracts');

const EXPECTED_NODES = ['yt.adapter', 'yt.history', 'yt.profile', 'yt.filter', 'yt.feedback', 'yt.ui'];

/**
 * Recursively collect all .json files under a directory.
 * @param {string} dir
 * @returns {string[]}
 */
function collectJsonFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      results.push(...collectJsonFiles(fullPath));
    } else if (entry.endsWith('.json')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

/**
 * Resolve a JSON pointer (#/a/b) inside an object.
 * @param {unknown} doc
 * @param {string} pointer
 * @returns {boolean}
 */
function hasJsonPointer(doc, pointer) {
  if (!pointer || pointer === '#') return true;
  if (!pointer.startsWith('#/')) return false;
  const parts = pointer.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = doc;
  for (const part of parts) {
    if (cur && typeof cur === 'object' && part in cur) {
      cur = cur[part];
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Collect all $ref strings in a schema object.
 * @param {unknown} node
 * @param {string[]} refs
 */
function collectRefs(node, refs = []) {
  if (!node || typeof node !== 'object') return refs;
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, refs);
    return refs;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === '$ref' && typeof v === 'string') {
      refs.push(v);
    } else {
      collectRefs(v, refs);
    }
  }
  return refs;
}

const files = collectJsonFiles(schemasDir);
const docsByPath = new Map();
const ids = new Set();
const errors = [];

for (const file of files) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    errors.push(`Invalid JSON in ${file}: ${err.message}`);
    continue;
  }
  docsByPath.set(file, parsed);

  if (parsed.$schema !== 'http://json-schema.org/draft-07/schema#') {
    errors.push(`Missing or non-Draft-07 $schema in ${file}`);
  }
  if (typeof parsed.$id !== 'string' || parsed.$id.length === 0) {
    errors.push(`Missing $id in ${file}`);
  } else if (ids.has(parsed.$id)) {
    errors.push(`Duplicate $id "${parsed.$id}" in ${file}`);
  } else {
    ids.add(parsed.$id);
  }
}

for (const [file, doc] of docsByPath.entries()) {
  for (const ref of collectRefs(doc)) {
    const [relPath, hash] = ref.split('#');
    const targetFile = relPath ? resolve(dirname(file), relPath) : file;
    const targetDoc = docsByPath.get(targetFile);
    if (!targetDoc) {
      errors.push(`Unresolved $ref target "${ref}" in ${file}`);
      continue;
    }
    if (hash !== undefined && !hasJsonPointer(targetDoc, `#${hash}`)) {
      errors.push(`Unresolved $ref pointer "${ref}" in ${file}`);
    }
  }
}

const declaredMethods = new Set();

for (const node of EXPECTED_NODES) {
  const methodFile = join(schemasDir, 'methods', `${node}.schema.json`);
  const doc = docsByPath.get(methodFile);
  if (!doc) {
    errors.push(`Missing method schema file for ${node}: ${methodFile}`);
    continue;
  }
  const defs = doc.definitions || {};
  const paramKeys = Object.keys(defs).filter((k) => k.endsWith('.params'));
  if (paramKeys.length === 0) {
    errors.push(`No "<method>.params" definitions declared in ${methodFile}`);
  }
  for (const pk of paramKeys) {
    const methodName = pk.slice(0, -'.params'.length);
    if (!defs[`${methodName}.result`]) {
      errors.push(`Missing matching "${methodName}.result" definition in ${methodFile}`);
    } else {
      declaredMethods.add(`${node}.${methodName}`);
    }
  }
}

if (strictContracts) {
  for (const [file, doc] of docsByPath.entries()) {
    const rel = relative(schemasDir, file).replace(/\\/g, '/');
    const expectedId = rel.includes('/') ? rel.split('/').pop() : rel;
    if (doc.$id && doc.$id !== expectedId) {
      errors.push(`Strict schema $id mismatch in ${rel}: expected "${expectedId}", got "${doc.$id}"`);
    }
  }

  const bgPath = join(rootDir, 'src', 'extension', 'background.mjs');
  if (!existsSync(bgPath)) {
    errors.push('Strict contract gate missing src/extension/background.mjs');
  } else {
    const bgSrc = readFileSync(bgPath, 'utf8');
    const registered = new Set(
      [...bgSrc.matchAll(/dispatcher\.register\s*\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]),
    );
    for (const m of declaredMethods) {
      if (!registered.has(m)) {
        errors.push(`Declared schema method "${m}" is not registered in background.mjs`);
      }
    }
    for (const m of registered) {
      if (!declaredMethods.has(m)) {
        errors.push(`Registered handler "${m}" in background.mjs has no schema contract`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error('Schema Gate FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `Schema Gate PASSED${strictContracts ? ' [strict-contracts]' : ''}: ${files.length} Draft-07 schema files verified, all $ref and ${declaredMethods.size} RPC2 method contracts across ${EXPECTED_NODES.length} nodes resolved.`,
);
