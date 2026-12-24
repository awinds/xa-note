import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs, resolvePort, buildPagesDevArgs, buildD1Args, resolveJwtSecret,
  schemaObjectsInSql, schemaFiles, planSchemaUpgrade, listMigrationFiles,
  DEFAULT_PORT, COMPATIBILITY_DATE, DATABASE_NAME, DATABASE_BINDING,
} from '../scripts/start-cloudflare.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('launcher port resolution prefers --port, then PORT, then the default', () => {
  assert.equal(DEFAULT_PORT, 8790);
  assert.equal(resolvePort(undefined, undefined), 8790);
  assert.equal(resolvePort(undefined, '9000'), 9000);
  assert.equal(resolvePort('8792', '9000'), 8792);
  assert.throws(() => resolvePort('not-a-port', undefined), /Invalid port/);
  assert.throws(() => resolvePort('70000', undefined), /Invalid port/);
});

test('launcher parses its flags and forwards wrangler arguments', () => {
  assert.deepEqual(parseArgs(['--port', '8792', '--ip', '0.0.0.0']), {
    port: '8792', persistTo: path.join('.wrangler', 'state'), help: false, passthrough: ['--ip', '0.0.0.0'],
  });
  assert.deepEqual(parseArgs(['--port=8792', '--persist-to', '/tmp/state']).port, '8792');
  assert.deepEqual(parseArgs(['--persist-to=/tmp/state']).persistTo, '/tmp/state');
  assert.equal(parseArgs(['--', '--live-reload']).passthrough.includes('--live-reload'), true);
  assert.equal(parseArgs(['-h']).help, true);
});

test('pages dev args bind DB=xa-note-db with local persistence on an isolated port', () => {
  const args = buildPagesDevArgs({ port: 8792, persistTo: '.wrangler/state', passthrough: ['--ip', '127.0.0.1'] });
  assert.deepEqual(args.slice(0, 4), ['pages', 'dev', '.', '--d1']);
  assert.deepEqual(args.slice(4, 6), [`${DATABASE_BINDING}=${DATABASE_NAME}`, '--persist-to']);
  assert.equal(args[6], path.resolve(repoRoot, '.wrangler', 'state'));
  assert.deepEqual(args.slice(7, 11), ['--compatibility-date', COMPATIBILITY_DATE, '--port', '8792']);
  assert.deepEqual(args.slice(11), ['--ip', '127.0.0.1']);
  const localOnly = buildPagesDevArgs({ port: 8792, persistTo: '.wrangler/state' });
  assert.deepEqual(localOnly.slice(-2), ['--ip', '127.0.0.1']);
});

test('launcher passes the JWT secret as a binding and persists a generated dev secret', () => {
  const args = buildPagesDevArgs({ port: 8790, persistTo: '.wrangler/state', jwtSecret: 'unit-test-secret' });
  const at = args.indexOf('--binding');
  assert.ok(at > 0, 'JWT_SECRET must be passed to the dev server');
  assert.equal(args[at + 1], 'JWT_SECRET=unit-test-secret');
  // An explicit secret is used as-is.
  assert.equal(resolveJwtSecret('.wrangler/state', 'provided-secret'), 'provided-secret');
  // Without one, a random secret is created once and reused.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-jwt-'));
  try {
    const first = resolveJwtSecret(dir);
    const second = resolveJwtSecret(dir);
    assert.ok(typeof first === 'string' && first.length >= 32);
    assert.equal(first, second);
    assert.equal(fs.readFileSync(path.join(dir, 'dev-jwt-secret'), 'utf8').trim(), first);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('d1 execute args target the local database in the same persistence directory', () => {
  const fileArgs = buildD1Args({ persistTo: '.wrangler/state', file: 'd1-init.sql' });
  assert.deepEqual(fileArgs.slice(0, 3), ['d1', 'execute', DATABASE_BINDING]);
  assert.equal(fileArgs.includes('--local'), true);
  assert.equal(fileArgs[fileArgs.indexOf('--file') + 1], 'd1-init.sql');
  assert.equal(fileArgs.includes('--json'), true);
  const commandArgs = buildD1Args({ persistTo: '.wrangler/state', command: 'SELECT 1' });
  assert.equal(commandArgs[commandArgs.indexOf('--command') + 1], 'SELECT 1');
  assert.equal(fileArgs[fileArgs.indexOf('--persist-to') + 1], commandArgs[commandArgs.indexOf('--persist-to') + 1]);
});

test('schema upgrade detects missing tables/indexes and is idempotent', () => {
  // d1-init.sql now carries the base tables plus the v2.0.0 history table and indexes.
  const bootstrap = schemaObjectsInSql(fs.readFileSync(path.join(repoRoot, 'd1-init.sql'), 'utf8'));
  assert.deepEqual(bootstrap, [
    'settings', 'categories', 'notes', 'shares', 'trash', 'logs',
    'note_versions', 'note_versions_note_seq',
    'notes_updated', 'notes_category_updated', 'shares_note_created', 'trash_deleted',
    'sessions', 'sessions_expires',
  ]);

  const migration = path.join(repoRoot, 'migrations', '001-note-history.sql');
  const history = schemaObjectsInSql(fs.readFileSync(migration, 'utf8'));
  assert.deepEqual(history, ['note_versions', 'note_versions_note_seq', 'notes_updated', 'notes_category_updated', 'shares_note_created', 'trash_deleted']);

  const files = schemaFiles();
  assert.equal(files[0], 'd1-init.sql');
  assert.equal(files.length >= 2, true);

  // Fresh database: the bootstrap file creates everything, so the legacy migration is skipped.
  const freshPlan = planSchemaUpgrade([], files);
  assert.deepEqual(freshPlan.map((f) => path.basename(f)), ['d1-init.sql']);

  // Existing installation without the history schema: repaired by the bootstrap file.
  const oldInstall = ['settings', 'categories', 'notes', 'shares', 'trash', 'logs'];
  assert.deepEqual(planSchemaUpgrade(oldInstall, files).map((f) => path.basename(f)), ['d1-init.sql']);

  // Already-upgraded database (bootstrap objects incl. sessions): nothing to do.
  assert.deepEqual(planSchemaUpgrade([...oldInstall, ...bootstrap.slice(6)], files), []);

  // A database missing only some indexes is repaired by the bootstrap file as well.
  assert.deepEqual(planSchemaUpgrade([...oldInstall, 'note_versions'], files).map((f) => path.basename(f)), ['d1-init.sql']);
});

test('migration files are discovered in stable filename order', () => {
  const migrations = listMigrationFiles();
  assert.equal(migrations[0].replace(/\\/g, '/'), 'migrations/001-note-history.sql');
  const sorted = [...migrations].sort();
  assert.deepEqual(migrations, sorted);
});
