import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const srcDir = join(rootDir, 'src');

/**
 * Collect all .mjs files recursively.
 * @param {string} dir
 * @returns {string[]}
 */
function collectMjsFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectMjsFiles(full));
    } else if (entry.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Extract relative import specifiers from ESM source.
 * @param {string} source
 * @returns {string[]}
 */
function extractImports(source) {
  const specifiers = [];
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let match;
  while ((match = importRe.exec(source)) !== null) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

/**
 * Determine architectural layer from path relative to `src/`.
 * @param {string} relFromSrc
 * @returns {'core' | 'domain' | 'youtube' | 'extension' | 'other'}
 */
function getLayer(relFromSrc) {
  const first = relFromSrc.split('/')[0];
  if (first === 'core' || first === 'domain' || first === 'youtube' || first === 'extension') {
    return first;
  }
  return 'other';
}

const FORBIDDEN_LAYER_IMPORTS = {
  core: new Set(['domain', 'youtube', 'extension']),
  domain: new Set(['youtube', 'extension']),
  youtube: new Set(['extension']),
  extension: new Set(),
};

const files = collectMjsFiles(srcDir);
const errors = [];

for (const file of files) {
  const relFromSrc = relative(srcDir, file).replace(/\\/g, '/');
  const layer = getLayer(relFromSrc);
  const content = readFileSync(file, 'utf8');

  for (const spec of extractImports(content)) {
    if (spec.startsWith('node:')) {
      errors.push(`${relFromSrc}: browser extension source must not import "${spec}"`);
      continue;
    }
    if (spec.startsWith('.')) {
      const target = resolve(dirname(file), spec);
      if (!existsSync(target)) {
        errors.push(`${relFromSrc}: unresolved relative import "${spec}"`);
        continue;
      }
      const targetRel = relative(srcDir, target).replace(/\\/g, '/');
      const targetLayer = getLayer(targetRel);
      if (FORBIDDEN_LAYER_IMPORTS[layer]?.has(targetLayer)) {
        errors.push(`${relFromSrc} (${layer}) cannot import ${targetRel} (${targetLayer})`);
      }
    }
  }

  const codeOnly = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

  if (layer === 'core' || layer === 'domain') {
    if (/\b(window|document|browser|indexedDB)\b/.test(codeOnly)) {
      errors.push(`${relFromSrc} (${layer}) must stay pure and not reference browser globals (window/document/browser/indexedDB)`);
    }
  }

  if (layer === 'youtube') {
    if (/\b(browser|indexedDB)\b/.test(codeOnly)) {
      errors.push(`${relFromSrc} (youtube) must not directly reference browser or indexedDB`);
    }
  }

  if (layer === 'extension') {
    if (/\.innerHTML\s*=/.test(codeOnly) || /\beval\s*\(/.test(codeOnly) || /\bnew\s+Function\b/.test(codeOnly)) {
      errors.push(`${relFromSrc} (extension) violates security gate (innerHTML assignment / eval / new Function)`);
    }
  }
}

if (errors.length > 0) {
  console.error('Import Gate FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`Import Gate PASSED: ${files.length} .mjs files verified across core/domain/youtube/extension boundaries.`);
