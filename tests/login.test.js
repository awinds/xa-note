import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import app from '../functions/server/app.ts';

// Matches hashPassword in functions/server/app.ts: base64(16-byte salt + 32-byte PBKDF2-SHA256).
function passwordHash(password) {
  const salt = randomBytes(16);
  return Buffer.concat([salt, pbkdf2Sync(password, salt, 100000, 32, 'sha256')]).toString('base64');
}

class D1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE logs (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,action TEXT NOT NULL,target_type TEXT,target_id TEXT,details TEXT,ip_address TEXT,user_agent TEXT,created_at INTEGER NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);`);
    const put = this.db.prepare('INSERT INTO settings (key,value,updated_at) VALUES (?,?,?)');
    put.run('system.installed', '1', 1);
    put.run('admin.email', 'admin@example.com', 1);
    put.run('admin.password_hash', 'salt+hash', 1);
  }
  prepare(sql) {
    const self = this;
    const make = (...parameters) => ({
      bind(...values) { return make(...values); },
      first: async () => self.db.prepare(sql).get(...parameters) ?? null,
      all: async () => ({ results: self.db.prepare(sql).all(...parameters) }),
      run: async () => { const result = self.db.prepare(sql).run(...parameters); return { changes: result.changes, results: [] }; },
    });
    return make();
  }
  async exec(sql) { this.db.exec(sql); }
  async batch(queries) {
    this.db.exec('BEGIN');
    try { const out = []; for (const query of queries) out.push(await query.run()); this.db.exec('COMMIT'); return out; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
function credentialFailure(email, password) {
  const db = new D1();
  // Neither credential is valid: one has the right account and a wrong password, the other a wrong account.
  const r = app.request('https://pages.example/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) }, { DB: db, JWT_SECRET: 'test-only-signing-key' });
  return r.then(async response => ({ status: response.status, body: await response.json() }));
}

test('wrong password and wrong account have the same result without GitHub email wording', async () => {
  const missing = await credentialFailure('not-admin@example.com', 'wrong-password');
  const wrong = await credentialFailure('admin@example.com', 'wrong-password');
  assert.equal(missing.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(missing.body, { ok: false, error: 'invalid_credentials' });
  assert.equal('email' in missing.body, false);
});

test('login creates a server-side session; logout revokes it and stale cookies stop working', async () => {
  const db = new D1();
  db.db.prepare('UPDATE settings SET value=? WHERE key=?').run(passwordHash('correct-password'), 'admin.password_hash');
  const env = { DB: db, JWT_SECRET: '{{SECRET_dq5a3yvo}}' };
  const cookieHeader = (response) => response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

  const login = await app.request('https://pages.example/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'correct-password' }),
  }, env);
  assert.equal(login.status, 200, await login.clone().text());
  const cookies = cookieHeader(login);
  assert.match(cookies, /auth_token=/);
  assert.match(cookies, /session_id=/);
  // The database stores only the SHA-256 digest of the session cookie, never the token itself.
  const sessionToken = /session_id=([^;]+)/.exec(cookies)[1];
  const rows = db.db.prepare('SELECT id FROM sessions').all();
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].id, sessionToken);
  assert.equal(rows[0].id.length, 64);

  const me = await app.request('https://pages.example/api/me', { headers: { cookie: cookies } }, env);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).loggedIn, true);

  // Valid JWT + unknown session id is rejected (a forged cookie without a server-side session).
  const forged = cookies.replace(/session_id=[^;]+/, 'session_id=forged-session-token');
  const forgedMe = await app.request('https://pages.example/api/me', { headers: { cookie: forged } }, env);
  assert.equal(forgedMe.status, 401);
  assert.equal((await forgedMe.json()).reason, 'invalid_session');

  // Logout revokes the session: the same cookie value no longer authenticates.
  const logout = await app.request('https://pages.example/api/logout', { method: 'POST', headers: { cookie: cookies } }, env);
  assert.equal(logout.status, 200);
  const afterLogout = await app.request('https://pages.example/api/me', { headers: { cookie: cookies } }, env);
  assert.equal(afterLogout.status, 401);
  assert.equal((await afterLogout.json()).reason, 'invalid_session');

  // DB-backed auth on a note route also requires the session row: reusing the revoked cookie fails.
  const notes = await app.request('https://pages.example/api/notes', { headers: { cookie: cookies } }, env);
  assert.equal(notes.status, 401);
});

test('login works without a JWT_SECRET env: a random secret is generated once and persisted in settings', async () => {
  const db = new D1();
  db.db.prepare('UPDATE settings SET value=? WHERE key=?').run(passwordHash('correct-password'), 'admin.password_hash');
  // Cloudflare Pages deployment that only configured the D1 binding (no JWT_SECRET variable).
  const env = { DB: db };
  const cookieHeader = (response) => response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

  const login = await app.request('https://pages.example/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'correct-password' }),
  }, env);
  assert.equal(login.status, 200, await login.clone().text());

  const stored = db.db.prepare('SELECT value FROM settings WHERE key=?').get('auth.jwt_secret');
  assert.ok(stored && typeof stored.value === 'string' && stored.value.length === 64);

  // The generated secret is reused (tokens verify across requests).
  const me = await app.request('https://pages.example/api/me', { headers: { cookie: cookieHeader(login) } }, env);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).loggedIn, true);
});
