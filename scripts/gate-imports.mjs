import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const srcDir = join(rootDir, 'src');
const strictTopology = process.argv.includes('--strict-topology');
const CANONICAL_YT_NODES = new Set(['adapter', 'history', 'profile', 'filter', 'feedback', 'ui']);

/**
 * Recursively collect files matching predicate under `dir`.
 * @param {string} dir
 * @param {(name: string) => boolean} pred
 * @returns {string[]}
 */
function collectFiles(dir, pred) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full, pred));
    } else if (pred(entry)) {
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
  const dynRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = dynRe.exec(source)) !== null) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

/**
 * Determine architectural layer / domain node from path relative to `src/`.
 * @param {string} relFromSrc
 * @returns {'core' | 'domain' | 'youtube' | 'yt' | 'extension' | 'other'}
 */
function getLayer(relFromSrc) {
  const first = relFromSrc.split('/')[0];
  if (first === 'core' || first === 'domain' || first === 'youtube' || first === 'yt' || first === 'extension') {
    return first;
  }
  return 'other';
}

const FORBIDDEN_LAYER_IMPORTS = {
  core: new Set(['domain', 'youtube', 'yt', 'extension']),
  domain: new Set(['youtube', 'yt', 'extension']),
  youtube: new Set(['extension']),
  yt: new Set(['extension', 'domain', 'youtube']),
  extension: new Set(),
};

const jsFiles = collectFiles(srcDir, (n) => n.endsWith('.mjs') || n.endsWith('.js'));
const errors = [];

if (strictTopology) {
  for (const forbiddenDir of ['domain', 'youtube']) {
    if (existsSync(join(srcDir, forbiddenDir))) {
      errors.push(`Strict topology forbids legacy bucket directory src/${forbiddenDir}/`);
    }
  }
  for (const rel of jsFiles.map((f) => relative(srcDir, f).replace(/\\/g, '/'))) {
    const parts = rel.split('/');
    if (parts[0] === 'yt') {
      if (parts.length < 3 || !CANONICAL_YT_NODES.has(parts[1])) {
        errors.push(`${rel}: src/yt/ entries must belong strictly to one of the 6 canonical nodes (${[...CANONICAL_YT_NODES].join(', ')})`);
      }
    } else if (parts[0] !== 'core' && parts[0] !== 'extension') {
      errors.push(`${rel}: unexpected top-level src/${parts[0]}/ directory outside core/yt/extension`);
    }
  }
}

for (const file of jsFiles) {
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
      if (
        strictTopology &&
        layer === 'yt' &&
        targetLayer === 'yt' &&
        relFromSrc.split('/')[1] !== targetRel.split('/')[1]
      ) {
        errors.push(`${relFromSrc}: cross-node direct import to ${targetRel} violates Message Equivalence (route via rpc2/ports)`);
      }
      if (
        strictTopology &&
        layer === 'extension' &&
        (targetLayer === 'yt' || targetLayer === 'domain') &&
        !relFromSrc.startsWith('extension/background')
      ) {
        errors.push(`${relFromSrc}: UI/content/adapter module must not import ${targetRel} directly (use rpc2 contract)`);
      }
    }
  }

  const codeOnly = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

  if (layer === 'core' || layer === 'domain' || layer === 'yt') {
    if (/\b(window|document|browser|indexedDB|localStorage|sessionStorage|XMLHttpRequest)\b/.test(codeOnly) || /\bfetch\s*\(/.test(codeOnly)) {
      errors.push(`${relFromSrc} (${layer}) must stay pure and not reference browser/IO globals`);
    }
    if (strictTopology && /\bperformance\b/.test(codeOnly)) {
      errors.push(`${relFromSrc} (${layer}) should inject clock/timing ports rather than reading global performance`);
    }
  }

  if (layer === 'youtube') {
    if (/\b(browser|indexedDB)\b/.test(codeOnly)) {
      errors.push(`${relFromSrc} (youtube) must not directly reference browser or indexedDB`);
    }
  }

  if (layer === 'extension') {
    if (/\.innerHTML\s*=/.test(codeOnly) || /\.outerHTML\s*=/.test(codeOnly) || /\.insertAdjacentHTML\s*\(/.test(codeOnly) || /\beval\s*\(/.test(codeOnly) || /\bnew\s+Function\b/.test(codeOnly)) {
      errors.push(`${relFromSrc} (extension) violates security gate (DOM HTML injection / eval / new Function)`);
    }
  }
}

for (const htmlFile of collectFiles(srcDir, (n) => n.endsWith('.html'))) {
  const relFromSrc = relative(srcDir, htmlFile).replace(/\\/g, '/');
  const html = readFileSync(htmlFile, 'utf8');
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) || /\son[a-z]+\s*=/i.test(html)) {
    errors.push(`${relFromSrc}: HTML must not contain inline <script> or inline on*= event handlers (MV2 CSP)`);
  }
}

if (strictTopology) {
  for (const cssFile of collectFiles(srcDir, (n) => n.endsWith('.css'))) {
    const relFromSrc = relative(srcDir, cssFile).replace(/\\/g, '/');
    if (relFromSrc.endsWith('/themes.css') || relFromSrc === 'themes.css') continue;
    const css = readFileSync(cssFile, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    if (/#[0-9a-fA-F]{3,8}\b/.test(css)) {
      errors.push(`${relFromSrc}: hardcoded hex color outside themes.css violates theme-token separation`);
    }
  }
}

if (errors.length > 0) {
  console.error('Import Gate FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`Import Gate PASSED${strictTopology ? ' [strict-topology]' : ''}: ${jsFiles.length} JS/MJS files (+ HTML/CSS) verified.`);
