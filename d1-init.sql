-- XA Note D1 Database Schema

-- Create settings table
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER
);

-- Create categories table
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER
);

-- Create notes table
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  title TEXT,
  content TEXT,
  tags TEXT,
  category_id TEXT,
  created_at INTEGER,
  updated_at INTEGER
);

-- Create shares table
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  note_id TEXT,
  password TEXT,
  expires_at INTEGER,
  created_at INTEGER
);

-- Create trash table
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

-- Create logs table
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

-- Note version history (v2.0.0; also shipped as migrations/001-note-history.sql for
-- databases created before this file included it). Safe to re-run: IF NOT EXISTS only.
CREATE TABLE IF NOT EXISTS note_versions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT NOT NULL,
  category_id TEXT NOT NULL,
  note_created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS note_versions_note_seq ON note_versions(note_id, seq DESC);

-- List/search ordering indexes.
CREATE INDEX IF NOT EXISTS notes_updated ON notes(updated_at DESC);
CREATE INDEX IF NOT EXISTS notes_category_updated ON notes(category_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS shares_note_created ON shares(note_id, created_at DESC);
CREATE INDEX IF NOT EXISTS trash_deleted ON trash(deleted_at DESC);

-- Server-side login sessions (v2.0.0): id is the SHA-256 hex digest of the session cookie value.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
