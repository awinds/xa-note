// Cloudflare Pages Functions 完整应用实现
import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { nanoid } from 'nanoid'
import {
  HISTORY_LIST, HISTORY_USAGE, NOTE_SUMMARY,
  authorizeNoteRoute, batchChanges, createNoteStatements, ensureWriteResult, initNoteOperations,
  logNoteChange, moveCategoryNotes, noteHttpError, parseVersionRequest,
  restoreHistoryStatements, tagsForUpdate, validRevision, versionChanged
} from './historical-notes.ts'
import { generateCaptcha } from './captcha.ts'

// 版本号与 package.json 保持一致（不使用 JSON import attributes：Cloudflare Pages 构建用的旧版
// wrangler/esbuild 不支持 `import ... with { type: 'json' }` 语法）。
const APP_VERSION = '2.1.0'

// Web Crypto based JWT helpers for Cloudflare Workers
// No hardcoded fallback secret (a known default would let anyone forge an admin token).
// Prefer `JWT_SECRET` from the environment; when it is not set (e.g. a Pages project that only
// configured the D1 binding) a random secret is generated once and persisted in the `settings`
// table so tokens survive restarts and the deployment still works out of the box.
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000
const JWT_SECRET_SETTING = 'auth.jwt_secret'

async function resolveJwtSecret(c: any): Promise<string> {
  const envSecret = c?.env?.JWT_SECRET
  if (typeof envSecret === 'string' && envSecret.length > 0) return envSecret
  const db = c?.get?.('db')
  if (db) {
    try {
      const row = await db.prepare('SELECT value FROM settings WHERE key=?').get(JWT_SECRET_SETTING) as any
      if (row?.value) return String(row.value)
      const bytes = crypto.getRandomValues(new Uint8Array(32))
      const secret = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
      await db.prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run(JWT_SECRET_SETTING, secret, Date.now())
      const saved = await db.prepare('SELECT value FROM settings WHERE key=?').get(JWT_SECRET_SETTING) as any
      if (saved?.value) return String(saved.value)
    } catch {
      // fall through: no usable settings table
    }
  }
  throw new Error('JWT_SECRET is not configured')
}

async function generateToken(payload: any, secret?: string): Promise<string> {
  const header = { alg: 'HS256', typ: 'JWT' }
  if (!secret) throw new Error('JWT_SECRET is not configured')
  const jwtSecret = secret
  const body = { ...payload, iat: Date.now(), exp: Date.now() + TOKEN_TTL_MS }
  const encoder = new TextEncoder()
  const headerB64 = btoa(JSON.stringify(header)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  const payloadB64 = btoa(JSON.stringify(body)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  const data = headerB64 + '.' + payloadB64
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(jwtSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data))
  const signatureB64 = btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  return data + '.' + signatureB64
}

async function verifyToken(token: string, secret?: string): Promise<any> {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [headerB64, payloadB64, signatureB64] = parts
    if (!secret) return null
    const jwtSecret = secret
    const encoder = new TextEncoder()
    const data = headerB64 + '.' + payloadB64
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(jwtSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    )
    const signature = Uint8Array.from(atob(signatureB64.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
    const isValid = await crypto.subtle.verify('HMAC', key, signature, encoder.encode(data))
    if (!isValid) return null
    const payload = JSON.parse(atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/')))
    // Tokens issued before the exp claim existed stay valid until their cookie expires.
    if (typeof payload.exp === 'number' && Date.now() > payload.exp) return null
    return payload
  } catch (error) {
    return null
  }
}

function generateSessionId(): string {
  return nanoid()
}

// Server-side sessions: the cookie carries a random token, the database stores only its SHA-256
// digest, so a leaked database cannot be replayed as a cookie and logout can revoke the session.
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('')
}

async function createSession(db: any, userId: string, ttlMs = TOKEN_TTL_MS): Promise<string> {
  const token = generateSessionId()
  const now = Date.now()
  await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now).catch(() => {})
  await db.prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(await sha256Hex(token), userId, now + ttlMs, now)
  return token
}

async function validateSession(db: any, sessionId: string | undefined): Promise<boolean> {
  if (!sessionId) return false
  try {
    const row = await db.prepare('SELECT expires_at FROM sessions WHERE id=?').get(await sha256Hex(sessionId)) as any
    return !!row && typeof row.expires_at === 'number' && row.expires_at > Date.now()
  } catch {
    // A missing sessions table (database not installed yet) means no valid session.
    return false
  }
}

async function destroySession(db: any, sessionId: string | undefined): Promise<void> {
  if (!sessionId) return
  try { await db.prepare('DELETE FROM sessions WHERE id=?').run(await sha256Hex(sessionId)) } catch { /* already gone */ }
}

// Password hashing using Web Crypto with salt and iterations
async function hashPassword(password: string): Promise<string> {
  const encoder = new TextEncoder()
  
  // Generate a random salt
  const salt = crypto.getRandomValues(new Uint8Array(16))
  
  // Import the password as a key
  const passwordKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  )
  
  // Derive a key using PBKDF2 with 100,000 iterations
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt,
      iterations: 100000,
      hash: 'SHA-256'
    },
    passwordKey,
    256
  )
  
  // Combine salt and hash
  const hashArray = new Uint8Array(derivedBits)
  const combined = new Uint8Array(salt.length + hashArray.length)
  combined.set(salt)
  combined.set(hashArray, salt.length)
  
  // Convert to base64
  return btoa(String.fromCharCode(...combined))
}

// Share passwords are hashed in the same format as the admin password; rows created before
// this change still hold plaintext and are compared as-is (and upgraded on a successful view).
function isPasswordHash(stored: unknown): stored is string {
  return typeof stored === 'string' && stored.length === 64 && /^[A-Za-z0-9+/=]+$/.test(stored)
}

function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const left = encoder.encode(a), right = encoder.encode(b)
  const length = Math.max(left.length, right.length)
  let diff = left.length ^ right.length
  for (let i = 0; i < length; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
  return diff === 0
}

async function comparePassword(password: string, stored: string): Promise<boolean> {
  try {
    const encoder = new TextEncoder()
    
    // Decode the stored hash
    const combined = Uint8Array.from(atob(stored), c => c.charCodeAt(0))
    const salt = combined.slice(0, 16)
    const storedHash = combined.slice(16)
    
    // Import the password as a key
    const passwordKey = await crypto.subtle.importKey(
      'raw',
      encoder.encode(password),
      'PBKDF2',
      false,
      ['deriveBits']
    )
    
    // Derive the same key
    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: salt,
        iterations: 100000,
        hash: 'SHA-256'
      },
      passwordKey,
      256
    )
    
    const hashArray = new Uint8Array(derivedBits)
    
    // Compare hashes
    if (hashArray.length !== storedHash.length) return false
    
    let result = 0
    for (let i = 0; i < hashArray.length; i++) {
      result |= hashArray[i] ^ storedHash[i]
    }
    
    return result === 0
  } catch (error) {
    return false
  }
}

// Define the environment and variables types for Hono
type Bindings = {
  DB?: any
  JWT_SECRET?: string
  TEST_AUTH?: boolean
}

type Variables = {
  db: any
  user?: any
  verifyAuth?: (token: string) => Promise<any>
  verifySession?: (sessionId: string | undefined) => Promise<boolean>
  testAuth?: boolean
}

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

// D1 wrapper helpers
// The wrapper keeps the SQL text and bound values on each statement (`__sql`/`__params`) so that
// `db.batch` can hand native D1PreparedStatements to the real D1 binding (D1 batch() reads
// `.statement`/`.params` and does not accept these convenience wrappers directly).
function dbPrepare(rawDb: any, sql: string, bound: any[] = []) {
  return {
    __sql: sql,
    __params: bound,
    bind(...params: any[]) {
      return dbPrepare(rawDb, sql, [...bound, ...params])
    },
    async get(...params: any[]) {
      const all = [...bound, ...params]
      const stmt = rawDb.prepare(sql)
      const r = all.length > 0 ? await stmt.bind(...all).first() : await stmt.first()
      return r || null
    },
    async all(...params: any[]) {
      const all = [...bound, ...params]
      const stmt = rawDb.prepare(sql)
      const r = all.length > 0 ? await stmt.bind(...all).all() : await stmt.all()
      return r.results || []
    },
    async run(...params: any[]) {
      const all = [...bound, ...params]
      const stmt = rawDb.prepare(sql)
      const r = all.length > 0 ? await stmt.bind(...all).run() : await stmt.run()
      return { changes: r.meta?.changes ?? r.changes ?? 0, lastInsertRowid: r.meta?.last_row_id ?? null, results: r.results }
    }
  }
}

function createDbWrapper(env: Bindings) {
  const raw = env?.DB
  if (!raw) throw new Error('D1 binding not found (env.DB)')
  return {
    prepare(sql: string) {
      return dbPrepare(raw, sql)
    },
    rawPrepare(sql: string) {
      return {
        __sql: sql,
        __params: [] as any[],
        bind(...params: any[]) {
          return {
            __sql: sql,
            __params: params,
            run: () => {
              const statement = raw.prepare(sql)
              return params.length > 0 ? statement.bind(...params).run() : statement.run()
            }
          }
        }
      }
    },
    async isInstalled() {
      try {
        const r = await raw.prepare('SELECT value FROM settings WHERE key = ?').bind('system.installed').first()
        return r?.value === '1'
      } catch (error) {
        // Only a missing schema means that installation has not started.
        if (typeof error === 'object' && error !== null && String((error as { message?: unknown }).message).includes('no such table')) return false
        throw error
      }
    }
  }
}

// 数据库schema
const DATABASE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    title TEXT,
    content TEXT,
    tags TEXT,
    category_id TEXT,
    created_at INTEGER,
    updated_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS shares (
    id TEXT PRIMARY KEY,
    note_id TEXT,
    password TEXT,
    expires_at INTEGER,
    created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS trash (
    id TEXT PRIMARY KEY,
    title TEXT,
    content TEXT,
    tags TEXT,
    category_id TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    deleted_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS logs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    details TEXT,
    ip_address TEXT,
    user_agent TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
`;

// 获取当前环境的基础URL
function getBaseUrl(c: any): { apiUrl: string, frontendUrl: string } {
  const host = c.req.header('host') || new URL(c.req.url).host || 'localhost:9915'
  // Precedence, not truthiness: combining a header with an expression using || turns every request into HTTPS.
  const forwarded = c.req.header('x-forwarded-proto') || c.req.header('cf-visitor')
  const protocol = forwarded ? 'https' : (host.startsWith('localhost:') || host.startsWith('127.0.0.1:') ? 'http' : new URL(c.req.url).protocol.slice(0, -1))
  
  // Cloudflare Pages环境
  const baseUrl = `${protocol}://${host}`
  return {
    apiUrl: baseUrl,
    frontendUrl: baseUrl
  }
}

// 中间件：初始化数据库
app.use('*', async (c, next) => {
  try {
    const db: any = createDbWrapper(c.env)
    c.set('verifyAuth', async (token: string) => verifyToken(token, await resolveJwtSecret(c)))
    c.set('verifySession', (sessionId: string | undefined) => validateSession(db, sessionId))
    if (c.env.TEST_AUTH === true) c.set('testAuth', true)
    db.raw = c.env.DB
    initNoteOperations(db)
    c.set('db', db)
    if (c.req.path.startsWith('/api/') && c.req.path !== '/api/health') await db.init()
  } catch (err) {
    console.error('D1 binding unavailable:', err)
    return c.json({ error: 'D1 binding unavailable' }, 500)
  }
  await next()
})

// 认证中间件
const requireAuth = async (c: any, next: any) => {
  if (c.get('testAuth') === true) { c.set('user', { userId: 'test-admin', email: 'test@example.com', role: 'admin' }); return next() }
  const token = getCookie(c, 'auth_token')
  const sessionId = getCookie(c, 'session_id')
  
  if (!token || !sessionId) {
    return c.json({ error: 'UNAUTHORIZED', reason: 'missing_cookies' }, 401)
  }

  const payload = await verifyToken(token, await resolveJwtSecret(c))
  if (!payload) {
    return c.json({ error: 'UNAUTHORIZED', reason: 'invalid_token' }, 401)
  }

  // The JWT alone is not enough: a revoked/expired session must stop working immediately.
  if (!(await c.get('verifySession')?.(sessionId))) {
    return c.json({ error: 'UNAUTHORIZED', reason: 'invalid_session' }, 401)
  }

  c.set('user', payload)
  await next()
}

// 安装检查中间件
const requireInstallation = async (c: any, next: any) => {
  // 跳过安装相关的API
  if (c.req.path.startsWith('/api/install') || c.req.path === '/api/settings/public') {
    await next()
    return
  }
  
  const db = c.get('db') as any
  const isInstalled = await db.isInstalled()
  if (!isInstalled) {
    return c.json({ error: 'NOT_INSTALLED', redirect: '/install' }, 503)
  }
  await next()
}

// 防止重复安装中间件
const preventReinstall = async (c: any, next: any) => {
  const db = c.get('db') as any
  const isInstalled = await db.isInstalled()
  if (isInstalled) {
    return c.json({ error: 'ALREADY_INSTALLED' }, 400)
  }
  await next()
}

// 健康检查
app.get('/api/health', (c) => {
  return c.json({ 
    status: 'ok', 
    version: APP_VERSION,
    platform: 'cloudflare-pages',
    database: 'd1',
    timestamp: new Date().toISOString()
  })
})

// 安装状态检查
app.get('/api/install/status', async (c) => {
  const db = c.get('db') as any
  try {
    const isInstalled = await db.isInstalled()
    return c.json({ installed: isInstalled })
  } catch (error) {
    return c.json({ installed: false, error: 'Database check failed' })
  }
})

// 日志记录辅助函数
async function logAction(db: any, params: {
  user_id: string
  action: string
  target_type?: string
  target_id?: string
  details?: any
  ip_address?: string
  user_agent?: string
}): Promise<void> {
  try {
    const id = nanoid()
    const created_at = Date.now()
    
    await db.prepare(`
      INSERT INTO logs (id, user_id, action, target_type, target_id, details, ip_address, user_agent, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.user_id,
      params.action,
      params.target_type || null,
      params.target_id || null,
      params.details ? JSON.stringify(params.details) : null,
      params.ip_address || null,
      params.user_agent || null,
      created_at
    )
  } catch (error) {
    console.error('Failed to log action:', error)
  }
}

// 获取日志列表
app.get('/api/logs', requireAuth, async (c) => {
  const db = c.get('db') as any
  
  try {
    const page = parseInt(c.req.query('page') || '1')
    const limit = parseInt(c.req.query('limit') || '50')
    const action = c.req.query('action')
    const targetType = c.req.query('target_type')
    const startDate = c.req.query('start_date')
    const endDate = c.req.query('end_date')
    
    const offset = (page - 1) * limit
    
    let whereClause = 'WHERE 1=1'
    const queryParams: any[] = []
    
    if (action) {
      whereClause += ' AND action = ?'
      queryParams.push(action)
    }
    
    if (targetType) {
      whereClause += ' AND target_type = ?'
      queryParams.push(targetType)
    }
    
    if (startDate) {
      whereClause += ' AND created_at >= ?'
      queryParams.push(parseInt(startDate))
    }
    
    if (endDate) {
      whereClause += ' AND created_at <= ?'
      queryParams.push(parseInt(endDate))
    }
    
    // 获取总数
    const totalResult = await db.prepare(`SELECT COUNT(*) as count FROM logs ${whereClause}`).get(...queryParams) as any
    const total = totalResult?.count || 0
    
    // 获取日志列表
    const logs = await db.prepare(`
      SELECT * FROM logs ${whereClause} 
      ORDER BY created_at DESC 
      LIMIT ? OFFSET ?
    `).all(...queryParams, limit, offset)
    
    // 解析details字段（损坏的历史记录不应让整个日志接口 500）
    const parsedLogs = logs.map((log: any) => {
      let details = null
      if (log.details) { try { details = JSON.parse(log.details) } catch { details = null } }
      return { ...log, details }
    })
    
    return c.json({
      logs: parsedLogs,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit)
    })
  } catch (error) {
    console.error('Error fetching logs:', error)
    return c.json({ error: 'Failed to fetch logs' }, 500)
  }
})

// 清理旧日志
app.delete('/api/logs/cleanup', requireAuth, async (c) => {
  const db = c.get('db') as any
  
  try {
    const { days = 90 } = await c.req.json()
    const cutoffTime = Date.now() - (days * 24 * 60 * 60 * 1000)
    
    const result = await db.prepare('DELETE FROM logs WHERE created_at < ?').run(cutoffTime)
    
    return c.json({ 
      ok: true, 
      deletedCount: result.changes || 0,
      message: `Deleted logs older than ${days} days`
    })
  } catch (error) {
    console.error('Error cleaning up logs:', error)
    return c.json({ error: 'Failed to cleanup logs' }, 500)
  }
})

// 安装接口
app.post('/api/install', preventReinstall, async (c) => {
  const db = c.get('db') as any
  
  try {
    const { siteTitle, adminEmail, adminPassword } = await c.req.json()

    // 验证输入
    if (!siteTitle?.trim()) {
      return c.json({ error: 'Site title is required' }, 400)
    }

    if (!adminEmail?.trim() || !adminEmail.includes('@')) {
      return c.json({ error: 'Valid admin email is required' }, 400)
    }

    if (!adminPassword || adminPassword.length < 6) {
      return c.json({ error: 'Admin password must be at least 6 characters' }, 400)
    }

    // 同一批次创建表、索引和设置；失败时不会留下半安装状态。
    const statements = DATABASE_SCHEMA.split(';').filter(stmt => stmt.trim())
    await db.batch(statements.map((stmt: string) => db.prepare(`${stmt};`)))

    // 生成密码哈希
    const passwordHash = await hashPassword(adminPassword)

    // 设置基本配置
    const settings = [
      ['site.title', siteTitle.trim()],
      ['site.logo', '/logo.png'],
      ['site.favicon', '/favicon.png'],
      ['site.avatar_prefix', 'https://www.gravatar.com/avatar/'],
      ['admin.email', adminEmail.trim()],
      ['admin.password_hash', passwordHash],
      ['login.enable_captcha', '0'],
      ['login.enable_turnstile', '0'],
      ['login.turnstile_site_key', ''],
      ['login.turnstile_secret_key', ''],
      ['login.enable_github', '0'],
      ['github.client_id', ''],
      ['github.client_secret', ''],
      ['lockscreen.enabled', '0'],
      ['lockscreen.password', ''],
      ['webdav.url', ''],
      ['webdav.user', ''],
      ['webdav.password', ''],
      ['upload.max_file_size', '10'],
      ['language', 'zh'],
      ['system.installed', '1']
    ]

    for (const [key, value] of settings) {
      await db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, value, Date.now())
    }

    // 初始化默认分类
    await db.prepare('INSERT OR REPLACE INTO categories (id, name, created_at) VALUES (?, ?, ?)').run('default', '默认', Date.now())

    // 初始化默认笔记
    const noteContent = `# XA Note

XA Note 是一款**轻量级、可完全自托管的个人笔记系统**，由您自行部署和管理，专为注重**隐私、安全与可控性**的用户设计。系统支持 Markdown 编辑、分类管理、标签系统和全文检索，提供流畅的写作体验与清晰的知识结构。

## 🌟 核心优势

### 🔐 完全的数据控制权
- **自托管部署**：所有数据仅存储在您自己的服务器中
- **无第三方依赖**：不依赖任何云服务，确保完全的数据所有权
- **隐私保护**：数据永远不会离开您的控制范围

### 📝 强大的笔记功能
- **Markdown 编辑**：实时预览的 Markdown 编辑器，支持丰富的语法
- **分类管理**：灵活的分类系统，构建清晰的知识结构
- **标签系统**：多维度标签管理，快速定位相关笔记
- **全文检索**：强大的搜索功能，快速找到所需内容
- **数据导出**：笔记可导出为 Markdown 文件，避免数据锁定

### 🛡️ 多层安全保护
- **多种登录方式**：账号密码登录、GitHub OAuth 登录
- **安全验证**：可选图片验证码或 Cloudflare Turnstile 防护
- **锁屏保护**：支持锁屏功能，防止未授权访问
- **访问控制**：适合在个人服务器或私有环境中长期使用
- **操作审计**：完整的日志系统记录所有用户操作，提供安全审计功能

### 🔗 安全分享与备份
- **只读分享**：支持笔记分享，可设置访问密码与过期时间控制
- **WebDAV 备份**：与云存储或私有 NAS 集成，实现数据自动同步
- **长期保存**：多种备份方式确保数据安全

### 🎨 优秀的用户体验
- **响应式设计**：在桌面和移动设备上均可获得良好体验
- **主题切换**：支持深色/浅色主题切换
- **多语言支持**：中英文界面无缝切换
- **键盘快捷键**：提高操作效率
- **系统监控**：内置日志管理系统，支持操作记录查看和过滤

## ⚙️ 配置说明

### 功能配置

系统提供了丰富的配置选项，包括：

- **站点设置**：站点标题、Logo、图标等
- **安全配置**：GitHub OAuth、验证码设置
- **备份配置**：WebDAV 自动备份
- **锁屏设置**：锁屏密码和超时时间
- **日志管理**：操作日志记录、查看和清理设置

所有配置都可以通过 Web 界面进行管理，无需修改配置文件。

## 🚀 部署

### 本地部署
支持 \`npm start\` 直接运行

### Docker部署
支持 \`docker\` 一键部署

### Cloudflare Pages部署
无成本安全可用性高 \`Cloudflare Pages\` 部署

## 🙏 致谢

感谢所有开源项目的贡献者，XA Note 使用了以下优秀的开源项目：

- React - 用户界面库
- TypeScript - 类型安全的 JavaScript
- Vite - 现代化的构建工具
- Hono - 轻量级 Web 框架
- Tailwind CSS - 实用优先的 CSS 框架
- D1 - Cloudflare 分布式数据库

---
**XA Note** - 轻量级自托管笔记系统，您的个人知识管理伙伴 🚀`

    await db.prepare('INSERT OR REPLACE INTO notes (id, title, content, tags, category_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'xa-note-welcome', 'XA Note', noteContent, '', 'default', Date.now(), Date.now()
    )

    // 初始化默认分享
    await db.prepare('INSERT OR REPLACE INTO shares (id, note_id, password, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'xa-note', 'xa-note-welcome', null, null, Date.now()
    )

    return c.json({ success: true, message: 'Installation completed' })
  } catch (error) {
    console.error('Installation error:', error)
    return c.json({ error: 'Installation failed' }, 500)
  }
})

// 登录接口
app.post('/api/login', requireInstallation, async (c) => {
  const db = c.get('db') as any
  
  try {
    const { email, password, captcha, turnstileToken } = await c.req.json()

    if (!email || !password) {
      return c.json({ ok: false, reason: 'missing_credentials' }, 400)
    }

    // 获取验证设置
    const enableCaptcha = await db.prepare('SELECT value FROM settings WHERE key = ?').get('login.enable_captcha') as any
    const enableTurnstile = await db.prepare('SELECT value FROM settings WHERE key = ?').get('login.enable_turnstile') as any
    const turnstileSecretKey = await db.prepare('SELECT value FROM settings WHERE key = ?').get('login.turnstile_secret_key') as any

    // 验证码验证
    if (enableCaptcha?.value === '1') {
      const savedCaptcha = getCookie(c, 'captcha')
      if (!captcha || !savedCaptcha || captcha.toLowerCase() !== savedCaptcha.toLowerCase()) {
        return c.json({ ok: false, error: 'captcha_invalid' }, 400)
      }
      // 清除验证码cookie
      deleteCookie(c, 'captcha', { path: '/' })
    }

    // Turnstile验证
    if (enableTurnstile?.value === '1' && turnstileSecretKey?.value) {
      if (!turnstileToken) {
        return c.json({ ok: false, error: 'turnstile_required' }, 400)
      }

      const turnstileResponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          secret: turnstileSecretKey.value,
          response: turnstileToken,
          remoteip: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown'
        })
      })

      const turnstileResult = await turnstileResponse.json<{ success: boolean }>()
      if (!turnstileResult.success) {
        return c.json({ ok: false, error: 'turnstile_failed' }, 400)
      }
    }

    // 获取管理员信息
    const adminEmail = await db.prepare('SELECT value FROM settings WHERE key = ?').get('admin.email') as any
    const adminPasswordHash = await db.prepare('SELECT value FROM settings WHERE key = ?').get('admin.password_hash') as any

    if (!adminEmail || !adminPasswordHash) {
      return c.json({ ok: false, reason: 'admin_not_configured' }, 500)
    }

    // Verify the email/password credential pair; GitHub's email mismatch is handled in its callback.
    if (email !== adminEmail.value) {
      // 记录失败的登录尝试
      await logAction(db, {
        user_id: 'unknown',
        action: 'login',
        target_type: 'user',
        details: { success: false, reason: 'email_incorrect', email },
        ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
        user_agent: c.req.header('user-agent') || 'unknown'
      })
      // Do not conflate this with the OAuth-only GitHub email mismatch error.
      return c.json({ ok: false, error: 'invalid_credentials' }, 401)
    }

    // 验证密码
    const isValidPassword = await comparePassword(password, adminPasswordHash.value)
    if (!isValidPassword) {
      // 记录失败的登录尝试
      await logAction(db, {
        user_id: adminEmail.value,
        action: 'login',
        target_type: 'user',
        details: { success: false, reason: 'invalid_password' },
        ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
        user_agent: c.req.header('user-agent') || 'unknown'
      })
      return c.json({ ok: false, error: 'invalid_credentials' }, 401)
    }

    // 生成JWT token和服务端会话（session_id 仅存摘要）
    const token = await generateToken({
      userId: 'admin',
      email: adminEmail.value,
      role: 'admin'
    }, await resolveJwtSecret(c))
    const sessionId = await createSession(db, adminEmail.value)

    // 设置cookies - Cloudflare Pages 使用 HTTPS（本地 http 开发时不带 Secure）
    const secureCookies = c.req.url.startsWith('https:')
    setCookie(c, 'auth_token', token, {
      httpOnly: true,
      secure: secureCookies,
      sameSite: 'Lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 7, // 7天
      domain: undefined
    })
    setCookie(c, 'session_id', sessionId, {
      httpOnly: true,
      secure: secureCookies,
      sameSite: 'Lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 7, // 7天
      domain: undefined
    })

    // 记录成功的登录
    await logAction(db, {
      user_id: adminEmail.value,
      action: 'login',
      target_type: 'user',
      details: { success: true, method: 'password' },
      ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
      user_agent: c.req.header('user-agent') || 'unknown'
    })

    return c.json({ ok: true, email: adminEmail.value })
  } catch (error) {
    console.error('Login error:', error)
    return c.json({ ok: false, reason: 'server_error' }, 500)
  }
})

// GitHub OAuth
app.get('/api/auth/github', requireInstallation, async (c) => {
  const db = c.get('db') as any
  try {
    const enableGithub = await db.prepare('SELECT value FROM settings WHERE key = ?').get('login.enable_github') as any
    if (!enableGithub || enableGithub.value !== '1') return c.json({ error: 'GitHub login not enabled' }, 400)
    const clientIdRow = await db.prepare('SELECT value FROM settings WHERE key = ?').get('github.client_id') as any
    const clientSecretRow = await db.prepare('SELECT value FROM settings WHERE key = ?').get('github.client_secret') as any
    if (!clientIdRow?.value || !clientSecretRow?.value) return c.json({ error: 'GitHub OAuth configuration incomplete' }, 500)
    const { apiUrl, frontendUrl } = getBaseUrl(c)
    const redirectUri = `${apiUrl}/api/auth/github/callback`
    const state = nanoid(32)
    // Scope values must be separated with a literal space, not "+" (encodeURIComponent also turns that into %20).
    setCookie(c, 'github_oauth_state', state, { httpOnly: true, sameSite: 'Lax', secure: c.req.url.startsWith('https:'), maxAge: 600, path: '/' })
    setCookie(c, 'github_oauth_frontend', frontendUrl, { httpOnly: true, sameSite: 'Lax', secure: c.req.url.startsWith('https:'), maxAge: 600, path: '/' })
    const authUrl = new URL('https://github.com/login/oauth/authorize')
    authUrl.searchParams.set('client_id', clientIdRow.value)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('scope', 'read:user user:email')
    authUrl.searchParams.set('state', state)
    return c.redirect(authUrl.toString())
  } catch (error) {
    console.error('GitHub OAuth init error:', error)
    return c.json({ error: 'OAuth initialization failed' }, 500)
  }
})

app.get('/api/auth/github/callback', async (c) => {
  const db = c.get('db') as any
  const savedFrontend = getCookie(c, 'github_oauth_frontend')
  let frontendUrl = savedFrontend || getBaseUrl(c).frontendUrl
  try {
    const code = c.req.query('code')
    const state = c.req.query('state')
    const savedState = getCookie(c, 'github_oauth_state')
    if (!code || !state || !savedState || state !== savedState) return c.redirect(`${frontendUrl}/login?error=oauth_failed`)
    deleteCookie(c, 'github_oauth_state'); deleteCookie(c, 'github_oauth_frontend')
    const clientIdRow = await db.prepare('SELECT value FROM settings WHERE key = ?').get('github.client_id') as any
    const clientSecretRow = await db.prepare('SELECT value FROM settings WHERE key = ?').get('github.client_secret') as any
    if (!clientIdRow?.value || !clientSecretRow?.value) return c.redirect(`${frontendUrl}/login?error=oauth_config`)
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientIdRow.value, client_secret: clientSecretRow.value, code, redirect_uri: `${getBaseUrl(c).apiUrl}/api/auth/github/callback` }),
    })
    const tokenData = await tokenResponse.json<{ access_token?: string }>()
    if (!tokenResponse.ok || !tokenData.access_token) return c.redirect(`${frontendUrl}/login?error=oauth_token`)
    const headers = { Authorization: `Bearer ${tokenData.access_token}`, Accept: 'application/vnd.github+json' }
    const userResponse = await fetch('https://api.github.com/user', { headers })
    const userData = await userResponse.json<{ login?: string; email?: string | null }>()
    if (!userResponse.ok || !userData.login) return c.redirect(`${frontendUrl}/login?error=oauth_error`)
    deleteCookie(c, 'github_oauth_frontend')
    // Match against any verified email on the authorized GitHub account, not only the primary address.
    const emailResponse = await fetch('https://api.github.com/user/emails', { headers })
    const emails = await emailResponse.json<{ email?: string; primary?: boolean; verified?: boolean }[]>()
    if (!emailResponse.ok || !Array.isArray(emails)) return c.redirect(`${frontendUrl}/login?error=oauth_error`)
    const allowed = new Set(emails.filter(e => e?.verified === true && typeof e.email === 'string').map(e => e.email!.trim().toLowerCase()))
    const adminEmailRow = await db.prepare('SELECT value FROM settings WHERE key = ?').get('admin.email') as any
    const adminEmail = String(adminEmailRow?.value || '').trim().toLowerCase()
    if (!allowed.size || !adminEmail) return c.redirect(`${frontendUrl}/login?error=email_incorrect`)
    if (!allowed.has(adminEmail)) {
      await logAction(db, {
        user_id: adminEmail,
        action: 'login', target_type: 'user',
        details: { success: false, reason: 'email_incorrect', method: 'github', github_user: userData.login },
        ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown', user_agent: c.req.header('user-agent') || 'unknown',
      }).catch(() => {})
      return c.redirect(`${frontendUrl}/login?error=email_incorrect`)
    }
    const token = await generateToken({ userId: 'admin', email: adminEmailRow.value, role: 'admin' }, await resolveJwtSecret(c))
    const sessionId = await createSession(db, adminEmailRow.value)
    const cookieOptions = { httpOnly: true, secure: c.req.url.startsWith('https:'), sameSite: 'Lax' as const, path: '/', maxAge: 60 * 60 * 24 * 7, domain: undefined }
    setCookie(c, 'auth_token', token, cookieOptions)
    setCookie(c, 'session_id', sessionId, cookieOptions)
    await logAction(db, {
      user_id: adminEmailRow.value, action: 'login', target_type: 'user',
      details: { success: true, method: 'github', github_user: userData.login },
      ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown', user_agent: c.req.header('user-agent') || 'unknown',
    })
    return c.redirect(`${frontendUrl}/`)
  } catch (error) {
    console.error('GitHub OAuth callback error:', error)
    return c.redirect(`${frontendUrl}/login?error=oauth_error`)
  }
})

// 认证检查
app.get('/api/me', requireInstallation, async (c) => {
  const token = getCookie(c, 'auth_token')
  const sessionId = getCookie(c, 'session_id')

  if (!token || !sessionId) {
    return c.json({ loggedIn: false, reason: 'missing_cookies' }, 401)
  }

  const payload = await verifyToken(token, await resolveJwtSecret(c))
  if (!payload) {
    return c.json({ loggedIn: false, reason: 'invalid_token' }, 401)
  }

  if (!(await c.get('verifySession')?.(sessionId))) {
    return c.json({ loggedIn: false, reason: 'invalid_session' }, 401)
  }

  return c.json({
    loggedIn: true,
    email: payload.email,
    role: payload.role
  })
})

// 退出登录
app.post('/api/logout', async (c) => {
  const db = c.get('db') as any
  
  // 获取当前用户信息用于日志记录
  const token = getCookie(c, 'auth_token')
  let userId = 'unknown'
  
  if (token) {
    const payload = await verifyToken(token, await resolveJwtSecret(c))
    if (payload) {
      userId = payload.email || payload.userId || 'admin'
    }
  }
  
  // 撤销服务端会话：即使 JWT 未过期，旧 cookie 也不能再使用
  await destroySession(db, getCookie(c, 'session_id'))

  // 记录登出操作
  await logAction(db, {
    user_id: userId,
    action: 'logout',
    target_type: 'user',
    details: { success: true },
    ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
    user_agent: c.req.header('user-agent') || 'unknown'
  })

  deleteCookie(c, 'auth_token', { path: '/' })
  deleteCookie(c, 'session_id', { path: '/' })
  return c.json({ ok: true })
})

// 获取系统信息（公开：前端登录前用 platform 判断环境；笔记/分类数量仅登录后返回）
app.get('/api/system/info', async (c) => {
  const db = c.get('db') as any
  const info: any = {
    name: 'XA Note',
    version: APP_VERSION,
    platform: 'cloudflare-pages', // 标识为Cloudflare Pages环境
    database: 'd1', // 标识使用D1数据库
    timestamp: new Date().toISOString(),
    databaseSize: 'N/A' // D1不提供文件大小信息
  }
  const token = getCookie(c, 'auth_token')
  const sessionId = getCookie(c, 'session_id')
  const authenticated = !!token && !!sessionId
    && !!(await verifyToken(token, await resolveJwtSecret(c)))
    && !!(await c.get('verifySession')?.(sessionId))
  if (authenticated) {
    try {
      const notesCount = await db.prepare('SELECT COUNT(*) as count FROM notes').get() as any
      const categoriesCount = await db.prepare('SELECT COUNT(*) as count FROM categories').get() as any
      info.notesCount = notesCount?.count || 0
      info.categoriesCount = categoriesCount?.count || 0
    } catch { /* statistics are best-effort */ }
  }
  return c.json(info)
})
// 获取公共设置
app.get('/api/settings/public', async (c) => {
  const db = c.get('db') as any
  
  try {
    const settings = [
      'login.enable_captcha',
      'login.enable_turnstile', 
      'login.turnstile_site_key',
      'login.enable_github',
      'site.title',
      'site.logo',
      'site.favicon',
      'site.avatar_prefix',
      'upload.max_file_size'
    ]
    
    // One query instead of one round-trip per key (this endpoint runs on every page load).
    const rows = await db.prepare(`SELECT key, value FROM settings WHERE key IN (${settings.map(() => '?').join(',')})`).all(...settings) as any[]
    const stored = new Map((rows || []).map((row: any) => [row.key, row.value]))
    const result: any = {}
    for (const key of settings) result[key] = stored.get(key) || getDefaultValue(key)

    return c.json(result)
  } catch (error) {
    return c.json({
      'login.enable_captcha': '0',
      'login.enable_turnstile': '0',
      'login.turnstile_site_key': '',
      'login.enable_github': '0',
      'site.title': 'XA Note',
      'site.logo': '/logo.png',
      'site.favicon': '/favicon.png',
      'site.avatar_prefix': 'https://www.gravatar.com/avatar/',
      'upload.max_file_size': '10'
    })
  }
})

function getDefaultValue(key: string): string {
  const defaults: { [key: string]: string } = {
    'login.enable_captcha': '0',
    'login.enable_turnstile': '0',
    'login.turnstile_site_key': '',
    'login.enable_github': '0',
    'site.title': 'XA Note',
    'site.logo': '/logo.png',
    'site.favicon': '/favicon.png',
    'site.avatar_prefix': 'https://www.gravatar.com/avatar/',
    'upload.max_file_size': '10'
  }
  return defaults[key] || ''
}

// 获取所有设置（需要认证）
app.get('/api/settings', requireAuth, async (c) => {
  const db = c.get('db') as any
  
  try {
    const rows = await db.prepare('SELECT key, value FROM settings').all()
    const result: any = {}
    
    for (const row of rows) {
      result[row.key] = row.value
    }
    
    return c.json(result)
  } catch (error) {
    console.error('Error fetching settings:', error)
    return c.json({ error: 'Failed to fetch settings' }, 500)
  }
})

// 更新设置（需要认证）
app.put('/api/settings', requireAuth, async (c) => {
  const db = c.get('db') as any
  const user = c.get('user')
  const updates = await c.req.json()

  const updatedKeys = Object.keys(updates)

  for (const [key, value] of Object.entries(updates)) {
    if (key === 'admin.password') {
      const hash = await hashPassword(String(value))
      await db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('admin.password_hash', hash, Date.now())
      continue
    }

    await db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, String(value), Date.now())
  }

  // 记录设置更新
  await logAction(db, {
    user_id: user.email || user.userId,
    action: 'update_settings',
    target_type: 'settings',
    details: { updated_keys: updatedKeys },
    ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
    user_agent: c.req.header('user-agent') || 'unknown'
  })

  return c.json({ ok: true })
})

// 更新设置（POST方法，与PUT相同）
app.post('/api/settings', requireAuth, async (c) => {
  const db = c.get('db') as any
  const user = c.get('user')
  const updates = await c.req.json()

  const updatedKeys = Object.keys(updates)

  for (const [key, value] of Object.entries(updates)) {
    if (key === 'admin.password') {
      const hash = await hashPassword(String(value))
      await db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('admin.password_hash', hash, Date.now())
      continue
    }

    await db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, String(value), Date.now())
  }

  // 记录设置更新
  await logAction(db, {
    user_id: user.email || user.userId,
    action: 'update_settings',
    target_type: 'settings',
    details: { updated_keys: updatedKeys },
    ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
    user_agent: c.req.header('user-agent') || 'unknown'
  })

  return c.json({ ok: true })
})

// Categories
app.get('/api/categories', requireAuth, async (c) => {
  const db = c.get('db') as any
  const rows = await db.prepare('SELECT * FROM categories ORDER BY created_at').all()
  return c.json(rows)
})

app.post('/api/categories', requireAuth, async (c) => {
  const db = c.get('db') as any
  const user = c.get('user')
  const { name } = await c.req.json()
  if (!name) return c.json({ error: 'BAD_REQUEST' }, 400)

  const id = nanoid()
  await db.prepare('INSERT INTO categories (id, name, created_at) VALUES (?, ?, ?)').run(id, name, Date.now())

  // 记录分类创建
  await logAction(db, {
    user_id: user.email || user.userId,
    action: 'create_category',
    target_type: 'category',
    target_id: id,
    details: { name },
    ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
    user_agent: c.req.header('user-agent') || 'unknown'
  })

  return c.json({ ok: true, id })
})

app.put('/api/categories/:id', requireAuth, async (c) => {
  const db = c.get('db') as any
  const user = c.get('user')
  const id = c.req.param('id')
  const { name } = await c.req.json()
  
  if (!id || !name) return c.json({ error: 'BAD_REQUEST' }, 400)
  if (id === 'default') return c.json({ error: 'CANNOT_EDIT_DEFAULT' }, 400)

  // 获取旧名称用于日志
  const oldCategory = await db.prepare('SELECT * FROM categories WHERE id=?').get(id) as any

  await db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(name, id)

  // 记录分类更新
  await logAction(db, {
    user_id: user.email || user.userId,
    action: 'update_category',
    target_type: 'category',
    target_id: id,
    details: { old_name: oldCategory?.name, new_name: name },
    ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
    user_agent: c.req.header('user-agent') || 'unknown'
  })

  return c.json({ ok: true })
})

app.delete('/api/categories/:id', requireAuth, async (c) => {
  const db = c.get('db') as any
  const user = c.get('user')
  const id = c.req.param('id')
  if (!id) return c.json({ error: 'BAD_REQUEST' }, 400)
  if (id === 'default') return c.json({ error: 'CANNOT_DELETE_DEFAULT' }, 400)

  // 获取分类信息用于日志
  const category = await db.prepare('SELECT * FROM categories WHERE id=?').get(id) as any

  // 将该分类下的笔记转移到默认分类；保留版本历史并保证同 ID 重建分类不会串版本
  await moveCategoryNotes(db, id)

  // Keep trashed notes available under the default category after the category disappears.
  await db.prepare("UPDATE trash SET category_id='default' WHERE category_id=?").run(id)
  await db.prepare('DELETE FROM categories WHERE id = ?').run(id)

  // 记录分类删除
  if (category) {
    await logAction(db, {
      user_id: user.email || user.userId,
      action: 'delete_category',
      target_type: 'category',
      target_id: id,
      details: { name: category.name },
      ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
      user_agent: c.req.header('user-agent') || 'unknown'
    })
  }

  return c.json({ ok: true })
})

// Notes — list summaries are paginated; full text is fetched by ID.
const PAGE_SIZE = 50
function pageParams(c: any) {
  const limit = Number(c.req.query('limit') ?? PAGE_SIZE)
  const offset = Number(c.req.query('offset') ?? 0)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) return null
  return [limit, offset]
}

app.get('/api/notes', authorizeNoteRoute, async (c) => {
  try {
    const offset = pageParams(c)
    if (!offset) return c.json({ error: 'BAD_PARAMS' }, 400)
    const db = c.get('db') as any
    const category = c.req.query('category')
    const changed = c.req.query('since')
    const tag = c.req.query('tag')
    const direction = c.req.query('dir') === 'asc' ? 'ASC' : 'DESC'
    if (changed !== undefined && (!validRevision(Number(changed)) || c.req.query('since') === '')) return c.json({ error: 'BAD_PARAMS' }, 400)
    const filters: string[] = []
    const params: unknown[] = []
    if (category === '__shared') {
      filters.push('EXISTS (SELECT 1 FROM shares s WHERE s.note_id=notes.id AND (s.expires_at IS NULL OR s.expires_at > ?))')
      params.push(Date.now())
    } else if (category) { filters.push('category_id=?'); params.push(category) }
    if (direction === 'ASC' && changed === undefined) {
      const after = c.req.query('after') ?? '0'
      if (!/^[0-9]+$/.test(after) || Number(after) > Date.now()) return c.json({ error: 'BAD_PARAMS' }, 400)
      filters.push('updated_at>?'); params.push(Number(after))
    }
    if (c.req.query('before') !== undefined) {
      const before = c.req.query('before')
      if (!/^[0-9]+$/.test(before ?? '')) return c.json({ error: 'BAD_PARAMS' }, 400)
      filters.push('updated_at<=?'); params.push(Number(before))
      offset[1] = 0
    }
    if (tag) { filters.push("(',' || tags || ',') LIKE ? ESCAPE '\\'"); params.push(`%,${tag.replace(/[\\%_]/g, '\\$&')},%`) }
    if (changed !== undefined) { filters.push('updated_at > ?'); params.push(Number(changed)) }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : ''
    const rows = await db.prepare(`SELECT ${NOTE_SUMMARY} FROM notes ${where} ORDER BY updated_at ${direction}, id ${direction} LIMIT ? OFFSET ?`).all(...params, ...offset)
    // A short page already proves there is no next page; this avoids a second ordered OFFSET scan.
    return c.json({ notes: rows, hasMore: rows.length === offset[0], nextOffset: offset[1] + rows.length })
  } catch (error) { return noteHttpError(c, error) }
})

app.get('/api/notes/:id', authorizeNoteRoute, async (c) => {
  try {
    const note = await (c.get('db') as any).prepare(`SELECT *, ${HISTORY_USAGE} FROM notes WHERE id=?`).get(c.req.param('id'))
    return note ? c.json(note) : c.json({ error: 'NOT_FOUND' }, 404)
  } catch (error) { return noteHttpError(c, error) }
})

app.post('/api/notes', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const { categoryId } = await c.req.json()
    const noteId = nanoid()
    const now = Date.now()
    const category = categoryId || 'default'
    const created = await db.prepare(`
      INSERT INTO notes (id, title, content, tags, category_id, created_at, updated_at)
      SELECT ?, '', '', '', ?, ?, ? WHERE ? = 'default' OR EXISTS (SELECT 1 FROM categories WHERE id=?)
    `).run(noteId, category, now, now, category, category)
    if (created.changes !== 1) return c.json({ error: 'CATEGORY_NOT_FOUND' }, 404)
    const note = { id: noteId, title: '', content: '', tags: '', category_id: category, created_at: now, updated_at: now, version_count: 0 }
    await logNoteChange(c, db, 'create_note', note)
    return c.json({ ok: true, noteId, note }, 201)
  } catch (error) { return noteHttpError(c, error) }
})

app.put('/api/notes/:id', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const id = c.req.param('id')
    const body = await c.req.json()
    const now = Date.now()
    let tags: string
    let versioned = false
    let input: import('./historical-notes.ts').VersionRequest | undefined
    if (!versionChanged(body)) {
      // Already-open tabs may still send a legacy full note.
      if (!body || typeof body.title !== 'string' || typeof body.content !== 'string' || !Array.isArray(body.tags)) return c.json({ error: 'BAD_REQUEST' }, 400)
      const untouched = await db.prepare(`SELECT *, ${HISTORY_USAGE} FROM notes WHERE id=?`).get(id)
      if (!untouched) return c.json({ error: 'NOT_FOUND' }, 404)
      if (untouched.title === body.title && untouched.content === body.content && tagsForUpdate(body.tags) === untouched.tags && (untouched.category_id || 'default') === (body.category_id || 'default')) return c.json({ ok: true, unchanged: true, note: untouched })
      tags = tagsForUpdate(body.tags)
      const updated = await db.prepare(`UPDATE notes SET title=?,content=?,tags=?,category_id=?,updated_at=? WHERE id=?
    AND ((?='default' OR EXISTS (SELECT 1 FROM categories WHERE id=?)) AND updated_at < ?)`).run(body.title, body.content, tags, body.category_id || 'default', now, id, body.category_id || 'default', body.category_id || 'default', now)
      if (updated.changes !== 1) return c.json({ error: 'NOT_FOUND' }, 404)
      const saved = await db.prepare(`SELECT *, ${HISTORY_USAGE} FROM notes WHERE id=?`).get(id)
      if (!saved || saved.updated_at !== now) return c.json({ error: 'CONFLICT' }, 409)
      await db.prepare(`INSERT INTO note_versions (note_id, title, content, tags, category_id, note_created_at, updated_at, created_at)
        SELECT id, title, content, tags, COALESCE(category_id, 'default'), created_at, updated_at, ?
        FROM notes WHERE id=?`).run(now + 1, id)
      await db.prepare(`DELETE FROM note_versions WHERE note_id=? AND seq NOT IN (
        SELECT seq FROM note_versions WHERE note_id=? ORDER BY seq DESC LIMIT 50
      )`).run(id, id)
      const archived = await db.prepare(`SELECT *, ${HISTORY_USAGE} FROM notes WHERE id=?`).get(id)
      await logNoteChange(c, db, 'update_note', saved, { versioned: false })
      return c.json({ ok: true, unchanged: false, note: archived })
    } else {
      if (!parseVersionRequest(body, true)) return c.json({ error: 'BAD_REQUEST' }, 400)
      const parsed = parseVersionRequest(body, true)!
      input = parsed
      const categoryId = parsed.category_id as string
      tags = tagsForUpdate(parsed.tags as string[])
      versioned = true
      const current = await db.prepare('SELECT id FROM notes WHERE id=?').get(id)
      if (!current) return c.json({ error: 'NOT_FOUND' }, 404)
      if (categoryId !== 'default' && !(await db.prepare('SELECT 1 AS present FROM categories WHERE id=?').get(categoryId))) return c.json({ error: 'CATEGORY_NOT_FOUND' }, 404)
      const statements = createNoteStatements(db, id, { ...parsed, expectedVersionCount: parsed.expectedVersionCount ?? 0, tags }, now)
      const results = await db.batch(statements)
      const noteWritten = batchChanges(results[1]) === 1
      if (!noteWritten) {
        // Duplicate save with no content change is a harmless retry; any other stale revision is a conflict.
        const note = await db.prepare(`SELECT *, ${HISTORY_USAGE} FROM notes WHERE id=?`).get(id)
        if (!note) return c.json({ error: 'NOT_FOUND' }, 404)
        const same = note.title === parsed.title && note.content === parsed.content && note.tags === tags && (note.category_id || 'default') === categoryId
        if (same && note.updated_at === parsed.expectedUpdatedAt && note.version_count === parsed.expectedVersionCount) return c.json({ ok: true, unchanged: true, note })
        return c.json({ error: 'CONFLICT' }, 409)
      }
    }
    const note = await db.prepare(`SELECT *, ${HISTORY_USAGE} FROM notes WHERE id=?`).get(id)
    if (!note) return c.json({ error: 'NOT_FOUND' }, 404)
    await logNoteChange(c, db, 'update_note', note, { versioned })
    return c.json({ ok: true, unchanged: false, note })
  } catch (error) { return noteHttpError(c, error) }
})

app.delete('/api/notes/:id', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const id = c.req.param('id')
    const note = await db.prepare('SELECT * FROM notes WHERE id=?').get(id)
    if (!note) return c.json({ error: 'NOT_FOUND' }, 404)
    // Trash and removal must commit together, otherwise a retry cannot insert the same key.
    await db.batch([
      db.prepare(`INSERT INTO trash (id,title,content,tags,category_id,created_at,updated_at,deleted_at)
        SELECT id,title,content,tags,COALESCE(category_id,'default'),created_at,updated_at,? FROM notes WHERE id=?
        ON CONFLICT(id) DO UPDATE SET deleted_at=excluded.deleted_at`).bind(Date.now(), id),
      db.prepare('DELETE FROM notes WHERE id=?').bind(id),
      db.prepare('DELETE FROM shares WHERE note_id=?').bind(id)
    ])
    await logNoteChange(c, db, 'delete_note', note)
    return c.json({ ok: true })
  } catch (error) { return noteHttpError(c, error) }
})

// Search
app.get('/api/search', authorizeNoteRoute, async (c) => {
  try {
    const offset = pageParams(c)
    if (!offset) return c.json({ error: 'BAD_PARAMS' }, 400)
    const db = c.get('db') as any
    const q = c.req.query('q')?.trim()
    if (!q) return c.json([])
    const searchTerm = `%${q.replace(/[\\%_]/g, '\\$&')}%`
    const rows = await db.prepare(`
      SELECT ${NOTE_SUMMARY} FROM notes
      WHERE title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\'
      ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?
    `).all(searchTerm, searchTerm, searchTerm, ...offset)
    return c.json(rows)
  } catch (error) { return noteHttpError(c, error) }
})

// Share
app.post('/api/share/:id', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const user = c.get('user')
    const id = c.req.param('id')
    if (!id) return c.json({ error: 'BAD_REQUEST' }, 400)
    const body = (await c.req.json()) as { password?: string; expiresAt?: number }
    // Only a finite millisecond timestamp is meaningful; anything else is stored as "never expires".
    if (body?.expiresAt !== undefined && body?.expiresAt !== null && !(typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt) && body.expiresAt > 0)) {
      return c.json({ error: 'BAD_REQUEST' }, 400)
    }
    if (!(await db.prepare('SELECT 1 FROM notes WHERE id=?').get(id))) return c.json({ error: 'NOT_FOUND' }, 404)

    const code = nanoid(8)
    // Store only a salted PBKDF2 hash; an empty password means the share is public.
    const passwordHash = body.password ? await hashPassword(String(body.password)) : null
    await db.prepare(`INSERT INTO shares (id, note_id, password, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(code, id, passwordHash, body.expiresAt ?? null, Date.now())

    // 记录分享创建
    await logAction(db, {
      user_id: user.email || user.userId,
      action: 'create_share',
      target_type: 'share',
      target_id: code,
      details: { note_id: id, has_password: !!body.password, expires_at: body.expiresAt },
      ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
      user_agent: c.req.header('user-agent') || 'unknown'
    })
    return c.json({ code })
  } catch (error) { return noteHttpError(c, error) }
})

app.get('/api/shares', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const noteId = c.req.query('note_id')
    if (!noteId) return c.json({ error: 'BAD_REQUEST' }, 400)
    // Expired shares are invisible everywhere, including the shared-notes counter (__list).
    const shares = await db.prepare(`
      SELECT s.id, s.note_id, s.expires_at, s.created_at, CASE WHEN s.password IS NOT NULL THEN 1 ELSE NULL END AS has_password
      FROM shares s JOIN notes n ON n.id=s.note_id
      WHERE ${noteId === '__list' ? '(s.expires_at IS NULL OR s.expires_at > ?)' : 's.note_id=? AND (s.expires_at IS NULL OR s.expires_at > ?)'}
      ORDER BY s.created_at DESC, s.id DESC ${noteId === '__list' ? 'LIMIT 500' : ''}
    `).all(...(noteId === '__list' ? [Date.now()] : [noteId, Date.now()]))
    // Never expose the password hash; `password` is kept as a truthy marker for the lock icon.
    return c.json(shares.map((share: any) => ({ id: share.id, note_id: share.note_id, expires_at: share.expires_at, created_at: share.created_at, has_password: !!share.has_password, password: share.has_password ? 1 : null })))
  } catch (error) { return noteHttpError(c, error) }
})

app.get('/api/notes/:id/versions', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const note = await db.prepare('SELECT id FROM notes WHERE id=?').get(c.req.param('id'))
    if (!note) return c.json({ error: 'NOT_FOUND' }, 404)
    const versions = await db.prepare(`${HISTORY_LIST} WHERE note_id=? ORDER BY seq DESC LIMIT 50`).all(c.req.param('id'))
    return c.json(versions)
  } catch (error) { return noteHttpError(c, error) }
})

app.get('/api/notes/:id/versions/:version', authorizeNoteRoute, async (c) => {
  try {
    const version = Number(c.req.param('version'))
    if (!validRevision(version) || version === 0 || !/^[0-9]+$/.test(c.req.param('version'))) return c.json({ error: 'BAD_REQUEST' }, 400)
    const row = await (c.get('db') as any).prepare(`SELECT seq AS id, note_id, title, content, tags, category_id, updated_at, created_at FROM note_versions WHERE note_id=? AND seq=?`).get(c.req.param('id'), version)
    return row ? c.json(row) : c.json({ error: 'NOT_FOUND' }, 404)
  } catch (error) { return noteHttpError(c, error) }
})

app.post('/api/notes/:id/versions/:version/restore', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const id = c.req.param('id')
    const version = Number(c.req.param('version'))
    if (!validRevision(version) || version === 0 || !/^[0-9]+$/.test(c.req.param('version'))) return c.json({ error: 'BAD_REQUEST' }, 400)
    const body = await c.req.json()
    if (!parseVersionRequest(body)) return c.json({ error: 'BAD_REQUEST' }, 400)
    const parsed = parseVersionRequest(body)!
    const current = await db.prepare('SELECT id FROM notes WHERE id=?').get(id)
    if (!current) return c.json({ error: 'NOT_FOUND' }, 404)
    const selected = await db.prepare('SELECT title,content,tags,category_id FROM note_versions WHERE seq=? AND note_id=?').get(version, id)
    if (!selected) return c.json({ error: 'NOT_FOUND' }, 404)
    const now = Date.now()
    const statements = restoreHistoryStatements(db, id, version, { ...parsed, ...selected }, now)
    const results = await db.batch(statements)
    if (!ensureWriteResult(results, 0) || batchChanges(results[1]) !== 1) return c.json({ error: 'CONFLICT' }, 409)
    const note = await db.prepare(`SELECT *, ${HISTORY_USAGE} FROM notes WHERE id=?`).get(id)
    if (!note || note.updated_at !== now) return c.json({ error: 'CONFLICT' }, 409)
    await logNoteChange(c, db, 'restore_note_version', note, { restored_from: version })
    return c.json({ ok: true, note })
  } catch (error) { return noteHttpError(c, error) }
})

app.delete('/api/shares/:id', authorizeNoteRoute, async (c) => {
  const db = c.get('db') as any
  const user = c.get('user')
  const id = c.req.param('id')
  if (!id) return c.json({ error: 'BAD_REQUEST' }, 400)

  // 获取分享信息用于日志
  const share = await db.prepare('SELECT * FROM shares WHERE id=?').get(id) as any

  await db.prepare('DELETE FROM shares WHERE id=?').run(id)

  // 记录分享删除
  if (share) {
    await logAction(db, {
      user_id: user.email || user.userId,
      action: 'delete_share',
      target_type: 'share',
      target_id: id,
      details: { note_id: share.note_id },
      ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
      user_agent: c.req.header('user-agent') || 'unknown'
    })
  }

  return c.json({ ok: true })
})

app.post('/api/share/:code/view', async (c) => {
  const db = c.get('db') as any
  const code = c.req.param('code')
  if (!code) return c.json({ error: 'BAD_REQUEST' }, 400)

  const body = (await c.req.json()) as { password?: string }

  const share = await db.prepare('SELECT * FROM shares WHERE id=?').get(code) as any

  if (!share) {
    return c.json({ error: 'NOT_FOUND' }, 404)
  }

  if (share.expires_at && Date.now() > share.expires_at) {
    return c.json({ error: 'EXPIRED' }, 403)
  }

  if (share.password) {
    const input = typeof body?.password === 'string' ? body.password : ''
    const ok = isPasswordHash(share.password)
      ? await comparePassword(input, share.password)
      : timingSafeEqual(input, share.password)
    if (!ok) return c.json({ error: 'PASSWORD_REQUIRED' }, 401)
    // Legacy plaintext rows are upgraded to a hash after a successful view.
    if (!isPasswordHash(share.password)) {
      await db.prepare('UPDATE shares SET password=? WHERE id=?').run(await hashPassword(input), code).catch(() => {})
    }
  }

  const note = await db.prepare('SELECT * FROM notes WHERE id=?').get(share.note_id) as any
  if (!note) return c.json({ error: 'NOT_FOUND' }, 404)

  // 记录分享查看（匿名用户）
  await logAction(db, {
    user_id: 'anonymous',
    action: 'view_share',
    target_type: 'share',
    target_id: code,
    details: { note_id: share.note_id },
    ip_address: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
    user_agent: c.req.header('user-agent') || 'unknown'
  })

  return c.json(note)
})

// Captcha API
app.get('/api/captcha', (c) => {
  // Harder-to-OCR SVG captcha: 5 chars, per-character rotation/skew, noise curves and displacement.
  const { text: captchaText, svg } = generateCaptcha(5)

  // Save to cookie (5 minutes); the login handler compares case-insensitively.
  setCookie(c, 'captcha', captchaText.toLowerCase(), {
    httpOnly: true,
    maxAge: 300,
    path: '/'
  })

  // Do not let any cache serve a stale challenge for a different cookie/session.
  c.header('Cache-Control', 'no-store')
  return c.json({ svg })
})

// GitHub OAuth debug endpoint
// No credential or email exposure in this diagnostic: the browser tab shows it without authentication.
app.get('/api/auth/github/debug', requireInstallation, async (c) => {
  const db = c.get('db') as any
  
  const enableGithub = await db.prepare('SELECT value FROM settings WHERE key = ?').get('login.enable_github') as any
  const clientId = await db.prepare('SELECT value FROM settings WHERE key = ?').get('github.client_id') as any
  const clientSecret = await db.prepare('SELECT value FROM settings WHERE key = ?').get('github.client_secret') as any
  const { apiUrl, frontendUrl } = getBaseUrl(c)
  const redirectUri = `${apiUrl}/api/auth/github/callback`
  
  return c.json({
    enabled: enableGithub?.value === '1',
    hasClientId: !!clientId?.value,
    hasClientSecret: !!clientSecret?.value,
    clientIdPreview: clientId?.value ? clientId.value.substring(0, 8) + '...' : 'not set',
    redirectUri,
    apiUrl,
    frontendUrl,
    environment: 'cloudflare-pages'
  })
})

// Auth cleanup endpoint
app.post('/api/auth/cleanup', async (c) => {
  // Revoke the server-side session as well as clearing the cookies.
  await destroySession(c.get('db'), getCookie(c, 'session_id'))
  // Clear all possible auth cookies
  deleteCookie(c, 'auth_token', { path: '/' })
  deleteCookie(c, 'session_id', { path: '/' })
  deleteCookie(c, 'session', { path: '/' })
  return c.json({ ok: true, message: 'Tokens cleared' })
})

// Trash management APIs
app.get('/api/trash', authorizeNoteRoute, async (c) => {
  try {
    const offset = pageParams(c)
    if (!offset) return c.json({ error: 'BAD_PARAMS' }, 400)
    const rows = await (c.get('db') as any).prepare('SELECT id,title,content,tags,category_id,created_at,updated_at,deleted_at FROM trash ORDER BY deleted_at DESC, id DESC LIMIT ? OFFSET ?').all(...offset)
    return c.json(rows)
  } catch (error) { return noteHttpError(c, error) }
})

app.post('/api/trash/:id/restore', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const id = c.req.param('id')
    if (!id) return c.json({ error: 'BAD_REQUEST' }, 400)
    const trashNote = await db.prepare('SELECT * FROM trash WHERE id=?').get(id) as any
    if (!trashNote) return c.json({ error: 'NOT_FOUND' }, 404)
    // Restore the exact trash snapshot in one batch; no overwrite if the ID already exists.
    const now = Date.now()
    const restored = await db.batch([
      db.prepare(`INSERT INTO notes (id,title,content,tags,category_id,created_at,updated_at)
        SELECT id,title,content,tags,COALESCE((SELECT id FROM categories WHERE id=?),'default'),created_at,?
        FROM trash WHERE id=? AND NOT EXISTS (SELECT 1 FROM notes WHERE id=?)`).bind(trashNote.category_id, now, id, id),
      db.prepare('DELETE FROM trash WHERE id=?').bind(id)
    ])
    if (!restored || batchChanges(restored[0]) !== 1) return c.json({ error: 'ALREADY_EXISTS' }, 409)
    await logNoteChange(c, db, 'restore_note', { ...trashNote, category_id: trashNote.category_id || 'default' })
    return c.json({ ok: true })
  } catch (error) { return noteHttpError(c, error) }
})

app.delete('/api/trash/:id', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const id = c.req.param('id')
    const trashNote = await db.prepare('SELECT * FROM trash WHERE id=?').get(id) as any
    if (!trashNote) return c.json({ error: 'NOT_FOUND' }, 404)
    await db.batch([
      db.prepare('DELETE FROM note_versions WHERE note_id=?').bind(id),
      db.prepare('DELETE FROM trash WHERE id=?').bind(id)
    ])
    await logNoteChange(c, db, 'permanent_delete_note', trashNote)
    return c.json({ ok: true })
  } catch (error) { return noteHttpError(c, error) }
})

app.delete('/api/trash', authorizeNoteRoute, async (c) => {
  try {
    const db = c.get('db') as any
    const results = await db.batch([
      db.prepare('DELETE FROM note_versions WHERE note_id IN (SELECT id FROM trash)'),
      db.prepare('DELETE FROM trash')
    ])
    return c.json({ ok: true, deleted: batchChanges(results[1]) })
  } catch (error) { return noteHttpError(c, error) }
})

// SEO routes
app.get('/sitemap.xml', (c) => {
  // Get current request domain and protocol
  const host = c.req.header('host') || 'localhost:9915'
  const protocol = c.req.header('x-forwarded-proto') || 
                   c.req.header('cf-visitor') ? 'https' : 
                   (host.includes('localhost') ? 'http' : 'https')
  const baseUrl = `${protocol}://${host}`
  
  // Get current date
  const currentDate = new Date().toISOString().split('T')[0]
  
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
    
    <!-- Homepage -->
    <url>
        <loc>${baseUrl}/</loc>
        <lastmod>${currentDate}</lastmod>
        <changefreq>daily</changefreq>
        <priority>1.0</priority>
        <xhtml:link rel="alternate" hreflang="zh-CN" href="${baseUrl}/" />
        <xhtml:link rel="alternate" hreflang="en" href="${baseUrl}/?lang=en" />
    </url>
    
    <!-- Login page -->
    <url>
        <loc>${baseUrl}/login</loc>
        <lastmod>${currentDate}</lastmod>
        <changefreq>monthly</changefreq>
        <priority>0.8</priority>
        <xhtml:link rel="alternate" hreflang="zh-CN" href="${baseUrl}/login" />
        <xhtml:link rel="alternate" hreflang="en" href="${baseUrl}/login?lang=en" />
    </url>
    
    <!-- Features page -->
    <url>
        <loc>${baseUrl}/features</loc>
        <lastmod>${currentDate}</lastmod>
        <changefreq>weekly</changefreq>
        <priority>0.7</priority>
        <xhtml:link rel="alternate" hreflang="zh-CN" href="${baseUrl}/features" />
        <xhtml:link rel="alternate" hreflang="en" href="${baseUrl}/features?lang=en" />
    </url>
    
    <!-- Help page -->
    <url>
        <loc>${baseUrl}/help</loc>
        <lastmod>${currentDate}</lastmod>
        <changefreq>weekly</changefreq>
        <priority>0.6</priority>
        <xhtml:link rel="alternate" hreflang="zh-CN" href="${baseUrl}/help" />
        <xhtml:link rel="alternate" hreflang="en" href="${baseUrl}/help?lang=en" />
    </url>
    
    <!-- Privacy page -->
    <url>
        <loc>${baseUrl}/privacy</loc>
        <lastmod>${currentDate}</lastmod>
        <changefreq>monthly</changefreq>
        <priority>0.5</priority>
        <xhtml:link rel="alternate" hreflang="zh-CN" href="${baseUrl}/privacy" />
        <xhtml:link rel="alternate" hreflang="en" href="${baseUrl}/privacy?lang=en" />
    </url>

    <!-- Copyright page -->
    <url>
        <loc>${baseUrl}/copyright</loc>
        <lastmod>${currentDate}</lastmod>
        <changefreq>monthly</changefreq>
        <priority>0.5</priority>
        <xhtml:link rel="alternate" hreflang="zh-CN" href="${baseUrl}/copyright" />
        <xhtml:link rel="alternate" hreflang="en" href="${baseUrl}/copyright?lang=en" />
    </url>
    
</urlset>`

  return new Response(sitemap, {
    headers: {
      'Content-Type': 'application/xml',
      'Cache-Control': 'public, max-age=3600' // Cache for 1 hour
    }
  })
})

app.get('/robots.txt', (c) => {
  // Get current request domain and protocol
  const host = c.req.header('host') || 'localhost:9915'
  const protocol = c.req.header('x-forwarded-proto') || 
                   c.req.header('cf-visitor') ? 'https' : 
                   (host.includes('localhost') ? 'http' : 'https')
  const baseUrl = `${protocol}://${host}`
  
  const robots = `User-agent: *
Allow: /

# Static resources
Allow: /assets/
Allow: /favicon.png
Allow: /logo.png
Allow: /manifest.json

# Disallowed paths
Disallow: /api/
Disallow: /admin/
Disallow: /data/

# Sitemap
Sitemap: ${baseUrl}/sitemap.xml`

  return new Response(robots, {
    headers: {
      'Content-Type': 'text/plain',
      'Cache-Control': 'public, max-age=86400' // Cache for 24 hours
    }
  })
})

export default app