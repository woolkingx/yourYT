import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const isRelease = process.argv.includes('--release');
const outDir = join(rootDir, isRelease ? 'dist' : 'web-ext-artifacts');
const manifest = JSON.parse(readFileSync(join(rootDir, 'manifest.json'), 'utf8'));

const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const gitShort = execFileSync('git', ['-C', rootDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();

const baseName = isRelease ? `youryt-${manifest.version}` : `youryt-${manifest.version}-dev-${stamp}-${gitShort}`;
const zipPath = join(outDir, `${baseName}.zip`);
const xpiPath = join(outDir, `${baseName}.xpi`);

mkdirSync(outDir, { recursive: true });
execFileSync('zip', ['-r', zipPath, 'manifest.json', 'icons', '_locales', 'schemas', 'src', '-x', '*/.gitkeep'], {
  cwd: rootDir,
  stdio: 'inherit',
});
copyFileSync(zipPath, xpiPath);

console.log(`Built ${isRelease ? 'release' : 'dev'} packages:\n  ZIP: ${zipPath}\n  XPI: ${xpiPath}`);
