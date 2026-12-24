import { getCookie } from 'hono/cookie'
import { nanoid } from 'nanoid'

// Each statement is executed separately through D1 batch(); a multi-statement
// exec() is not supported by every D1 binding (local Miniflare returns SQLITE_ERROR).
export const NOTE_OPERATIONS_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS note_versions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags TEXT NOT NULL,
    category_id TEXT NOT NULL,
    note_created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS note_versions_note_seq ON note_versions(note_id, seq DESC)',
  'CREATE INDEX IF NOT EXISTS notes_updated ON notes(updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS notes_category_updated ON notes(category_id, updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS shares_note_created ON shares(note_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS trash_deleted ON trash(deleted_at DESC)',
]

export const NOTE_OPERATIONS_SCHEMA = `
  -- New installs include version history, indexes and atomic D1 batches.
  ${NOTE_OPERATIONS_STATEMENTS.join(';\n  ')};
`

export const HISTORY_LIST = `SELECT seq AS id, title, updated_at, created_at FROM note_versions`
export const HISTORY_COUNT = `(SELECT COUNT(*) FROM note_versions WHERE note_id = notes.id)`
export const HISTORY_USAGE = `${HISTORY_COUNT} AS version_count`
export const SUMMARY_CONTENT = `substr(COALESCE(content, ''), 1, 200) || CASE WHEN length(COALESCE(content, '')) > 200 THEN '…' ELSE '' END AS content`
export const SHARED_FLAG = `EXISTS (SELECT 1 FROM shares s WHERE s.note_id = notes.id AND (s.expires_at IS NULL OR s.expires_at > CAST(strftime('%s','now') AS INTEGER) * 1000)) AS is_shared`
export const NOTE_SUMMARY = `id, title, ${SUMMARY_CONTENT}, tags, category_id, created_at, updated_at, ${HISTORY_USAGE}, ${SHARED_FLAG}`

type NoteRecord = {
  id: string; title: string; content: string; tags: string; category_id: string
  created_at: number; updated_at: number
}
type NoteApi = {
  prepare: (sql: string) => any
  rawPrepare?: (sql: string) => any
  batch?: (queries: any[]) => Promise<unknown[]>
  exec?: (sql: string) => Promise<unknown>
}
type VersionRequest = {
  expectedUpdatedAt?: number; expectedVersionCount?: number; title?: unknown; content?: unknown
  tags?: unknown; category_id?: unknown
}

export async function authorizeNoteRoute(c: any, next?: any): Promise<Response | undefined> {
  const db = c.get('db')
  if (db.requiredVersioned) await db.ensureHistory()
  if (c.get('testAuth')) {
    c.set('user', { userId: 'test-admin', email: 'test@example.com', role: 'admin' })
    if (next) return next()
    return
  }
  const token = getCookie(c, 'auth_token')
  const session = getCookie(c, 'session_id')
  if (!token || !session) return c.json({ error: 'UNAUTHORIZED', reason: 'missing_cookies' }, 401)
  const payload = await c.get('verifyAuth')?.(token)
  if (!payload) return c.json({ error: 'UNAUTHORIZED', reason: 'invalid_token' }, 401)
  // Logout/expiry revokes the server-side session even if the JWT is still valid.
  if (!(await c.get('verifySession')?.(session))) {
    return c.json({ error: 'UNAUTHORIZED', reason: 'invalid_session' }, 401)
  }
  if (await c.get('db').isInstalled() !== true) {
    return c.json({ error: 'NOT_INSTALLED', redirect: '/install' }, 503)
  }
  c.set('user', payload)
  if (next) return next()
}

/** D1 batch is transactional. The first statement is an optimistic write gate. */
export function createNoteStatements(db: NoteApi, id: string, input: VersionRequest & { expectedVersionCount: number }, now = Date.now()) {
  const prepared = (sql: string) => typeof db.rawPrepare === 'function' ? db.rawPrepare(sql) : db.prepare(sql)
  const boundHistory = prepared(`
    INSERT INTO note_versions (note_id, title, content, tags, category_id, note_created_at, updated_at, created_at)
    SELECT id, title, content, tags, COALESCE(category_id, 'default'), created_at, updated_at, ?
    FROM notes WHERE id = ? AND updated_at = ? AND ${HISTORY_COUNT} = ?
      AND NOT (title IS ? AND content IS ? AND tags IS ? AND COALESCE(category_id, 'default') IS ?)
    RETURNING seq AS id
  `).bind(
    now, id, input.expectedUpdatedAt, input.expectedVersionCount,
    input.title, input.content, input.tags, input.category_id
  )
  const boundUpdate = prepared(`
    UPDATE notes SET title=?, content=?, tags=?, category_id=?, updated_at=?
    WHERE id=? AND updated_at=? AND ${HISTORY_COUNT} = ?
  `).bind(
    input.title, input.content, input.tags, input.category_id, now, id, input.expectedUpdatedAt,
    input.expectedVersionCount + 1
  )
  const pruneStatement = prepared(`
    DELETE FROM note_versions WHERE note_id=? AND seq NOT IN (
      SELECT seq FROM note_versions WHERE note_id=? ORDER BY seq DESC LIMIT 50
    )
  `).bind(id, id)
  return [boundHistory, boundUpdate, pruneStatement]
}

export async function atomic(db: NoteApi, statements: any[], compatible: () => Promise<boolean>) {
  if (db.batch) return db.batch(statements)
  if (!db.exec || !(await compatible())) throw new Error('Atomic operations are not supported by this binding')
  // Compatibility path only for old bindings. D1 normally always uses batch().
  await db.exec('BEGIN IMMEDIATE')
  try {
    const results = []
    for (const statement of statements) results.push(await statement.all())
    await db.exec('COMMIT')
    return results
  } catch (error) {
    await db.exec('ROLLBACK')
    throw error
  }
}

/** Object created by a NOTE_OPERATIONS_STATEMENTS entry and the table its CREATE INDEX needs. */
function describeSchemaStatement(sql: string): { creates?: string; table?: string } {
  const table = /CREATE\s+(?:UNIQUE\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+["`\[]?([A-Za-z0-9_]+)/i.exec(sql)
  if (table) return { creates: table[1] }
  const index = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+["`\[]?([A-Za-z0-9_]+)["`\]]?\s+ON\s+["`\[]?([A-Za-z0-9_]+)/i.exec(sql)
  if (index) return { creates: index[1], table: index[2] }
  return {}
}

/** Names of the tables/indexes already present, or null when the binding cannot report them. */
async function listSchemaObjects(db: NoteApi): Promise<string[] | null> {
  try {
    const rows = await db.prepare('SELECT name FROM sqlite_master').all()
    if (!Array.isArray(rows)) return null
    return rows.map((row: any) => row?.name).filter((name: unknown): name is string => typeof name === 'string')
  } catch {
    return null
  }
}

// Once a database has been observed to contain the complete history schema, skip the
// sqlite_master round-trip on later requests within this isolate. Keyed on the D1 binding
// (stable per isolate) because the app creates a fresh statement wrapper per request.
const historySchemaReady = new WeakSet<object>()

export async function ensureHistorySchema(db: NoteApi) {
  const key = (db as any).raw && typeof (db as any).raw === 'object' ? (db as any).raw : db
  if (historySchemaReady.has(key)) return
  if (db.batch) {
    const existing = await listSchemaObjects(db)
    if (existing) {
      const present = new Set(existing)
      // Only create what is missing, and skip a CREATE INDEX while its table is still absent
      // (on an empty database the base tables are created later by POST /api/install).
      const statements: string[] = []
      let complete = true
      for (const sql of NOTE_OPERATIONS_STATEMENTS) {
        const { creates, table } = describeSchemaStatement(sql)
        if (!creates || present.has(creates)) continue
        complete = false
        if (table && !present.has(table)) continue
        statements.push(sql)
        present.add(creates)
      }
      if (complete) { historySchemaReady.add(key); return }
      // Every missing object may be waiting on a base table that does not exist yet
      // (fresh install: POST /api/install creates them later); an empty D1 batch() throws.
      if (statements.length === 0) return
      await db.batch(statements.map((sql: string) => db.prepare(`${sql};`)))
      return
    }
    // No sqlite_master access (unusual binding): fall back to the full idempotent schema.
    await db.batch(NOTE_OPERATIONS_STATEMENTS.map((sql: string) => db.prepare(`${sql};`)))
    return
  }
  if (!db.exec) throw new Error('D1 batch is required for versioned notes')
  // Legacy fallback for bindings without batch(); each statement runs on its own so a
  // multi-statement exec() (unsupported by some D1 implementations) is never used.
  for (const sql of NOTE_OPERATIONS_STATEMENTS) await db.exec(`${sql};`)
}

export function validRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function parseVersionRequest(body: unknown, full = false): VersionRequest | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const input = body as VersionRequest
  if (!validRevision(input.expectedUpdatedAt) || !validRevision(input.expectedVersionCount)) return null
  if (full) {
    if (typeof input.title !== 'string' || typeof input.content !== 'string') return null
    if (!Array.isArray(input.tags) || !input.tags.every(tag => typeof tag === 'string')) return null
    if (typeof input.category_id !== 'string' || !input.category_id) return null
  }
  return input
}

export function tagsForUpdate(tags: string[]): string {
  return tags.map(tag => tag.trim()).filter(Boolean).join(',')
}

export function publicNote(note: NoteRecord) {
  return { ...note, content: note.content ?? '', version_count: 0 }
}

export async function installNoteOperations(c: any) {
  const db = c.get('db') as NoteApi
  const installation = (await db.prepare('SELECT value FROM settings WHERE key = ?').get('system.installed')) as { value?: string } | null
  if (installation?.value === '1') await ensureHistorySchema(db)
}

export function updateCategoryNoteStatements(db: NoteApi, categoryId: string, now: number) {
  // `bind()` returns a new statement; keep the bound statement (discarding it would leave `?` unbound).
  const original = db.prepare('SELECT id,title,content,tags,category_id,created_at,updated_at FROM notes WHERE category_id=? AND category_id IS NOT ?')
    .bind(categoryId, 'default')
  const history = db.prepare(`
    INSERT INTO note_versions(note_id,title,content,tags,category_id,note_created_at,updated_at,created_at)
    SELECT id,title,content,tags,COALESCE(category_id,'default'),created_at,updated_at,? FROM notes WHERE category_id=? AND category_id IS NOT ?
  `).bind(now, categoryId, 'default')
  const change = db.prepare('UPDATE notes SET category_id=?, updated_at=? WHERE category_id=? AND category_id IS NOT ?')
    .bind('default', now, categoryId, 'default')
  // Keep the newest 50 versions per moved note (correlated to the row being deleted; `notes` is
  // not in scope inside this DELETE's subquery).
  const prune = db.prepare(`DELETE FROM note_versions WHERE note_id IN (SELECT id FROM notes WHERE category_id=?) AND seq NOT IN (
    SELECT seq FROM note_versions AS nv WHERE nv.note_id=note_versions.note_id ORDER BY nv.seq DESC LIMIT 50
  )`).bind('default')
  return [original, history, change, prune]
}

/** Category deletion is also a note change; preserve the before image and prevent lost updates. */
export async function moveCategoryNotes(db: NoteApi, categoryId: string) {
  const statements = updateCategoryNoteStatements(db, categoryId, Date.now())
  if (db.batch) return db.batch(statements.slice(1))
  return atomic(db, statements.slice(1), async () => false)
}

export function splitVersionTransaction(db: NoteApi, statements: any[], original: any) {
  // D1 batch is the normal path. Only an atomic fallback may prove the note still exists.
  if (db.batch) return statements
  return [...statements.slice(0, 2), original, ...statements.slice(2)]
}

export function restoreHistoryStatements(db: NoteApi, id: string, version: number, input: VersionRequest & { expectedVersionCount: number }, now = Date.now()) {
  const prepared = (sql: string) => typeof db.rawPrepare === 'function' ? db.rawPrepare(sql) : db.prepare(sql)
  const boundSnapshot = prepared(`
    INSERT INTO note_versions(note_id,title,content,tags,category_id,note_created_at,updated_at,created_at)
    SELECT id,title,content,tags,COALESCE(category_id,'default'),created_at,updated_at,?
    FROM notes WHERE id=? AND updated_at=? AND ${HISTORY_COUNT}=?
    RETURNING seq AS id
  `).bind(now, id, input.expectedUpdatedAt, input.expectedVersionCount)
  const boundUpdate = prepared(`
    UPDATE notes SET title=?, content=?, tags=?, category_id=?, updated_at=?
    WHERE id=? AND updated_at=? AND ${HISTORY_COUNT} = ?
      AND EXISTS (SELECT 1 FROM note_versions WHERE seq=? AND note_id=notes.id)
  `).bind(input.title, input.content, input.tags, input.category_id, now, id, input.expectedUpdatedAt,
    input.expectedVersionCount + 1, version)
  const prune = prepared(`DELETE FROM note_versions WHERE note_id=? AND seq NOT IN (
    SELECT seq FROM note_versions WHERE note_id=? ORDER BY seq DESC LIMIT 50
  )`).bind(id, id)
  return [boundSnapshot, boundUpdate, prune]
}

export function versionChanged(body: unknown): body is VersionRequest {
  return typeof body === 'object' && body !== null && 'expectedUpdatedAt' in body
}

export async function logNoteChange(c: any, db: any, action: string, note: NoteRecord, details: Record<string, unknown> = {}) {
  const user = c.get('user')
  try {
    await db.prepare(`INSERT INTO logs(id,user_id,action,target_type,target_id,details,ip_address,user_agent,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(nanoid(), user.email || user.userId, action, 'note', note.id, JSON.stringify({ title: note.title, category_id: note.category_id, ...details }),
        c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown', c.req.header('user-agent') || 'unknown', Date.now())
  } catch (error) {
    console.error('Unable to record note history operation:', error)
  }
}

export function ensureWriteResult(results: unknown, position: number): boolean {
  const result = (results as any[])[position]
  const rows = result?.results ?? result
  return Array.isArray(rows) && rows.some((row: any) => row?.id != null)
}

/** Native D1 batch() reports changes under `meta.changes`; test doubles put it on the result. */
export function batchChanges(result: any): number {
  return result?.changes ?? result?.meta?.changes ?? 0
}

export function noteHttpError(c: any, error: unknown) {
  console.error('Note history operation failed:', error)
  const message = error instanceof Error ? error.message : ''
  // A malformed JSON body is a client error, not a server failure.
  if (error instanceof SyntaxError) return c.json({ error: 'BAD_REQUEST' }, 400)
  if (message.includes('SQLITE_TOOBIG')) return c.json({ error: 'NOTE_TOO_LARGE' }, 413)
  if (message.includes('no such table: note_versions')) return c.json({ error: 'HISTORY_MIGRATION_REQUIRED' }, 503)
  return c.json({ error: 'NOTE_OPERATION_FAILED' }, 500)
}

/**
 * D1 batch() reads `.statement`/`.params` from each native D1PreparedStatement and does not accept
 * our convenience wrappers. Rebuild the wrapped statements with `raw.prepare(...).bind(...)`; pass
 * through anything that is already a native D1 statement.
 */
export function toNativeStatements(raw: any, statements: any[]) {
  if (!raw || typeof raw.prepare !== 'function') return statements
  return statements.map((statement) => {
    if (!statement || typeof statement !== 'object' || typeof statement.__sql !== 'string') return statement
    const prepared = raw.prepare(statement.__sql)
    const params = Array.isArray(statement.__params) ? statement.__params : []
    return typeof prepared?.bind === 'function' ? prepared.bind(...params) : prepared
  })
}

export function initNoteOperations(db: any) {
  if (db.init) return db.init()
  db.batch = (statements: any[]) => {
    if (typeof db.raw?.batch === 'function') return db.raw.batch(toNativeStatements(db.raw, statements))
    throw new Error('Atomic operations are not supported by this binding')
  }
  db.exec = (sql: string) => {
    if (typeof db.raw?.exec === 'function') return db.raw.exec(sql)
    throw new Error('Atomic operations are not supported by this binding')
  }
  db.ensureHistory = () => ensureHistorySchema(db)
  db.init = async () => {
    try {
      await db.ensureHistory()
    } catch (error) {
      // Existing installations need a migration; don't take the app or login offline.
      if (typeof error === 'object' && error !== null && String((error as { message?: unknown }).message).includes('0010')) {
        db.requiredVersioned = true
      } else throw error
    }
  }
  return Promise.resolve()
}

export type { VersionRequest }
