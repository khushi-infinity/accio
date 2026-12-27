import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('fan','admin'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS balls (
      seq INTEGER PRIMARY KEY, innings INTEGER NOT NULL, payload TEXT NOT NULL, commentary TEXT,
      source TEXT CHECK(source IN ('ai', 'local'))
    );
    CREATE TABLE IF NOT EXISTS match_state (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS simulator_schedule (
      id TEXT PRIMARY KEY, due_at INTEGER NOT NULL, last_instance TEXT
    );
    CREATE TABLE IF NOT EXISTS commentary_retries (
      seq INTEGER PRIMARY KEY REFERENCES balls(seq), attempts INTEGER NOT NULL, due_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fanout (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ball_seq INTEGER REFERENCES balls(seq), payload TEXT,
      CHECK ((ball_seq IS NULL) != (payload IS NULL))
    );
    CREATE TABLE IF NOT EXISTS commentary_claims (
      seq INTEGER PRIMARY KEY REFERENCES balls(seq), owner TEXT NOT NULL, until INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS balls_pending_commentary ON balls(seq) WHERE source IS NULL;
    CREATE TABLE IF NOT EXISTS request_limits (
      scope TEXT NOT NULL, identity TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(scope, identity)
    );
    CREATE INDEX IF NOT EXISTS request_limits_window ON request_limits(window);
    CREATE TABLE IF NOT EXISTS summaries (
      innings INTEGER PRIMARY KEY, highlights TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS predictions (
      user_id TEXT NOT NULL REFERENCES users(id), innings INTEGER NOT NULL, over INTEGER NOT NULL,
      bucket TEXT NOT NULL CHECK(bucket IN ('0-5','6-10','11+')), points INTEGER,
      PRIMARY KEY(user_id, innings, over)
    );
    CREATE INDEX IF NOT EXISTS predictions_settle ON predictions(innings, over) WHERE points IS NULL;
    CREATE TABLE IF NOT EXISTS chat (
      id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_attempts (
      user_id TEXT NOT NULL REFERENCES users(id), at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS attempts_time ON chat_attempts(at);
    CREATE INDEX IF NOT EXISTS attempts_user ON chat_attempts(user_id, at);
  `);
  const statements = new Map();
  function statement(sql) {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  }
  return {
    get: (sql, ...params) => statement(sql).get(...params),
    all: (sql, ...params) => statement(sql).all(...params),
    run: (sql, ...params) => statement(sql).run(...params),
    transaction(work, { readOnly = false } = {}) {
      db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close()
  };
}

export function readBall(row) {
  return { ...JSON.parse(row.payload), commentary: row.commentary, commentarySource: row.source };
}
