// Real end-to-end check for the local Cloudflare Pages runtime with the D1 binding.
// Opt-in because it spawns wrangler/workerd and takes ~1 minute:
//   XA_E2E=1 node --test tests/cloudflare-e2e.test.js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { pbkdf2Sync, randomBytes } from 'node:crypto';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENABLED = ['1', 'true', 'yes'].includes(String(process.env.XA_E2E ?? '').toLowerCase());
const launcher = path.join(repoRoot, 'scripts', 'start-cloudflare.mjs');

// Unique per run but deterministic enough for a short-lived database.
const ADMIN = { siteTitle: 'XA E2E', adminEmail: 'e2e@example.com', adminPassword: 'password123' };

// Matches hashPassword in functions/server/app.ts: base64(16-byte salt + 32-byte PBKDF2-SHA256).
function passwordHash(password) {
  const salt = randomBytes(16);
  return Buffer.concat([salt, pbkdf2Sync(password, salt, 100000, 32, 'sha256')]).toString('base64');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, { timeout = 120000, interval = 500, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function startLauncher(port, stateDir) {
  const child = spawn(process.execPath, [launcher, '--port', String(port), '--persist-to', stateDir], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return { child, output: () => output };
}

async function stopLauncher({ child }, port) {
  if (child.exitCode === null) {
    if (process.platform === 'win32') {
      // child.kill() only terminates the node launcher on Windows; kill the wrangler/workerd tree too.
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  }
  await waitFor(async () => !(await portOpen(port)), { timeout: 30000, label: `port ${port} to close` });
  child.removeAllListeners();
  child.unref?.();
}

async function waitForHealth(port, launcherProcess) {
  await waitFor(async () => {
    if (launcherProcess.child.exitCode !== null) {
      throw new Error(`Launcher exited early:\n${launcherProcess.output()}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      return res.ok;
    } catch {
      return false;
    }
  }, { label: 'wrangler pages dev to answer /api/health' });
}

// Minimal cookie jar so we use the real password login (no TEST_AUTH shortcut).
function createClient(port) {
  const jar = {};
  const base = `http://127.0.0.1:${port}`;
  const cookieHeader = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');

  async function request(pathname, { method = 'GET', body, auth = true } = {}) {
    const headers = { ...(body ? { 'content-type': 'application/json' } : {}) };
    if (auth && Object.keys(jar).length > 0) headers.cookie = cookieHeader();
    const res = await fetch(base + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const cookie of setCookies) {
      const [pair] = cookie.split(';');
      const index = pair.indexOf('=');
      jar[pair.slice(0, index)] = pair.slice(index + 1);
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }

  return { request, cookies: jar };
}

function dataSqliteFile(stateDir) {
  const dir = path.join(stateDir, 'v3', 'd1', 'miniflare-D1DatabaseObject');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite') : [];
  return files.length ? path.join(dir, files[0]) : null;
}

// Windows can keep sqlite handles open for a moment after the dev process is killed; cleanup of the
// temp directory is best-effort and must not fail the test.
async function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    await sleep(500);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

test('local D1: install, real login, notes/versions/restore and persistence across restart',
  { skip: !ENABLED, timeout: 300000 },
  async () => {
    const port = await freePort();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-note-e2e-'));
    let dev = startLauncher(port, stateDir);
    try {
      await waitForHealth(port, dev);
      const client = createClient(port);

      // Fresh database: install creates the base schema in a D1 batch.
      const installed = await client.request('/api/install', { method: 'POST', body: ADMIN });
      assert.equal(installed.status, 200, JSON.stringify(installed.body));
      assert.equal(installed.body.success, true);

      // Real login (no TEST_AUTH): password check reads settings, sets auth cookies.
      const login = await client.request('/api/login', { method: 'POST', body: { email: ADMIN.adminEmail, password: ADMIN.adminPassword } });
      assert.equal(login.status, 200, JSON.stringify(login.body));
      assert.equal(login.body.ok, true);
      assert.equal(typeof client.cookies.auth_token, 'string');
      assert.equal(typeof client.cookies.session_id, 'string');

      const me = await client.request('/api/me');
      assert.equal(me.status, 200, JSON.stringify(me.body));
      assert.equal(me.body.loggedIn, true);
      assert.equal(me.body.email, ADMIN.adminEmail);

      // Create a note through the authenticated API.
      const created = await client.request('/api/notes', { method: 'POST', body: { categoryId: 'default' } });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const noteId = created.body.noteId;
      let note = created.body.note;

      // Save twice with the optimistic version protocol -> 2 archived versions.
      const save = (input) => client.request(`/api/notes/${encodeURIComponent(noteId)}`, {
        method: 'PUT',
        body: {
          title: input.title, content: input.content, tags: input.tags, category_id: 'default',
          expectedUpdatedAt: note.updated_at, expectedVersionCount: note.version_count,
        },
      });
      let saved = await save({ title: 'E2E v1', content: 'first content', tags: ['e2e', 'local'] });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.note.version_count, 1);
      note = saved.body.note;

      saved = await save({ title: 'E2E v2', content: 'second content', tags: ['e2e'] });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.note.version_count, 2);
      assert.equal(saved.body.note.content, 'second content');
      note = saved.body.note;

      // List summaries include the version count.
      const listed = await client.request('/api/notes');
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      const summary = listed.body.notes.find((item) => item.id === noteId);
      assert.ok(summary, 'created note appears in list');
      assert.equal(summary.version_count, 2);

      // Version list and version preview.
      const versions = await client.request(`/api/notes/${encodeURIComponent(noteId)}/versions`);
      assert.equal(versions.status, 200, JSON.stringify(versions.body));
      assert.equal(versions.body.length, 2);
      const target = versions.body.find((item) => item.title === 'E2E v1');
      assert.ok(target, 'v1 is archived');

      const preview = await client.request(`/api/notes/${encodeURIComponent(noteId)}/versions/${target.id}`);
      assert.equal(preview.status, 200, JSON.stringify(preview.body));
      assert.equal(preview.body.title, 'E2E v1');
      assert.equal(preview.body.content, 'first content');

      // Restore the archived version (atomic D1 batch), keeping the current content as a new version.
      const current = await client.request(`/api/notes/${encodeURIComponent(noteId)}`);
      const restored = await client.request(`/api/notes/${encodeURIComponent(noteId)}/versions/${target.id}/restore`, {
        method: 'POST',
        body: { expectedUpdatedAt: current.body.updated_at, expectedVersionCount: current.body.version_count },
      });
      assert.equal(restored.status, 200, JSON.stringify(restored.body));
      assert.equal(restored.body.note.title, 'E2E v1');
      assert.equal(restored.body.note.content, 'first content');
      assert.equal(restored.body.note.version_count, 3);

      const afterRestore = await client.request(`/api/notes/${encodeURIComponent(noteId)}`);
      assert.equal(afterRestore.status, 200);
      assert.equal(afterRestore.body.content, 'first content');
      assert.equal(afterRestore.body.version_count, 3);

      // The SQLite file behind the D1 binding has the schema and the data.
      const sqliteFile = dataSqliteFile(stateDir);
      assert.ok(sqliteFile, 'D1 sqlite file was created');
      {
        const db = new DatabaseSync(sqliteFile, { readOnly: true });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
        for (const required of ['settings', 'notes', 'note_versions', 'categories', 'shares', 'trash', 'logs']) {
          assert.ok(tables.includes(required), `table ${required} exists`);
        }
        const versionCount = db.prepare('SELECT COUNT(*) AS count FROM note_versions WHERE note_id = ?').get(noteId).count;
        assert.equal(versionCount, 3);
        db.close();
      }

      // Restart on the same persistence dir; the data must still be there (and startup must be idempotent).
      await stopLauncher(dev, port);
      dev = startLauncher(port, stateDir);
      await waitForHealth(port, dev);

      const client2 = createClient(port);
      const login2 = await client2.request('/api/login', { method: 'POST', body: { email: ADMIN.adminEmail, password: ADMIN.adminPassword } });
      assert.equal(login2.status, 200, JSON.stringify(login2.body));

      const persisted = await client2.request(`/api/notes/${encodeURIComponent(noteId)}`);
      assert.equal(persisted.status, 200, JSON.stringify(persisted.body));
      assert.equal(persisted.body.content, 'first content');
      assert.equal(persisted.body.version_count, 3);

      const persistedVersions = await client2.request(`/api/notes/${encodeURIComponent(noteId)}/versions`);
      assert.equal(persistedVersions.status, 200);
      assert.equal(persistedVersions.body.length, 3);
    } finally {
      await stopLauncher(dev, port).catch(() => {});
      await removeDir(stateDir);
    }
  });

test('local D1: existing installation is upgraded without losing data',
  { skip: !ENABLED, timeout: 300000 },
  async () => {
    const port = await freePort();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-note-legacy-'));
    const dbDir = path.join(stateDir, 'v3', 'd1', 'miniflare-D1DatabaseObject');
    fs.mkdirSync(dbDir, { recursive: true });
    // Same filename wrangler uses for database_id "xa-note-db" (sha256 of the derived object id).
    const dbFile = path.join(dbDir, 'bab02b7d0a9b1a03a2729c0a8a2b12f7d324048632b2aec73e942af43157ee32.sqlite');
    {
      const db = new DatabaseSync(dbFile);
      db.exec(`
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER);
        CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER);
        CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT, content TEXT, tags TEXT, category_id TEXT, created_at INTEGER, updated_at INTEGER);
        CREATE TABLE shares (id TEXT PRIMARY KEY, note_id TEXT, password TEXT, expires_at INTEGER, created_at INTEGER);
        CREATE TABLE trash (id TEXT PRIMARY KEY, title TEXT, content TEXT, tags TEXT, category_id TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);
        CREATE TABLE logs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, action TEXT NOT NULL, target_type TEXT, target_id TEXT, details TEXT, ip_address TEXT, user_agent TEXT, created_at INTEGER NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      `);
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('system.installed', '1', ?)").run(Date.now());
      // The notes API requires an authenticated session; seed credentials using the same
      // base64(salt + PBKDF2-SHA256) format the app verifies.
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('admin.email', 'legacy@example.com', ?)").run(Date.now());
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('admin.password_hash', ?, ?)").run(passwordHash('legacy-password'), Date.now());
      db.prepare("INSERT INTO categories (id, name, created_at) VALUES ('default', 'Default', ?)").run(Date.now());
      db.prepare("INSERT INTO notes (id, title, content, tags, category_id, created_at, updated_at) VALUES (?, ?, ?, '', 'default', ?, ?)")
        .run('legacy-note', 'Legacy note', 'legacy content', 1000, 2000);
      db.close();
    }

    const dev = startLauncher(port, stateDir);
    try {
      await waitForHealth(port, dev);

      // The launcher applied migrations/001-note-history.sql before starting wrangler.
      const db = new DatabaseSync(dbFile, { readOnly: true });
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
      assert.ok(tables.includes('note_versions'), 'note_versions added to the existing DB');
      const legacy = db.prepare('SELECT title, content FROM notes WHERE id = ?').get('legacy-note');
      assert.equal(legacy.title, 'Legacy note');
      assert.equal(legacy.content, 'legacy content');
      db.close();

      const client = createClient(port);
      const login = await client.request('/api/login', { method: 'POST', body: { email: 'legacy@example.com', password: 'legacy-password' } });
      assert.equal(login.status, 200, JSON.stringify(login.body));
      const res = await client.request('/api/notes');
      assert.equal(res.status, 200);
      const body = res.body;
      const summary = body.notes.find((item) => item.id === 'legacy-note');
      assert.ok(summary, 'existing note is still listed');
      assert.equal(summary.content, 'legacy content');
    } finally {
      await stopLauncher(dev, port).catch(() => {});
      await removeDir(stateDir);
    }
  });
