import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { createApp } from '../src/server.js';
import { openStore } from '../src/store.js';

class MockLibsqlClient {
  #db;
  #tail = Promise.resolve();
  #beforeExecute;
  #afterTransactionClose;
  transactions = [];

  constructor(db = new DatabaseSync(':memory:'), { beforeExecute, afterTransactionClose } = {}) {
    this.#db = db;
    this.#beforeExecute = beforeExecute;
    this.#afterTransactionClose = afterTransactionClose;
  }

  async #acquire() {
    const previous = this.#tail;
    let release;
    this.#tail = new Promise(resolve => { release = resolve; });
    await previous;
    return release;
  }

  #execute(statement) {
    const { sql, args = [] } = typeof statement === 'string' ? { sql: statement } : statement;
    const query = this.#db.prepare(sql);
    if (/^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = query.all(...args);
      return { columns: rows.length ? Object.keys(rows[0]) : [], rows, rowsAffected: 0 };
    }
    const result = query.run(...args);
    return { columns: [], rows: [], rowsAffected: result.changes, lastInsertRowid: result.lastInsertRowid };
  }

  async execute(statement) {
    await this.#beforeExecute?.(typeof statement === 'string' ? statement : statement.sql);
    const release = await this.#acquire();
    try { return this.#execute(statement); }
    finally { release(); }
  }

  async batch(statements, mode) {
    const release = await this.#acquire();
    const record = { mode, statements: [] };
    this.transactions.push(record);
    this.#db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      for (const statement of statements) {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        record.statements.push(sql);
        this.#execute(statement);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    } finally {
      release();
    }
  }

  async transaction(mode) {
    const release = await this.#acquire();
    const record = { mode, statements: [] };
    this.transactions.push(record);
    this.#db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    let finished = false;
    return {
      execute: async statement => {
        record.statements.push(statement.sql);
        return this.#execute(statement);
      },
      commit: async () => {
        this.#db.exec('COMMIT');
        finished = true;
      },
      rollback: async () => {
        this.#db.exec('ROLLBACK');
        finished = true;
      },
      close: async () => {
        if (!finished) this.#db.exec('ROLLBACK');
        release();
        await this.#afterTransactionClose?.(mode, record);
      }
    };
  }

  async close() {}
}

test('libSQL adapter uses write transactions for atomic event and match updates', async t => {
  const database = new DatabaseSync(':memory:');
  const client = new MockLibsqlClient(database);
  let app = await createApp({ seed: false, intervalMs: 0, libsqlClient: client });
  t.after(async () => {
    await app?.close();
    database.close();
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');

  const balls = await Promise.all(Array.from({ length: 8 }, () => app.deliver({ batRuns: 1 })));
  assert.deepEqual(balls.map(ball => ball.seq).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);

  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const response = await fetch(`${origin}/api/matches/demo/balls?since=0`);
  assert.deepEqual((await response.json()).balls.map(ball => ball.seq), [1, 2, 3, 4, 5, 6, 7, 8]);

  const delivery = client.transactions.find(({ statements }) =>
    statements.some(sql => sql.startsWith('INSERT INTO balls')) &&
    statements.some(sql => sql.startsWith('INSERT INTO match_state')) &&
    statements.some(sql => sql.startsWith('INSERT INTO fanout')));
  assert.equal(delivery.mode, 'write');

  await app.close();
  app = await createApp({ seed: true, intervalMs: 0, libsqlClient: new MockLibsqlClient(database) });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const reopened = await fetch(`http://127.0.0.1:${app.server.address().port}/api/matches`);
  assert.equal((await reopened.json()).matches[0].seq, 8);
});

test('WebSocket replay buffers handoff events, filters replay duplicates, and preserves order', async t => {
  let pauseReplay = true;
  let pauseSnapshot = true;
  let releaseReplay;
  let releaseSnapshot;
  const replayGate = new Promise(resolve => { releaseReplay = resolve; });
  const snapshotGate = new Promise(resolve => { releaseSnapshot = resolve; });
  let replayPaused;
  let snapshotPaused;
  const replayWait = new Promise(resolve => { replayPaused = resolve; });
  const snapshotWait = new Promise(resolve => { snapshotPaused = resolve; });
  const database = new DatabaseSync(':memory:');
  const client = new MockLibsqlClient(database, {
    beforeExecute: async sql => {
      if (!pauseReplay || !sql.startsWith('SELECT * FROM balls WHERE seq>?')) return;
      pauseReplay = false;
      replayPaused();
      await replayGate;
    },
    afterTransactionClose: async (mode, record) => {
      if (!pauseSnapshot || mode !== 'read' ||
          !record.statements.some(sql => sql.includes('SELECT seq,state FROM match_state'))) return;
      pauseSnapshot = false;
      snapshotPaused();
      await snapshotGate;
    }
  });
  const app = await createApp({ seed: false, intervalMs: 0, libsqlClient: client });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=0`);
  const events = [];
  socket.on('message', bytes => events.push(JSON.parse(bytes)));
  socket.on('error', () => {});
  t.after(async () => {
    releaseReplay();
    releaseSnapshot();
    socket.terminate();
    await app.close();
    database.close();
  });

  await replayWait;
  await app.deliver({ batRuns: 1 });
  releaseReplay();
  await snapshotWait;
  await app.deliver({ batRuns: 2 });
  await app.deliver({ batRuns: 3 });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const dispatchDeadline = Date.now() + 1500;
  let dispatched = false;
  while (!dispatched && Date.now() < dispatchDeadline) {
    const metrics = await (await fetch(`${origin}/metrics`)).text();
    dispatched = /^krikbuzz_fanout_pending 0$/m.test(metrics);
    if (!dispatched) await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(dispatched, 'fan-out must dispatch the queued events before the ready snapshot is released');
  releaseSnapshot();

  const deadline = Date.now() + 1500;
  while (!events.some(event => event.type === 'ball' && event.seq === 3) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.deepEqual(events.map(event => event.type === 'ball' ? `ball:${event.seq}` : `ready:${event.seq}`),
    ['ball:1', 'ready:1', 'ball:2', 'ball:3']);
});

test('WebSocket replay terminates when pending fan-out exceeds its bound', async t => {
  let releaseReplay;
  const replayGate = new Promise(resolve => { releaseReplay = resolve; });
  let replayPaused;
  const replayWait = new Promise(resolve => { replayPaused = resolve; });
  let pauseReplay = true;
  const database = new DatabaseSync(':memory:');
  const client = new MockLibsqlClient(database, {
    beforeExecute: async sql => {
      if (!pauseReplay || !sql.startsWith('SELECT * FROM balls WHERE seq>?')) return;
      pauseReplay = false;
      replayPaused();
      await replayGate;
    }
  });
  const app = await createApp({ seed: false, intervalMs: 0, libsqlClient: client });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=0`);
  const events = [];
  socket.on('message', bytes => events.push(JSON.parse(bytes)));
  socket.on('error', () => {});
  const socketClosed = once(socket, 'close');
  t.after(async () => {
    releaseReplay();
    socket.terminate();
    await app.close();
    database.close();
  });

  await replayWait;
  for (let index = 0; index < 129; index++) await app.deliver({ batRuns: 1 });
  const [closeCode] = await socketClosed;
  assert.notEqual(closeCode, 1000);
  assert.deepEqual(events, []);
  releaseReplay();
});

test('libSQL adapter rolls back failed write transactions and retains read mode', async t => {
  const client = new MockLibsqlClient();
  const store = await openStore(':memory:', { client });
  t.after(() => store.close());

  await assert.rejects(store.transaction(async tx => {
    await tx.run('INSERT INTO users VALUES (?,?,?,?,?)', 'id', 'rollback@example.com', 'Rollback', 'hash', 'fan');
    throw new Error('abort transaction');
  }), /abort transaction/);
  assert.equal(await store.get('SELECT id FROM users WHERE id=?', 'id'), undefined);
  await assert.rejects(
    store.run('INSERT INTO sessions VALUES (?,?,?)', 'token', 'missing-user', 1),
    /FOREIGN KEY constraint failed/
  );

  assert.equal(await store.transaction(async tx => (await tx.get('SELECT COUNT(*) AS count FROM users')).count, { readOnly: true }), 0);
  assert.ok(client.transactions.some(transaction => transaction.mode === 'read'));
});

test('libSQL automatic simulator claim and ball commit share one write transaction', async t => {
  const client = new MockLibsqlClient();
  const app = await createApp({ seed: false, intervalMs: 25, libsqlClient: client });
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');

  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const deadline = Date.now() + 1000;
  let seq = 0;
  while (!seq && Date.now() < deadline) {
    const response = await fetch(`${origin}/api/matches`);
    seq = (await response.json()).matches[0].seq;
    if (!seq) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(seq > 0, 'the simulator should advance on the remote store');

  assert.ok(client.transactions.some(({ mode, statements }) =>
    mode === 'write' &&
    statements.some(sql => sql.startsWith('UPDATE simulator_schedule')) &&
    statements.some(sql => sql.startsWith('INSERT INTO balls')) &&
    statements.some(sql => sql.startsWith('INSERT INTO match_state')) &&
    statements.some(sql => sql.startsWith('INSERT INTO fanout'))));
});

test('Render startup refuses to use ephemeral local SQLite', () => {
  const result = spawnSync(process.execPath, ['src/server.js'], {
    encoding: 'utf8',
    env: { RENDER: 'true' }
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Render uses an ephemeral filesystem/);
});
