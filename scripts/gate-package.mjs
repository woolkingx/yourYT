import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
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

const requiredFiles = [
  ...(manifest.background?.scripts || []),
  manifest.background?.page,
  manifest.browser_action?.default_popup,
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
}

if (errors.length > 0) {
  console.error('Package Gate FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`Package Gate PASSED: manifest.json, ${requiredFiles.length} entry files, and web_accessible_resources verified in ${zipFiles[0].path}.`);
