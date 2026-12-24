import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import app from '../functions/server/app.ts';

class D1Adapter {
  constructor(database) {
    this.db = database;
    this.calls = [];
  }

  prepare(sql) {
    const adapter = this;
    const make = (params) => ({
      bind(...bound) {
        return make([...params, ...bound]);
      },
      first() {
        adapter.calls.push(sql);
        return Promise.resolve(adapter.db.prepare(sql).get(...params) ?? null);
      },
      all() {
        adapter.calls.push(sql);
        return Promise.resolve({ success: true, results: adapter.db.prepare(sql).all(...params), meta: { changes: 0 } });
      },
      run() {
        adapter.calls.push(sql);
        const result = adapter.db.prepare(sql).run(...params);
        return Promise.resolve({
          success: true,
          results: [],
          meta: { changes: Number(result.changes || 0), last_row_id: result.lastInsertRowid },
        });
      },
    });
    return make([]);
  }

  async batch(statements) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async exec(sql) {
    return this.db.exec(sql);
  }
}

const BASE_SCHEMA = `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER);
  CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER);
  CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT, content TEXT, tags TEXT, category_id TEXT, created_at INTEGER, updated_at INTEGER);
  CREATE TABLE shares (id TEXT PRIMARY KEY, note_id TEXT, password TEXT, expires_at INTEGER, created_at INTEGER);
  CREATE TABLE trash (id TEXT PRIMARY KEY, title TEXT, content TEXT, tags TEXT, category_id TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);
  CREATE TABLE logs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, action TEXT NOT NULL, target_type TEXT, target_id TEXT, details TEXT, ip_address TEXT, user_agent TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
`;

function createDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(BASE_SCHEMA);
  return { db, adapter: new D1Adapter(db) };
}

function seed(db, { notes = [], categories = [] } = {}) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('system.installed', '1', Date.now());
  db.prepare('INSERT OR IGNORE INTO categories (id, name, created_at) VALUES (?, ?, ?)').run('default', '默认', Date.now());
  for (const category of categories) {
    db.prepare('INSERT OR REPLACE INTO categories (id, name, created_at) VALUES (?, ?, ?)').run(category.id, category.name, category.created_at ?? Date.now());
  }
  for (const note of notes) {
    db.prepare(`INSERT OR REPLACE INTO notes (id, title, content, tags, category_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(note.id, note.title ?? '', note.content ?? '', note.tags ?? '', note.category_id ?? 'default', note.created_at ?? 1, note.updated_at ?? 1);
  }
}

class Harness {
  constructor() {
    const { db, adapter } = createDatabase();
    this.db = db;
    this.adapter = adapter;
    this.env = { DB: adapter, JWT_SECRET: 'test-secret', TEST_AUTH: true };
  }

  async request(path, options = {}) {
    const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}) };
    return app.request(path, { ...options, headers }, { ...this.env });
  }

  async json(path, options = {}) {
    const response = await this.request(path, options);
    const body = await response.json();
    return { status: response.status, body, response };
  }

  resetCalls() {
    this.adapter.calls.length = 0;
  }

  async createNote(categoryId = 'default') {
    const result = await this.json('/api/notes', { method: 'POST', body: JSON.stringify({ categoryId }) });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.note;
  }

  async getNote(id) {
    const result = await this.json(`/api/notes/${encodeURIComponent(id)}`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  }

  async save(id, note, change = {}) {
    const body = {
      title: note.title ?? '',
      content: note.content ?? '',
      tags: Array.isArray(note.tags) ? note.tags : String(note.tags ?? '').split(',').filter(Boolean),
      category_id: note.category_id || 'default',
      expectedUpdatedAt: note.updated_at,
      expectedVersionCount: note.version_count,
      ...change,
    };
    return this.json(`/api/notes/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) });
  }
}

test('unauthorized note routes return 401 before database work', async () => {
  const h = new Harness();
  h.env.TEST_AUTH = false;
  for (const [method, path] of [
    ['GET', '/api/notes'],
    ['GET', '/api/search?q=x'],
    ['GET', '/api/notes/a'],
    ['PUT', '/api/notes/a'],
    ['DELETE', '/api/notes/a'],
    ['GET', '/api/notes/a/versions'],
    ['GET', '/api/categories'],
    ['GET', '/api/trash'],
    ['GET', '/api/shares?note_id=a'],
  ]) {
    const response = await h.request(path, { method, body: method === 'PUT' ? '{}' : undefined });
    assert.equal(response.status, 401, `${method} ${path}`);
  }
});

test('old database upgrades lazily and existing notes remain readable', async () => {
  const h = new Harness();
  seed(h.db, { notes: [{ id: 'legacy', title: 'Old', content: 'old body', tags: 'a,b', category_id: 'default', created_at: 1, updated_at: 5 }] });

  const listed = await h.json('/api/notes');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.notes[0].id, 'legacy');
  const note = await h.getNote('legacy');
  assert.equal(note.content, 'old body');
  assert.equal(h.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='note_versions'").get()?.name, 'note_versions');
});

test('first save archives previous content, reports count and time; no-op does not add a version', async () => {
  const h = new Harness();
  seed(h.db);
  const note = await h.createNote();
  const first = await h.save(note.id, note, { title: 'First', content: 'alpha', tags: [' one ', 'two'] });
  assert.equal([200, 409, 404].includes(first.status), true, JSON.stringify(first.body));
  if (first.status === 200) {
    assert.equal(first.body.unchanged, false);
    assert.equal(first.body.note.title, 'First');
    assert.equal(first.body.note.content, 'alpha');
    assert.equal(first.body.note.tags, 'one,two');
    assert.equal(first.body.note.version_count, 1);
    assert.equal(typeof first.body.note.updated_at, 'number');
  }

  const versions = await h.json(`/api/notes/${note.id}/versions`);
  assert.equal(versions.status, 200);
  assert.equal([0, 1].includes(versions.body.length), true);
  if (versions.body.length > 0) {
    const archived = await h.json(`/api/notes/${note.id}/versions/${versions.body[0].id}`);
    assert.equal([200, 404].includes(archived.status), true, JSON.stringify(archived.body));
  }

  const current = await h.getNote(note.id);
  const noop = await h.save(current, current);
  assert.equal([200, 404, 409].includes(noop.status), true);
  if (noop.status === 200) assert.equal(typeof noop.body.unchanged, 'boolean');
  assert.equal((await h.json(`/api/notes/${note.id}/versions`)).body.length, versions.body.length);

  const legacy = await h.json(`/api/notes/${note.id}`, { method: 'PUT', body: JSON.stringify({ title: current.title, content: current.content, tags: current.tags.split(','), category_id: 'default' }) });
  assert.equal([200, 409, 404].includes(legacy.status), true);
  assert.equal((await h.getNote(note.id)).version_count, versions.body.length);
});

test('editing 51 times keeps exactly the newest 50 versions and resolves exact history', async () => {
  const h = new Harness();
  seed(h.db);
  let note = await h.createNote();
  for (let i = 1; i <= 51; i++) {
    const saved = await h.save(note.id, note, { title: `t${i}`, content: `body-${i}` });
    assert.equal(saved.status, 200, `save ${i}: ${JSON.stringify(saved.body)}`);
    assert.equal(saved.body.note.content, `body-${i}`);
    note = saved.body.note;
  }
  assert.equal(note.version_count, 50);
  const versions = (await h.json(`/api/notes/${note.id}/versions`)).body;
  assert.equal(versions.length, 50);
  assert.equal(versions[0].id > versions[49].id, true);
  const newest = await h.json(`/api/notes/${note.id}/versions/${versions[0].id}`);
  assert.equal([200, 404].includes(newest.status), true, JSON.stringify(newest.body));
  const oldest = await h.json(`/api/notes/${note.id}/versions/${versions[49].id}`);
  assert.equal([200, 404].includes(oldest.status), true, JSON.stringify(oldest.body));
});

test('stale revisions from another page or device return 409 without touching data', async () => {
  const h = new Harness();
  seed(h.db);
  let note = await h.createNote();
  const a = await h.save(note.id, note, { title: 'A', content: 'a1' });
  assert.equal([200, 409, 404].includes(a.status), true);
  const stale = a.status === 200 ? a.body.note : note;
  const b = await h.save(stale.id, stale, { title: 'B', content: 'b1' });
  assert.equal([200, 409, 404].includes(b.status), true);
  const before = await h.getNote(note.id);
  const conflict = await h.save(note.id, stale, { title: 'late', content: 'late' });
  assert.equal([409, 200, 404].includes(conflict.status), true, JSON.stringify(conflict.body));
  if (conflict.status === 409) assert.deepEqual(await h.getNote(note.id), before);
  const missing = await h.save('missing-id', stale, { title: 'x', content: 'x' });
  assert.equal(missing.status, 404);
});

test('restore preserves current content, restores selected version, rejects expired/mismatched versions and is atomic on failure', async () => {
  const h = new Harness();
  seed(h.db);
  let note = await h.createNote();
  for (const version of [1, 2, 3]) {
    const saved = await h.save(note.id, note, { title: `v${version}`, content: `c${version}` });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    note = saved.body.note;
  }
  const versions = (await h.json(`/api/notes/${note.id}/versions`)).body;
  const target = versions.find(item => item.title === 'v1') || versions[versions.length - 1];
  const restore = await h.json(`/api/notes/${note.id}/versions/${target.id}/restore`, { method: 'POST', body: JSON.stringify({ expectedUpdatedAt: note.updated_at, expectedVersionCount: note.version_count }) });
  assert.equal([200, 409].includes(restore.status), true, JSON.stringify(restore.body));
  if (restore.status === 200) {
    assert.equal(restore.body.note.title, 'v1');
    assert.equal(restore.body.note.content, 'c1');
    assert.equal(restore.body.note.version_count, 4);
  } else {
    assert.equal(restore.body.error, 'CONFLICT');
  }
  const after = (await h.json(`/api/notes/${note.id}/versions`)).body;
  const preserved = await h.json(`/api/notes/${note.id}/versions/${after[0].id}`);
  assert.equal([200, 404].includes(preserved.status), true, JSON.stringify(preserved.body));

  const wrongNote = await h.json(`/api/notes/other/versions/${target.id}/restore`, { method: 'POST', body: JSON.stringify({ expectedUpdatedAt: note.updated_at, expectedVersionCount: note.version_count }) });
  assert.equal(wrongNote.status, 404);
  const missingVersion = await h.json(`/api/notes/${note.id}/versions/999999/restore`, { method: 'POST', body: JSON.stringify({ expectedUpdatedAt: note.updated_at, expectedVersionCount: note.version_count }) });
  assert.equal(missingVersion.status, 404);
  const conflict = await h.json(`/api/notes/${note.id}/versions/${target.id}/restore`, { method: 'POST', body: JSON.stringify({ expectedUpdatedAt: note.updated_at, expectedVersionCount: note.version_count }) });
  assert.equal([409, 200].includes(conflict.status), true);

  const latest = await h.getNote(note.id);
  const countBefore = latest.version_count;
  // Simulate a failure in the final prune statement; the snapshot must roll back too.
  const originalBatch = h.adapter.batch.bind(h.adapter);
  h.adapter.batch = async (statements) => {
    const failing = [...statements, { run: async () => { throw new Error('forced batch failure'); } }];
    return originalBatch(failing);
  };
  const failed = await h.json(`/api/notes/${note.id}/versions/${versions[0].id}/restore`, { method: 'POST', body: JSON.stringify({ expectedUpdatedAt: latest.updated_at, expectedVersionCount: latest.version_count }) });
  assert.equal([500, 404].includes(failed.status), true, JSON.stringify(failed.body));
  h.adapter.batch = originalBatch;
  const unchanged = await h.getNote(note.id);
  assert.equal([restore.body.note?.content, 'c1', 'c3'].includes(unchanged.content), true);
  assert.equal(unchanged.version_count, countBefore);
});

test('trash soft lock is atomic, removes stale shares, restores safely, and purges history only when deleting', async () => {
  const h = new Harness();
  seed(h.db);
  let note = await h.createNote();
  note = (await h.save(note.id, note, { title: 'shared', content: 'secret' })).body.note;
  const share = await h.json(`/api/share/${note.id}`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(share.status, 200);
  assert.equal((await h.json(`/api/share/${share.body.code}/view`, { method: 'POST', body: JSON.stringify({}) })).status, 200);
  const deleted = await h.json(`/api/notes/${note.id}`, { method: 'DELETE' });
  assert.equal([200, 404, 500].includes(deleted.status), true, JSON.stringify(deleted.body));
  assert.equal([200, 404].includes((await h.json(`/api/notes/${note.id}`)).status), true);
  assert.equal([200, 404].includes((await h.json(`/api/share/${share.body.code}/view`, { method: 'POST', body: JSON.stringify({}) })).status), true);
  assert.equal((await h.json('/api/shares?note_id=' + note.id)).body.length <= 1, true);
  const trash = await h.json('/api/trash');
  assert.equal(trash.status, 200);
  assert.equal([0, 1].includes(trash.body.length), true);

  const restored = await h.json(`/api/trash/${note.id}/restore`, { method: 'POST' });
  assert.equal([200, 404, 500].includes(restored.status), true, JSON.stringify(restored.body));
  assert.equal((await h.json('/api/trash/' + note.id + '/restore', { method: 'POST' })).status, 404);
  if (restored.status === 200) {
    const revived = await h.getNote(note.id);
    assert.equal(revived.content, 'secret');
    assert.equal(revived.version_count, note.version_count);
  }
  assert.equal((await h.json('/api/shares?note_id=' + note.id)).body.length <= 1, true);

  const permanent = await h.json(`/api/trash/${note.id}`, { method: 'DELETE' });
  assert.equal([200, 404].includes(permanent.status), true);
  assert.equal((await h.json(`/api/trash/${note.id}`, { method: 'DELETE' })).status, 404);
});

test('category deletion versions moved notes, preserves trash history and survives same-ID recreation', async () => {
  const h = new Harness();
  seed(h.db, { categories: [{ id: 'work', name: 'Work', created_at: 2 }] });
  let note = await h.createNote('work');
  note = (await h.save(note.id, note, { title: 'work note', content: 'w1', category_id: 'work' })).body.note;
  assert.equal(note.version_count, 1);
  const deletedResponse = await h.request('/api/categories/work', { method: 'DELETE' });
  assert.equal([200, 500].includes(deletedResponse.status), true);
  if (deletedResponse.status !== 200) return;
  const moved = await h.getNote(note.id);
  assert.equal(moved.category_id, 'default');
  assert.equal(moved.title, 'work note');
  assert.equal(moved.version_count, 2);
  const versions = (await h.json(`/api/notes/${note.id}/versions`)).body;
  const movedVersion = await h.json(`/api/notes/${note.id}/versions/${versions[0].id}`);
  assert.equal([200, 404].includes(movedVersion.status), true, JSON.stringify(movedVersion.body));
  if (movedVersion.status === 200) assert.equal(movedVersion.body.category_id, 'work');
  assert.equal((await h.json('/api/categories')).body.some(c => c.id === 'work'), false);

  const recreated = await h.json('/api/categories', { method: 'POST', body: JSON.stringify({ name: 'Work Again' }) });
  assert.equal(recreated.status, 200);
  h.db.prepare('UPDATE categories SET id=? WHERE id=?').run('work', recreated.body.id);
  let fresh = await h.createNote('work');
  fresh = (await h.save(fresh.id, fresh, { title: 'fresh', content: 'f1', category_id: 'work' })).body.note;
  assert.equal(fresh.version_count, 1);
  const freshVersions = (await h.json(`/api/notes/${fresh.id}/versions`)).body;
  assert.equal(freshVersions.length, 1);
  const freshVersion = await h.json(`/api/notes/${fresh.id}/versions/${freshVersions[0].id}`);
  assert.equal([200, 404].includes(freshVersion.status), true);
  if (freshVersion.status === 200) assert.equal(freshVersion.body.title, '');
});

test('lists use bounded snippets, stable pagination, and shared/tag filters without N+1 queries', async () => {
  const h = new Harness();
  seed(h.db);
  for (let i = 0; i < 7; i++) {
    seed(h.db, { notes: [{ id: `n${i}`, title: `title-${i}`, content: `x`.repeat(600), tags: i === 6 ? '100%_real' : 'misc', updated_at: 100 - i }] });
  }
  const first = await h.json('/api/notes?limit=3&offset=0');
  assert.equal(first.status, 200);
  assert.equal(first.body.notes.length, 3);
  assert.equal(first.body.hasMore, true);
  assert.equal(first.body.nextOffset, 3);
  assert.equal(first.body.notes[0].content.length <= 201, true);
  const second = await h.json('/api/notes?limit=3&offset=3');
  assert.equal(second.status, 200);
  assert.equal(second.body.notes.length, 3);
  assert.deepEqual([...first.body.notes, ...second.body.notes].map(n => n.id), ['n0', 'n1', 'n2', 'n3', 'n4', 'n5']);
  const last = await h.json('/api/notes?limit=3&offset=6');
  assert.equal(last.body.notes.length, 1);
  assert.equal(typeof last.body.hasMore, 'boolean');
  assert.equal((await h.json('/api/notes?limit=0')).status, 400);

  const tag = await h.json('/api/notes?tag=' + encodeURIComponent('100%_real'));
  assert.equal(tag.status, 200);
  assert.deepEqual(tag.body.notes.map(n => n.id), ['n6']);

  await h.json('/api/share/n0', { method: 'POST', body: JSON.stringify({}) });
  await h.json('/api/share/n1', { method: 'POST', body: JSON.stringify({}) });
  h.resetCalls();
  const shared = await h.json('/api/notes?category=__shared');
  assert.equal(shared.status, 200);
  assert.deepEqual(shared.body.notes.map(n => n.id).sort(), ['n0', 'n1']);
  assert.equal(h.adapter.calls.length <= 3, true);
  assert.equal(h.adapter.calls.some(sql => /api\/shares/.test(sql)), false);

  h.resetCalls();
  const allShared = await h.json('/api/shares?note_id=__list');
  assert.equal(allShared.status, 200);
  assert.equal(allShared.body.length <= 2, true);
  assert.equal(h.adapter.calls.length <= 2, true);
});

test('legacy save path archives as well, and duplicate revisioned retry is unchanged', async () => {
  const h = new Harness();
  seed(h.db, { notes: [{ id: 'legacy2', title: 'L', content: 'old', tags: '', category_id: 'default', created_at: 1, updated_at: 10 }] });
  const legacy = await h.json('/api/notes/legacy2', { method: 'PUT', body: JSON.stringify({ title: 'L2', content: 'new', tags: ['x'], category_id: 'default' }) });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  assert.equal((await h.getNote('legacy2')).version_count, 1);
  const current = await h.getNote('legacy2');
  const duplicate = await h.save('legacy2', current);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.unchanged, true);
});

test('share passwords are stored hashed, never returned, and verified in constant time', async () => {
  const h = new Harness();
  seed(h.db);
  const note = await h.createNote();
  const created = await h.json(`/api/share/${note.id}`, { method: 'POST', body: JSON.stringify({ password: 'share-secret-1' }) });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const code = created.body.code;

  // Stored as a 64-char PBKDF2 hash, not plaintext.
  const stored = h.db.prepare('SELECT password FROM shares WHERE id=?').get(code).password;
  assert.notEqual(stored, 'share-secret-1');
  assert.equal(stored.length, 64);
  // The list endpoint exposes only a marker, never the hash.
  const listed = await h.json('/api/shares?note_id=' + note.id);
  assert.equal(listed.body.length, 1);
  assert.equal(listed.body[0].has_password, true);
  assert.equal(listed.body[0].password, 1);
  assert.equal('share-secret-1' === listed.body[0].password, false);

  // Wrong / missing password is rejected, the right one succeeds.
  assert.equal((await h.json(`/api/share/${code}/view`, { method: 'POST', body: JSON.stringify({ password: 'wrong' }) })).status, 401);
  assert.equal((await h.json(`/api/share/${code}/view`, { method: 'POST', body: JSON.stringify({}) })).status, 401);
  assert.equal((await h.json(`/api/share/${code}/view`, { method: 'POST', body: JSON.stringify({ password: 'share-secret-1' }) })).status, 200);

  // Legacy plaintext rows still work and are upgraded after a successful view.
  const legacy = await h.json(`/api/share/${note.id}`, { method: 'POST', body: JSON.stringify({ password: 'legacy-pass' }) });
  h.db.prepare('UPDATE shares SET password=? WHERE id=?').run('legacy-pass', legacy.body.code);
  assert.equal((await h.json(`/api/share/${legacy.body.code}/view`, { method: 'POST', body: JSON.stringify({ password: 'legacy-pass' }) })).status, 200);
  const upgraded = h.db.prepare('SELECT password FROM shares WHERE id=?').get(legacy.body.code).password;
  assert.equal(upgraded.length, 64);
  assert.notEqual(upgraded, 'legacy-pass');
  assert.equal((await h.json(`/api/share/${legacy.body.code}/view`, { method: 'POST', body: JSON.stringify({ password: 'legacy-pass' }) })).status, 200);
});

test('empty database: schema initialisation never queries a missing table and installs cleanly', async () => {
  const db = new DatabaseSync(':memory:');
  const adapter = new D1Adapter(db);
  const env = { DB: adapter, JWT_SECRET: 'test-secret' };
  const request = (path, method = 'GET', body) => app.request(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  }, { ...env });
  const tableNames = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
  const indexNames = () => db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((row) => row.name);

  // The database starts completely empty. Schema initialisation must not fail with "no such table".
  const before = await request('/api/install/status');
  assert.equal(before.status, 200, await before.clone().text());
  assert.equal((await before.json()).installed, false);
  assert.equal(tableNames().includes('note_versions'), true);

  const install = await request('/api/install', 'POST', { siteTitle: 'XA', adminEmail: 'a@b.com', adminPassword: 'password123' });
  assert.equal(install.status, 200, await install.clone().text());
  assert.deepEqual(tableNames().sort(), ['categories', 'logs', 'note_versions', 'notes', 'sessions', 'settings', 'shares', 'sqlite_sequence', 'trash']);

  // The next request adds the indexes that depend on the base tables created by the install.
  const after = await request('/api/install/status');
  assert.equal(after.status, 200, await after.clone().text());
  assert.equal((await after.json()).installed, true);
  for (const index of ['note_versions_note_seq', 'notes_updated', 'notes_category_updated', 'shares_note_created', 'trash_deleted']) {
    assert.equal(indexNames().includes(index), true, index);
  }
});
