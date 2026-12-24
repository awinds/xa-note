// Explicit local testing-account reset. Only writes the local state directory passed by --state-dir.
// docker run --rm --user root --entrypoint node -v xa-note-test-d1:/app/.wrangler/state xa-note:2.0.0 \
//   scripts/reset-local-admin.mjs --state-dir /app/.wrangler/state --email test@example.com --password 'your-test-password'
import { randomBytes, pbkdf2 } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function resetLocalAdmin({ stateDir, email, password }) {
  if (!email || typeof email !== 'string' || !email.includes('@') || !password || password.length < 8) {
    throw new Error('请提供有效测试邮箱和至少 8 位密码');
  }
  const directory = path.join(stateDir, 'v3', 'd1', 'miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter(file => file.endsWith('.sqlite') && file !== 'metadata.sqlite');
  if (files.length !== 1) throw new Error('请指定独立的本地测试卷并确保里面有唯一的 D1 数据库');
  const db = new DatabaseSync(path.join(directory, files[0]));
  if (db.prepare('SELECT value FROM settings WHERE key=?').get('system.installed')?.value !== '1') {
    db.close(); throw new Error('未安装的数据库请直接打开 /install，不需要重置');
  }
  // Match hashPassword in functions/server/app.ts: base64(16-byte salt + 32-byte PBKDF2-SHA256).
  const salt = randomBytes(16);
  const hash = await new Promise((resolve, reject) => pbkdf2(password, salt, 100000, 32, 'sha256', (error, key) => error ? reject(error) : resolve(Buffer.concat([salt, key]).toString('base64'))));
  // Only replace the admin identity. Existing notes and settings remain; don't emit the password.
  const update = db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at');
  update.run('admin.email', email.trim().toLowerCase(), Date.now());
  update.run('admin.password_hash', hash, Date.now());
  db.close();
  return email.trim().toLowerCase();
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const value = flag => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : undefined; };
  const stateDir = value('--state-dir') || process.env.XA_LOCAL_STATE;
  if (!stateDir) { console.error('必须用 --state-dir 或 XA_LOCAL_STATE 指定测试库状态目录'); process.exitCode = 1; }
  else resetLocalAdmin({ email: value('--email'), password: value('--password'), stateDir })
    .then(email => console.log(`本地测试账号已更新：${email}（密码为本次输入值）`))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
