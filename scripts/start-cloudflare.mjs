// Local development launcher for the Cloudflare Pages build of XA Note.
//
// Does three things, in order:
//   1. (optional) prepares/upgrades the local D1 database (`.wrangler/state`) so that a brand
//      new checkout works on the very first run and existing data is never overwritten;
//   2. starts `wrangler pages dev` with the same flags the project documents:
//      `--d1 DB=xa-note-db --persist-to .wrangler/state --compatibility-date 2025-12-10`;
//   3. forwards extra CLI arguments (e.g. `--ip 0.0.0.0`) to `pages dev`.
//
// Pure Node (no shell), so it works the same on Windows, Linux and inside a Docker Node image
// after `npm ci`. Run it with: `node scripts/start-cloudflare.mjs [--port 8790] [-- ...]`.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

export const DATABASE_BINDING = 'DB';
export const DATABASE_NAME = 'xa-note-db';
export const COMPATIBILITY_DATE = '2025-12-10';
export const DEFAULT_PORT = 8790;
export const DEFAULT_PERSIST_DIR = path.join('.wrangler', 'state');

// SQL files are applied in this order. Both use `CREATE ... IF NOT EXISTS` only, so re-running
// them is a safe no-op and never deletes or overwrites existing rows.
export const BOOTSTRAP_SQL = 'd1-init.sql';
export const MIGRATIONS_DIR = 'migrations';

const WRANGLER_BIN = path.join(repoRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

/** Parse the launcher's own flags; everything else is forwarded to `wrangler pages dev`. */
export function parseArgs(argv) {
  const options = { port: undefined, persistTo: DEFAULT_PERSIST_DIR, help: false, passthrough: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { options.passthrough.push(...argv.slice(i + 1)); break; }
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--port') { options.port = argv[++i]; continue; }
    if (arg.startsWith('--port=')) { options.port = arg.slice('--port='.length); continue; }
    if (arg === '--persist-to') { options.persistTo = argv[++i]; continue; }
    if (arg.startsWith('--persist-to=')) { options.persistTo = arg.slice('--persist-to='.length); continue; }
    // --ip/--host and any other wrangler flag are passed through verbatim.
    if (arg === '--ip' || arg === '--host') {
      options.passthrough.push(arg);
      if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) options.passthrough.push(argv[++i]);
      continue;
    }
    options.passthrough.push(arg);
  }
  return options;
}

export function resolvePort(optionPort, envPort) {
  const raw = optionPort !== undefined ? optionPort : envPort;
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${raw}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

/**
 * A persisted local development JWT secret. Deployments must set JWT_SECRET themselves; when the
 * launcher runs without one (local dev / bare docker run) it creates a random secret once per
 * persistence directory, so sessions survive restarts instead of falling back to a known value.
 */
export function resolveJwtSecret(persistTo, envSecret) {
  if (typeof envSecret === 'string' && envSecret.length > 0) return envSecret;
  const directory = path.resolve(repoRoot, persistTo);
  const file = path.join(directory, 'dev-jwt-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch { /* create below */ }
  const secret = randomBytes(32).toString('hex');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, secret, { mode: 0o600 });
  console.log('[start-cloudflare] Generated a local JWT secret at', path.relative(repoRoot, file));
  return secret;
}

/** Build the `wrangler pages dev` arguments for the current options. */
export function buildPagesDevArgs({ port, persistTo, passthrough = [], jwtSecret }) {
  const persistAbs = path.resolve(repoRoot, persistTo);
  const host = passthrough.some(flag => flag === '--ip' || flag.startsWith('--ip=')) ? [] : ['--ip', '127.0.0.1'];
  return [
    'pages', 'dev', '.',
    '--d1', `${DATABASE_BINDING}=${DATABASE_NAME}`,
    '--persist-to', persistAbs,
    '--compatibility-date', COMPATIBILITY_DATE,
    '--port', String(port),
    ...(jwtSecret ? ['--binding', `JWT_SECRET=${jwtSecret}`] : []),
    ...host,
    ...passthrough,
  ];
}

/** Build the `wrangler d1 execute` arguments used to inspect/upgrade the local DB. */
export function buildD1Args({ persistTo, command, file }) {
  const persistAbs = path.resolve(repoRoot, persistTo);
  const args = ['d1', 'execute', DATABASE_BINDING, '--local', '--persist-to', persistAbs];
  if (file) args.push('--file', file);
  else args.push('--command', command);
  args.push('--json');
  return args;
}

/** Run wrangler synchronously-ish (awaitable) and capture JSON output. */
function runWrangler(args, { capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WRANGLER_BIN, ...args], {
      cwd: repoRoot,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      env: { ...process.env, WRANGLER_HIDE_BANNER: process.env.WRANGLER_HIDE_BANNER ?? 'true' },
    });
    let stdout = '';
    let stderr = '';
    if (capture) {
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
    }
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ code, stdout, stderr });
      else if (capture) resolve({ code, stdout, stderr });
      else reject(new Error(`wrangler ${args.join(' ')} exited with code ${code}`));
    });
  });
}

/** Read the names of every table/index currently present in the local D1 database. */
export async function listLocalObjects(persistTo) {
  const args = buildD1Args({ persistTo, command: 'SELECT name FROM sqlite_master WHERE name NOT LIKE \'sqlite_%\' ORDER BY name' });
  const { code, stdout, stderr } = await runWrangler(args, { capture: true });
  if (code !== 0) {
    throw new Error(`Unable to inspect local D1 database (exit ${code}): ${stderr || stdout}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // Wrangler may print diagnostics alongside the JSON array.
    const match = stdout.match(/\[[\s\S]*\]/);
    if (!match) throw new Error(`Unexpected wrangler output while inspecting local D1 database:\n${stdout}`);
    parsed = JSON.parse(match[0]);
  }
  if (Array.isArray(parsed) && parsed[0] && parsed[0].error) {
    throw new Error(`Unable to inspect local D1 database: ${parsed[0].error.text ?? JSON.stringify(parsed[0].error)}`);
  }
  const rows = Array.isArray(parsed) && parsed[0] && Array.isArray(parsed[0].results)
    ? parsed[0].results
    : [];
  return rows.map((row) => row.name).filter((name) => typeof name === 'string');
}

/**
 * Extract the schema object names a SQL file creates (`CREATE [UNIQUE] TABLE/INDEX IF NOT EXISTS <name>`).
 * Used to detect whether an idempotent SQL file still has anything to apply.
 */
export function schemaObjectsInSql(sql) {
  const names = [];
  const pattern = /CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\s+(?:["`\[]?)([A-Za-z0-9_]+)/gi;
  let match;
  while ((match = pattern.exec(sql)) !== null) names.push(match[1]);
  return names;
}

/** Read the SQL files found in migrations/ in filename order. */
export function listMigrationFiles(dir = path.join(repoRoot, MIGRATIONS_DIR)) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => path.join(MIGRATIONS_DIR, name));
}

/** SQL files in order: bootstrap first, then migrations. All statements use IF NOT EXISTS. */
export function schemaFiles() {
  const files = [];
  if (fs.existsSync(path.join(repoRoot, BOOTSTRAP_SQL))) files.push(BOOTSTRAP_SQL);
  files.push(...listMigrationFiles());
  return files;
}

/**
 * Work out which SQL files still need applying. A file is skipped when every table/index it
 * creates already exists, including objects a file planned earlier in the same run will create;
 * a fresh database needs the bootstrap file, an already upgraded database needs none. Because
 * d1-init.sql now contains the version-history table and indexes, databases upgraded from an
 * older release are repaired by the bootstrap file alone and the migration file is skipped.
 */
export function planSchemaUpgrade(existingObjects, files = schemaFiles()) {
  const present = new Set(existingObjects);
  const plan = [];
  for (const file of files) {
    const sql = fs.readFileSync(path.resolve(repoRoot, file), 'utf8');
    const objects = schemaObjectsInSql(sql);
    // If the file creates no detectable schema objects, assume it must run (e.g. data-only SQL).
    if (objects.length === 0 || objects.some((name) => !present.has(name))) {
      plan.push(file);
      for (const name of objects) present.add(name);
    }
  }
  return plan;
}

export async function upgradeLocalDatabase(persistTo) {
  const existing = await listLocalObjects(persistTo);
  const plan = planSchemaUpgrade(existing);
  if (plan.length === 0) return plan;

  for (const file of plan) {
    const abs = path.resolve(repoRoot, file);
    if (!fs.existsSync(abs)) {
      throw new Error(`SQL file not found: ${abs}`);
    }
    const args = buildD1Args({ persistTo, file });
    const { code, stdout, stderr } = await runWrangler(args, { capture: true });
    if (code !== 0) {
      throw new Error(`Failed to apply ${file} to local D1 database (exit ${code}):\n${stderr || stdout}`);
    }
  }
  return plan;
}

export function printHelp() {
  process.stdout.write(`Usage: node scripts/start-cloudflare.mjs [--port <port>] [--persist-to <dir>] [-- <pages dev args>]

Options:
  --port <port>         Port for "wrangler pages dev" (default: $PORT or ${DEFAULT_PORT})
  --persist-to <dir>    Local persistence directory (default: ${DEFAULT_PERSIST_DIR})
  --help, -h            Show this help

Everything after "--" (or an unrecognised wrangler flag, e.g. --ip 0.0.0.0) is forwarded to
"wrangler pages dev". Before starting the server the script initialises/upgrades the local D1
database so /api/install succeeds on a fresh checkout and existing data is preserved.
`);
}

function spawnPagesDev(args) {
  const child = spawn(process.execPath, [WRANGLER_BIN, ...args], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: { ...process.env, WRANGLER_HIDE_BANNER: process.env.WRANGLER_HIDE_BANNER ?? 'true' },
  });

  const forward = (signal) => {
    if (!child.killed) {
      try { child.kill(signal); } catch { /* already gone */ }
    }
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('exit', () => forward('SIGTERM'));

  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.help) { printHelp(); return 0; }

  if (!fs.existsSync(WRANGLER_BIN)) {
    throw new Error(`wrangler is not installed (missing ${WRANGLER_BIN}). Run "npm ci" first.`);
  }

  const port = resolvePort(options.port, env.PORT);
  const persistTo = options.persistTo || DEFAULT_PERSIST_DIR;

  const applied = await upgradeLocalDatabase(persistTo);
  if (applied.length > 0) {
    console.log(`[start-cloudflare] Local D1 database ready (applied: ${applied.join(', ')})`);
  } else {
    console.log('[start-cloudflare] Local D1 database already up to date');
  }

  console.log(`[start-cloudflare] Starting "wrangler pages dev" on http://localhost:${port}`);
  const jwtSecret = resolveJwtSecret(persistTo, env.JWT_SECRET);
  const devArgs = buildPagesDevArgs({ port, persistTo, passthrough: options.passthrough, jwtSecret });
  const { code, signal } = await spawnPagesDev(devArgs);
  if (signal) return 0;
  return code ?? 0;
}

// Only run when executed directly (allow importing helpers from tests).
const isDirectRun = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error('[start-cloudflare]', error.message || error);
    process.exitCode = 1;
  });
}
