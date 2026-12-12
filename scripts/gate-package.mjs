import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const manifestPath = join(rootDir, 'manifest.json');
const candidateDirs = [join(rootDir, 'dist'), join(rootDir, 'web-ext-artifacts')];
const zipFiles = candidateDirs.flatMap((dir) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.startsWith('youryt-') && f.endsWith('.zip'))
        .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    : [],
).sort((a, b) => b.mtime - a.mtime);
const zipPath = zipFiles.length > 0 ? zipFiles[0].path : '';

const errors = [];
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

if (manifest.manifest_version !== 2) {
  errors.push(`manifest_version must be 2, got ${manifest.manifest_version}`);
}
if (manifest.host_permissions) {
  errors.push('MV2 manifest must place host patterns in permissions, not host_permissions');
}
if (manifest.action) {
  errors.push('MV2 manifest must use browser_action, not action');
}
if (manifest.background?.persistent !== true || manifest.background?.type !== 'module') {
  errors.push('MV2 background must declare persistent: true and type: "module"');
}
if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes('alarms')) {
  errors.push('MV2 manifest must declare "alarms" permission for periodic pruning & feedback scheduling');
}
if (!manifest.icons || Object.keys(manifest.icons).length === 0) {
  errors.push('manifest.json must declare "icons"');
}
const minVer = Number.parseFloat(String(manifest.browser_specific_settings?.gecko?.strict_min_version || '0'));
if (!Number.isFinite(minVer) || minVer < 115) {
  errors.push(`MV2 gecko.strict_min_version must be >= 115.0, got ${manifest.browser_specific_settings?.gecko?.strict_min_version}`);
}

const enLocalePath = join(rootDir, '_locales', 'en', 'messages.json');
const zhLocalePath = join(rootDir, '_locales', 'zh_TW', 'messages.json');
if (existsSync(enLocalePath) && existsSync(zhLocalePath)) {
  const enLocale = JSON.parse(readFileSync(enLocalePath, 'utf8'));
  const zhLocale = JSON.parse(readFileSync(zhLocalePath, 'utf8'));
  const enKeys = Object.keys(enLocale).sort();
  const zhKeys = Object.keys(zhLocale).sort();
  if (JSON.stringify(enKeys) !== JSON.stringify(zhKeys)) {
    errors.push('_locales/en/messages.json and _locales/zh_TW/messages.json keys differ');
  } else {
    for (const k of enKeys) {
      const enPh = Object.keys(enLocale[k]?.placeholders || {}).sort();
      const zhPh = Object.keys(zhLocale[k]?.placeholders || {}).sort();
      if (JSON.stringify(enPh) !== JSON.stringify(zhPh)) {
        errors.push(`_locales placeholder mismatch on "${k}": en=[${enPh.join(',')}] zh_TW=[${zhPh.join(',')}]`);
      }
    }
  }
  const localeKeySet = new Set(enKeys);
  const extDir = join(rootDir, 'src', 'extension');
  const walkExt = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walkExt(full);
      } else if (entry.endsWith('.html')) {
        const html = readFileSync(full, 'utf8');
        for (const m of html.matchAll(/data-i18n(?:-placeholder)?="([a-z0-9_]+)"/g)) {
          if (!localeKeySet.has(m[1])) errors.push(`Missing locale key "${m[1]}" referenced in ${relative(rootDir, full)}`);
        }
      } else if (entry.endsWith('.mjs')) {
        const src = readFileSync(full, 'utf8');
        for (const m of src.matchAll(/\bt\(\s*'([a-z0-9_]+)'/g)) {
          if (!localeKeySet.has(m[1])) errors.push(`Missing locale key "${m[1]}" called via t() in ${relative(rootDir, full)}`);
        }
      }
    }
  };
  walkExt(extDir);
  const i18nSrc = readFileSync(join(extDir, 'i18n.mjs'), 'utf8');
  if (/\bconst\s+DICT\s*=/.test(i18nSrc)) {
    errors.push('src/extension/i18n.mjs must load _locales/*/messages.json instead of hardcoding DICT');
  }
} else {
  errors.push('Missing _locales/en/messages.json or _locales/zh_TW/messages.json');
}

// Verify transitive import closure of dynamic imports inside content script bootstrap against web_accessible_resources
function collectTransitiveImports(relPath, visited = new Set()) {
  const norm = relPath.replace(/\\/g, '/');
  if (visited.has(norm)) return visited;
  visited.add(norm);
  const full = join(rootDir, norm);
  if (!existsSync(full)) return visited;
  const code = readFileSync(full, 'utf8');
  for (const m of code.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    if (m[1].startsWith('.')) {
      const target = relative(rootDir, resolve(dirname(full), m[1])).replace(/\\/g, '/');
      collectTransitiveImports(target, visited);
    }
  }
  return visited;
}

const requiredFiles = [
  ...(manifest.background?.scripts || []),
  manifest.background?.page,
  manifest.browser_action?.default_popup,
  manifest.browser_action?.default_icon,
  ...Object.values(manifest.icons || {}),
  manifest.options_ui?.page,
  ...(manifest.default_locale ? [`_locales/${manifest.default_locale}/messages.json`] : []),
  ...(manifest.content_scripts || []).flatMap((cs) => cs.js || []),
].filter(Boolean);

for (const rel of requiredFiles) {
  if (!existsSync(join(rootDir, rel))) {
    errors.push(`Missing manifest-referenced file: ${rel}`);
  }
}

if (!zipPath || !existsSync(zipPath)) {
  errors.push('Missing package archive in web-ext-artifacts/ (run scripts/package-dev.mjs)');
} else {
  const listing = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const entrySet = new Set(listing);

  if (!entrySet.has('manifest.json')) {
    errors.push('Archive missing root manifest.json');
  }
  for (const rel of requiredFiles) {
    if (!entrySet.has(rel)) {
      errors.push(`Archive missing manifest-referenced file: ${rel}`);
    }
  }
  for (const pat of manifest.web_accessible_resources || []) {
    if (typeof pat !== 'string') {
      errors.push('MV2 web_accessible_resources entries must be flat path strings');
      continue;
    }
    const re = new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+')}$`);
    const matched = listing.some((entry) => re.test(entry));
    if (!matched) {
      errors.push(`web_accessible_resources pattern "${pat}" matched 0 files in archive`);
    }
  }

  // Ensure every module imported by isolated-boot.js / isolated-world.mjs is web-accessible in MV2
  const warSet = new Set(manifest.web_accessible_resources || []);
  for (const csFile of (manifest.content_scripts || []).flatMap((cs) => cs.js || [])) {
    const csFull = join(rootDir, csFile);
    if (!existsSync(csFull)) continue;
    const csSrc = readFileSync(csFull, 'utf8');
    for (const m of csSrc.matchAll(/getURL\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      for (const dep of collectTransitiveImports(m[1])) {
        if (!warSet.has(dep)) {
          errors.push(`web_accessible_resources missing transitive content-script module "${dep}"`);
        }
      }
    }
  }

  // Verify zip freshness against tracked source directories when --check-fresh is passed
  if (process.argv.includes('--check-fresh')) {
    const zipMtime = statSync(zipPath).mtimeMs;
    const checkDirs = ['manifest.json', 'icons', '_locales', 'schemas', 'src'];
    const walkNewest = (p) => {
      const full = join(rootDir, p);
      if (!existsSync(full)) return 0;
      const st = statSync(full);
      if (!st.isDirectory()) return st.mtimeMs;
      let maxM = 0;
      for (const e of readdirSync(full)) maxM = Math.max(maxM, walkNewest(join(p, e)));
      return maxM;
    };
    const newestSrc = Math.max(...checkDirs.map(walkNewest));
    if (newestSrc > zipMtime + 500) {
      errors.push(`Archive ${zipPath} is stale compared to source files (re-run scripts/package-dev.mjs)`);
    }
  }
}

if (errors.length > 0) {
  console.error('Package Gate FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`Package Gate PASSED: manifest.json, ${requiredFiles.length} entry files, and web_accessible_resources verified in ${zipFiles[0].path}.`);
