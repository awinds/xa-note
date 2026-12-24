-- XA Note 1.1.0: note version history and list query indexes. Safe to run more than once.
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
CREATE INDEX IF NOT EXISTS notes_updated ON notes(updated_at DESC);
CREATE INDEX IF NOT EXISTS notes_category_updated ON notes(category_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS shares_note_created ON shares(note_id, created_at DESC);
CREATE INDEX IF NOT EXISTS trash_deleted ON trash(deleted_at DESC);
