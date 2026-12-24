// Syntax-check every JS/MJS file that ships in the Pages deployment package.
// Used by `npm run build` on Cloudflare Pages (Linux) and locally (Windows/macOS).
// Uses node --check so it only parses (no execution, no imports resolved).
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const dirs = [
  { dir: 'assets', exts: ['.js'] },
  { dir: 'scripts', exts: ['.js', '.mjs'] },
];

const files = [];
for (const { dir, exts } of dirs) {
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) {
    if (exts.some((ext) => name.endsWith(ext))) files.push(join(dir, name));
  }
}

if (files.length === 0) {
  console.log('[check-assets] no files found');
  process.exit(0);
}

let failed = 0;
for (const file of files) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status !== 0) {
    failed++;
    console.error(`[check-assets] FAILED ${file}`);
    if (r.stderr) console.error(r.stderr.trim());
  }
}
console.log(`[check-assets] checked ${files.length} files, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
