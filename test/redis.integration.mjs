import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

const match = '/api/matches/demo';
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(read, description, timeout = 3500) {
  const deadline = performance.now() + timeout;
  do {
    const found = await read();
    if (found) return found;
    await wait(10);
  } while (performance.now() < deadline);
  throw new Error(`Timeout waiting for ${description}`);
}

async function startRedis(t) {
  if (process.env.TEST_REDIS_URL) return process.env.TEST_REDIS_URL;
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const child = spawn(process.env.REDIS_SERVER_BIN ?? 'redis-server', [
    '--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (child.exitCode === null && child.pid) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await exit;
    }
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Redis exited with code ${code}`)));
    child.stdout.on('data', data => { if (String(data).includes('Ready to accept connections')) resolve(); });
  });
  return `redis://127.0.0.1:${port}`;
}

async function gateway(t, options) {
  const child = fork(new URL('./fixtures/gateway.mjs', import.meta.url), [], {
    env: { ...process.env, TEST_GATEWAY_OPTIONS: JSON.stringify(options) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc']
  });
  t.after(async () => {
    if (!child.connected) return;
    const exit = once(child, 'exit');
    child.send({ action: 'close' });
    await exit;
  });
  const [{ port }] = await Promise.race([
    once(child, 'message'), once(child, 'exit').then(([code]) => { throw new Error(`Gateway exited: ${code}`); })
  ]);
  const origin = `http://127.0.0.1:${port}`;
  const request = async (path, data, token) => {
    const r = await fetch(origin + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data)
    });
    return { status: r.status, data: await r.json() };
  };
  let id = 0;
  const pending = new Map();
  child.on('message', message => {
    const job = pending.get(message.request);
    if (!job) return;
    pending.delete(message.request);
    if (message.error) job.reject(new Error(message.error));
    else job.resolve(message.ball);
  });
  const deliver = delivery => new Promise((resolve, reject) => {
    const requestId = ++id;
    pending.set(requestId, { resolve, reject });
    child.send({ request: requestId, delivery });
  });
  const crash = async () => {
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
  };
  return { origin, request, deliver, crash };
}

function connect(t, gateway, since) {
  const socket = new WebSocket(gateway.origin.replace('http:', 'ws:') + `/ws?matchId=demo&since=${since}`);
  const events = [];
  let failure;
  socket.on('message', data => events.push(JSON.parse(data)));
  socket.on('error', error => { failure = error; });
  t.after(() => socket.terminate());
  return { socket, events, until: predicate => until(() => {
    if (failure) throw failure;
    return events.find(predicate);
  }, 'WebSocket event') };
}

test('Redis fans out across real gateway processes, writes are atomic and reconnect can move gateways', { timeout: 30000 }, async t => {
  const redisUrl = await startRedis(t);
  const dir = await mkdtemp(join(tmpdir(), 'krikbuzz-redis-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const channel = `krikbuzz:test:${Date.now()}:${process.pid}`;
  const options = {
    dbPath: join(dir, 'shared.sqlite'), redisUrl, redisChannel: channel, pollMs: 30_000,
    adminEmail: 'admin@example.com', adminPassword: 'fixture-admin-42'
  };
  const a = await gateway(t, { ...options, instanceId: 'a' });
  const b = await gateway(t, { ...options, instanceId: 'b' });
  await until(async () => (await a.request('/api/ready')).data.redis && (await b.request('/api/ready')).data.redis, 'both Redis subscribers');
  const sa = connect(t, a, 0);
  const sb = connect(t, b, 0);
  assert.equal((await sa.until(event => event.type === 'ready')).instanceId, 'a');
  assert.equal((await sb.until(event => event.type === 'ready')).instanceId, 'b');

  const fan = (await a.request('/api/auth/signup', { name: 'Priya', email: 'priya@example.com', password: 'a-long-fan-password' })).data.token;
  assert.equal((await b.request('/api/auth/me', undefined, fan)).data.user.role, 'fan');
  assert.equal((await b.request(`${match}/simulate`, {}, fan)).status, 403);
  const admin = (await a.request('/api/auth/login', { email: 'admin@example.com', password: 'fixture-admin-42' })).data.token;

  const ballot = { innings: 1, over: 1, bucket: '6-10' };
  const votes = await Promise.all([a.request(`${match}/predictions`, ballot, fan), b.request(`${match}/predictions`, ballot, fan)]);
  assert.deepEqual(votes.map(vote => vote.status).sort(), [201, 409]);
  const first = await b.request(`${match}/simulate`, {}, admin);
  assert.equal(first.status, 200);
  assert.equal(first.data.ball.seq, 1);
  const late = (await b.request('/api/auth/signup', { name: 'Late', email: 'late@example.com', password: 'late-fan-password' })).data.token;
  assert.equal((await a.request(`${match}/predictions`, ballot, late)).status, 409);

  const before = performance.now();
  const writes = await Promise.all(Array.from({ length: 11 }, (_, index) => (index % 2 ? a : b).deliver({ batRuns: 1 })));
  assert.deepEqual(writes.map(ball => ball.seq).sort((x, y) => x - y), Array.from({ length: 11 }, (_, index) => index + 2));
  await Promise.all([sa, sb].map(client => client.until(event => event.type === 'ball' && event.seq === 12)));
  const elapsed = performance.now() - before;
  assert.ok(elapsed < 1000);
  t.diagnostic(`Two-process Redis fan-out for concurrent writes reached both gateways in ${elapsed.toFixed(1)} ms (DB polling set to 30 seconds)`);
  for (const client of [sa, sb]) assert.deepEqual(client.events.filter(event => event.type === 'ball').map(event => event.seq), Array.from({ length: 12 }, (_, index) => index + 1));
  const board = await sa.until(event => event.type === 'leaderboard');
  assert.equal(board.leaderboard.length, 1);
  assert.equal(board.leaderboard[0].points, 10);

  const messages = await Promise.all(Array.from({ length: 6 }, (_, index) => (index % 2 ? a : b).request(`${match}/chat`, { text: `Great match ${index}` }, fan)));
  assert.deepEqual(messages.map(result => result.status).sort(), [201, 201, 201, 201, 201, 429]);
  const lastChat = Math.max(...messages.filter(message => message.status === 201).map(message => message.data.message.id));
  await Promise.all([sa, sb].map(client => client.until(event => event.type === 'chat' && event.message.id === lastChat)));

  sa.socket.close();
  const burst = Array.from({ length: 132 }, () => a.deliver({ batRuns: 0 }));
  await Promise.all(burst);
  const resumed = connect(t, b, 12);
  const ready = await resumed.until(event => event.type === 'ready');
  assert.equal(ready.seq, 144);
  await a.deliver({ batRuns: 4 });
  await resumed.until(event => event.type === 'ball' && event.seq === 145);
  assert.deepEqual(resumed.events.filter(event => event.type === 'ball').map(event => event.seq), Array.from({ length: 133 }, (_, index) => index + 13));
  assert.equal(resumed.events[resumed.events.indexOf(ready) - 1].seq, 144);
  assert.equal(resumed.events[resumed.events.indexOf(ready) + 1].seq, 145);
  const metrics = await (await fetch(b.origin + '/metrics')).text();
  assert.match(metrics, /krikbuzz_redis_notifications_total [1-9]/);
  assert.match(metrics, /krikbuzz_ws_replayed_balls_total 132/);
  assert.match(metrics, /krikbuzz_ws_dispatch_lag_ms_bucket/);
});

test('gateways can recover committed events even when Redis is unavailable', { timeout: 12000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'krikbuzz-poll-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { dbPath: join(dir, 'shared.sqlite'), redisUrl: 'redis://127.0.0.1:1', pollMs: 100 };
  const a = await gateway(t, { ...options, instanceId: 'a' });
  const b = await gateway(t, { ...options, instanceId: 'b' });
  const viewer = connect(t, b, 0);
  await viewer.until(event => event.type === 'ready');
  const before = performance.now();
  await a.deliver({ batRuns: 4 });
  await viewer.until(event => event.type === 'ball' && event.seq === 1);
  assert.ok(performance.now() - before < 1000);
  assert.equal((await b.request('/api/ready')).data.redis, false);
  assert.equal((await b.request(`${match}/balls?since=0`)).data.balls[0].score.runs, 4);
});

test('model service is off the ball path, shared claims suppress duplicate work, and moderation closes safely', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'krikbuzz-provider-test-'));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let commentaryCalls = 0;
  let askCalls = 0;
  const model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const input = JSON.parse(body.messages[1].content);
    let answer;
    if (typeof input.text === 'string') {
      answer = input.text.includes('stinks') ? 'BLOCK' : input.text.includes('provider failure fixture') ? 'UNKNOWN' : 'ALLOW';
    } else if (input.data?.mark) {
      commentaryCalls++;
      await gate;
      answer = '1';
    } else {
      askCalls++;
      answer = '0';
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(async () => {
    release();
    await new Promise(resolve => model.close(resolve));
  });
  const options = { dbPath: join(dir, 'shared.sqlite'), providerUrl: `http://127.0.0.1:${model.address().port}`, pollMs: 50 };
  const a = await gateway(t, { ...options, instanceId: 'a' });
  const b = await gateway(t, { ...options, instanceId: 'b' });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const viewer = connect(t, b, 0);
  await viewer.until(event => event.type === 'ready');
  await a.deliver({ batRuns: 4 });
  const ball = await viewer.until(event => event.type === 'ball');
  assert.equal(ball.commentarySource, null);
  await until(() => commentaryCalls === 1, 'model call');
  await wait(575);
  assert.equal(commentaryCalls, 1);
  assert.ok(!viewer.events.some(event => event.type === 'commentary'));
  release();
  const enriched = await viewer.until(event => event.type === 'commentary');
  assert.equal(enriched.commentarySource, 'ai');
  assert.equal((await a.request(`${match}/balls?since=0`)).data.balls[0].commentary, enriched.commentary);
  assert.match((await b.request(`${match}/ask`, { question: 'Who is the top scorer?' })).data.answer, /Rohit Sharma.*4 runs/);
  assert.match((await a.request(`${match}/ask`, { question: 'What is the pitch bounce average?' })).data.answer, /can’t answer/);
  assert.equal(askCalls, 1);
  const fan = (await a.request('/api/auth/signup', { name: 'Fan', email: 'fan@example.com', password: 'a-long-fan-password' })).data.token;
  assert.equal((await b.request(`${match}/chat`, { text: 'Your team stinks badly' }, fan)).status, 422);
  assert.equal((await a.request(`${match}/chat`, { text: 'provider failure fixture' }, fan)).status, 503);
  assert.equal((await b.request(`${match}/chat`, { text: 'Great cricket' }, fan)).status, 201);
  assert.equal((await viewer.until(event => event.type === 'chat')).message.text, 'Great cricket');
});


test('either gateway advances the shared simulator without duplicates after an abrupt exit', { timeout: 15000 }, async t => {
  const redisUrl = await startRedis(t);
  const dir = await mkdtemp(join(tmpdir(), 'krikbuzz-simulator-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const intervalMs = 230;
  const options = {
    dbPath: join(dir, 'shared.sqlite'), intervalMs, redisUrl,
    redisChannel: `krikbuzz:simulator:${Date.now()}:${process.pid}`
  };
  const a = await gateway(t, { ...options, instanceId: 'a' });
  await until(async () => (await a.request('/api/ready')).data.seq >= 2, 'initial auto deliveries');
  const b = await gateway(t, { ...options, instanceId: 'b' });
  const viewer = connect(t, b, 0);
  await viewer.until(event => event.type === 'ball' && event.seq === 5);
  await a.crash();
  const baseline = (await b.request('/api/ready')).data.seq;
  await viewer.until(event => event.type === 'ball' && event.seq === baseline + 4);
  const status = (await b.request('/api/ready')).data;
  assert.equal(status.simulator.lastInstance, 'b');
  const balls = (await b.request(`${match}/balls?since=0`)).data.balls;
  assert.deepEqual(balls.map(ball => ball.seq), Array.from({ length: balls.length }, (_, index) => index + 1));
  assert.ok(balls.slice(1).every((ball, index) => ball.at - balls[index].at >= intervalMs), 'overlapping gateways did not double-produce');
  const gap = balls[baseline].at - balls[baseline - 1].at;
  assert.ok(gap < 1000, `same-host failover interval was ${gap} ms`);
  t.diagnostic(`Simulation continued after killing one gateway: ${gap} ms between adjacent deliveries at failover`);
});
