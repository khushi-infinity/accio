import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';

const schema = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('fan','admin'))
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS balls (
    seq INTEGER PRIMARY KEY, innings INTEGER NOT NULL, payload TEXT NOT NULL, commentary TEXT,
    source TEXT CHECK(source IN ('ai', 'local'))
  )`,
  `CREATE TABLE IF NOT EXISTS match_state (
    id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS simulator_schedule (
    id TEXT PRIMARY KEY, due_at INTEGER NOT NULL, last_instance TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS commentary_retries (
    seq INTEGER PRIMARY KEY REFERENCES balls(seq), attempts INTEGER NOT NULL, due_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS fanout (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ball_seq INTEGER REFERENCES balls(seq), payload TEXT,
    CHECK ((ball_seq IS NULL) != (payload IS NULL))
  )`,
  `CREATE TABLE IF NOT EXISTS commentary_claims (
    seq INTEGER PRIMARY KEY REFERENCES balls(seq), owner TEXT NOT NULL, until INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS balls_pending_commentary ON balls(seq) WHERE source IS NULL',
  `CREATE TABLE IF NOT EXISTS request_limits (
    scope TEXT NOT NULL, identity TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY(scope, identity)
  )`,
  'CREATE INDEX IF NOT EXISTS request_limits_window ON request_limits(window)',
  `CREATE TABLE IF NOT EXISTS summaries (
    innings INTEGER PRIMARY KEY, highlights TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS predictions (
    user_id TEXT NOT NULL REFERENCES users(id), innings INTEGER NOT NULL, over INTEGER NOT NULL,
    bucket TEXT NOT NULL CHECK(bucket IN ('0-5','6-10','11+')), points INTEGER,
    PRIMARY KEY(user_id, innings, over)
  )`,
  'CREATE INDEX IF NOT EXISTS predictions_settle ON predictions(innings, over) WHERE points IS NULL',
  `CREATE TABLE IF NOT EXISTS chat (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_attempts (
    user_id TEXT NOT NULL REFERENCES users(id), at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS attempts_time ON chat_attempts(at)',
  'CREATE INDEX IF NOT EXISTS attempts_user ON chat_attempts(user_id, at)'
];

const remoteForeignKeyTriggers = [
  `CREATE TRIGGER IF NOT EXISTS sessions_user_insert BEFORE INSERT ON sessions
    WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS sessions_user_update BEFORE UPDATE OF user_id ON sessions
    WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS commentary_retries_ball_insert BEFORE INSERT ON commentary_retries
    WHEN NOT EXISTS (SELECT 1 FROM balls WHERE seq=NEW.seq)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS commentary_retries_ball_update BEFORE UPDATE OF seq ON commentary_retries
    WHEN NOT EXISTS (SELECT 1 FROM balls WHERE seq=NEW.seq)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS commentary_claims_ball_insert BEFORE INSERT ON commentary_claims
    WHEN NOT EXISTS (SELECT 1 FROM balls WHERE seq=NEW.seq)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS commentary_claims_ball_update BEFORE UPDATE OF seq ON commentary_claims
    WHEN NOT EXISTS (SELECT 1 FROM balls WHERE seq=NEW.seq)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS fanout_ball_insert BEFORE INSERT ON fanout
    WHEN NEW.ball_seq IS NOT NULL AND NOT EXISTS (SELECT 1 FROM balls WHERE seq=NEW.ball_seq)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS fanout_ball_update BEFORE UPDATE OF ball_seq ON fanout
    WHEN NEW.ball_seq IS NOT NULL AND NOT EXISTS (SELECT 1 FROM balls WHERE seq=NEW.ball_seq)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS predictions_user_insert BEFORE INSERT ON predictions
    WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS predictions_user_update BEFORE UPDATE OF user_id ON predictions
    WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS chat_user_insert BEFORE INSERT ON chat
    WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS chat_user_update BEFORE UPDATE OF user_id ON chat
    WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS chat_attempts_user_insert BEFORE INSERT ON chat_attempts
    WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`,
  `CREATE TRIGGER IF NOT EXISTS chat_attempts_user_update BEFORE UPDATE OF user_id ON chat_attempts
    WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
    BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END`
];

function normalizeResult(result) {
  const columns = result.columns ?? [];
  const value = item => typeof item === 'bigint' ? Number(item) : item;
  const rows = (result.rows ?? []).map(row => {
    if (!Array.isArray(row)) return Object.fromEntries(columns.map((column, index) => [
      column, value(Object.hasOwn(row, column) ? row[column] : row[index])
    ]));
    return Object.fromEntries(columns.map((column, index) => [column, value(row[index])]));
  });
  return {
    rows,
    changes: Number(result.rowsAffected ?? result.changes ?? 0),
    lastInsertRowid: result.lastInsertRowid == null ? null : Number(result.lastInsertRowid)
  };
}

function operations(execute) {
  async function all(sql, ...args) {
    return normalizeResult(await execute(sql, args)).rows;
  }
  async function get(sql, ...args) {
    return (await all(sql, ...args))[0];
  }
  async function run(sql, ...args) {
    const result = normalizeResult(await execute(sql, args));
    return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
  }
  return { all, get, run };
}

function createMutex() {
  let tail = Promise.resolve();
  return async work => {
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await work(); }
    finally { release(); }
  };
}

function openLocalStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  db.exec(schema.join(';\n'));
  const lock = createMutex();
  const statements = new Map();
  function statement(sql) {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  }
  function localOperations() {
    return {
      all: async (sql, ...args) => statement(sql).all(...args),
      get: async (sql, ...args) => statement(sql).get(...args),
      run: async (sql, ...args) => statement(sql).run(...args)
    };
  }
  const direct = localOperations();
  return {
    ...Object.fromEntries(['all', 'get', 'run'].map(method => [
      method, (...args) => lock(() => direct[method](...args))
    ])),
    transaction(work, { readOnly = false } = {}) {
      return lock(async () => {
        db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
        try {
          const result = await work(localOperations());
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      });
    },
    close: () => lock(() => db.close())
  };
}

function openLibsqlStore(client) {
  const use = connection => operations((sql, args) => connection.execute({ sql, args }));
  return {
    ...use(client),
    async transaction(work, { readOnly = false } = {}) {
      const transaction = await client.transaction(readOnly ? 'read' : 'write');
      try {
        const result = await work(use(transaction));
        await transaction.commit();
        return result;
      } catch (error) {
        try { await transaction.rollback(); }
        catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'Transaction failed and rollback also failed.');
        }
        throw error;
      } finally {
        await transaction.close();
      }
    },
    close: () => client.close()
  };
}

export async function openStore(path = ':memory:', { url, authToken, client } = {}) {
  if (!url && !authToken && !client) return openLocalStore(path);
  if (!client && (!url || !authToken)) throw new Error('Set both TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.');
  if (!client && !['libsql:', 'https:'].includes(new URL(url).protocol)) {
    throw new Error('TURSO_DATABASE_URL must use the libsql:// or https:// protocol.');
  }

  let ownedClient = client;
  try {
    if (!ownedClient) {
      const { createClient } = await import('@libsql/client');
      ownedClient = createClient({ url, authToken });
    }
    await ownedClient.batch([...schema, ...remoteForeignKeyTriggers], 'write');
    return openLibsqlStore(ownedClient);
  } catch (error) {
    try { await ownedClient?.close?.(); }
    catch (closeError) {
      throw new AggregateError([error, closeError], 'libSQL store initialization failed and the client could not be closed.');
    }
    throw error;
  }
}

export function readBall(row) {
  return { ...JSON.parse(row.payload), commentary: row.commentary, commentarySource: row.source };
}
