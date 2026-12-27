import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { WebSocket } from 'ws';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const integer = (name, fallback, min, max) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
};
const origins = process.argv.slice(2).map(value => new URL(value).origin);
if (!origins.length) throw new Error('Usage: npm run test:load -- https://your-reviewed-demo.example');
const clients = integer('LOAD_CLIENTS', 50, 2, 1000);
const deliveries = integer('LOAD_BALLS', 12, 1, 100);
const requiredInstances = integer('LOAD_INSTANCES', 2, 1, clients);
const budget = 1000;
const deadlineMs = Math.max(30_000, (deliveries + 10) * 3500);

async function until(read, what, timeout = deadlineMs) {
  const end = performance.now() + timeout;
  do {
    const data = read();
    if (data) return data;
    await delay(20);
  } while (performance.now() < end);
  throw new Error(`Timed out waiting for ${what}`);
}

async function clock(url) {
  let best = null;
  for (let index = 0; index < 5; index++) {
    const sent = Date.now();
    const response = await fetch(`${url}/api/ready`, { signal: AbortSignal.timeout(5000), cache: 'no-store' });
    if (!response.ok) throw new Error(`Readiness check failed on ${url}: HTTP ${response.status}`);
    const data = await response.json();
    const received = Date.now();
    assert.ok(Number.isSafeInteger(data.seq) && Number.isSafeInteger(data.now), `Invalid clock response from ${url}`);
    const sample = { seq: data.seq, rtt: received - sent, upperOffset: data.now - sent };
    if (!best || sample.rtt < best.rtt) best = sample;
  }
  return best;
}

const active = new Set();
function fan(url, since, label) {
  const wsUrl = new URL('/ws', url);
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  wsUrl.search = new URLSearchParams({ matchId: 'demo', since: String(since) }).toString();
  const socket = new WebSocket(wsUrl, { handshakeTimeout: 7000 });
  active.add(socket);
  const received = new Map();
  let cursor = since;
  let ready = null;
  let instanceId;
  let error;

  socket.on('upgrade', response => { instanceId = response.headers['x-krikbuzz-instance']; });
  socket.on('close', code => {
    active.delete(socket);
    if (code !== 1000) error ??= new Error(`${label} closed unexpectedly (${code})`);
  });
  socket.on('error', value => { error ??= value; });
  socket.on('message', bytes => {
    // Timestamp before parsing to include transport and queueing without JSON parse overhead.
    const at = Date.now();
    try {
      const event = JSON.parse(bytes);
      if (event.type === 'ball') {
        assert.equal(event.seq, cursor + 1, `${label}: delivery order`);
        cursor = event.seq;
        received.set(cursor, { receivedAt: at, ball: event, replay: !ready });
      } else if (event.type === 'ready') {
        assert.equal(ready, null, `${label}: duplicate ready marker`);
        assert.equal(event.seq, cursor, `${label}: ready follows replay`);
        assert.equal(event.instanceId, instanceId, `${label}: instance identification`);
        ready = event;
      }
    } catch (value) { error ??= value; }
  });
  return {
    url, label, socket, received,
    ready: () => { if (error) throw error; return ready; },
    last: () => { if (error) throw error; return cursor; }
  };
}

const closeAll = () => { for (const socket of active) socket.terminate(); };

try {
  const clocks = new Map(await Promise.all(origins.map(async url => [url, await clock(url)])));
  const since = Math.min(...[...clocks.values()].map(sample => sample.seq));
  const fans = Array.from({ length: clients }, (_, index) => fan(origins[index % origins.length], since, `fan ${index + 1}`));
  const markers = await Promise.all(fans.map(client => until(client.ready, `${client.label} readiness`)));
  const instances = Object.fromEntries([...new Set(markers.map(marker => marker.instanceId))]
    .map(id => [id, markers.filter(marker => marker.instanceId === id).length]));
  assert.ok(Object.keys(instances).length >= requiredInstances, `Expected ${requiredInstances} instances. Saw ${JSON.stringify(instances)}`);
  assert.ok(!Object.hasOwn(instances, 'undefined'), 'Gateway instance identifiers are required');
  const first = Math.max(...markers.map(marker => marker.seq)) + 1;
  const last = first + deliveries - 1;
  await until(() => fans.every(client => client.last() >= last), `all clients to receive deliveries ${first}–${last}`);

  const latencies = [];
  for (const client of fans) {
    const { upperOffset } = clocks.get(client.url);
    for (let seq = first; seq <= last; seq++) {
      const { receivedAt, ball, replay } = client.received.get(seq);
      assert.equal(replay, false, `${client.label}: sample must be live`);
      assert.ok(Number.isSafeInteger(ball.at), 'A server timestamp is required');
      const upperMs = receivedAt + upperOffset - ball.at;
      assert.ok(upperMs >= 0, 'Clock shifted or gateways do not share a synchronized clock');
      assert.ok(upperMs < budget, `${client.label} received ball ${seq} with an upper bound of ${upperMs} ms`);
      latencies.push(upperMs);
    }
  }

  const drop = fans.slice(0, Math.min(5, clients - 1)).map(client => {
    const seq = client.last();
    client.socket.close(1000);
    return { client, seq };
  });
  const survivor = fans.at(-1);
  const missedThrough = Math.max(...drop.map(item => item.seq)) + 3;
  await until(() => survivor.last() >= missedThrough, 'three missed deliveries while fans are disconnected');
  const moves = await Promise.all(drop.map(async ({ client, seq }) => {
    const alternate = origins.length > 1 ? origins[(origins.indexOf(client.url) + 1) % origins.length] : client.url;
    const resumed = fan(alternate, seq, `${client.label} reconnect`);
    const marker = await until(resumed.ready, 'reconnect readiness');
    assert.ok(marker.seq >= missedThrough);
    for (let cursor = seq + 1; cursor <= marker.seq; cursor++) {
      assert.equal(resumed.received.get(cursor)?.replay, true, `missed ball ${cursor} must precede ready`);
    }
    await until(() => resumed.last() > marker.seq, 'first live ball after replay');
    assert.equal(resumed.received.get(marker.seq + 1)?.replay, false);
    return client.ready().instanceId !== marker.instanceId;
  }));

  latencies.sort((a, b) => a - b);
  const report = {
    target: origins,
    clients,
    instances,
    sequences: { first, last },
    receipts: latencies.length,
    upperBoundMs: {
      p50: latencies[Math.ceil(latencies.length * 0.5) - 1],
      p95: latencies[Math.ceil(latencies.length * 0.95) - 1],
      max: latencies.at(-1)
    },
    clockProbeRttMs: Object.fromEntries([...clocks].map(([key, value]) => [key, value.rtt])),
    reconnects: drop.length,
    reconnectsMovedToOtherInstance: moves.filter(Boolean).length,
    thresholdMs: budget,
    passed: true
  };
  const output = JSON.stringify(report, null, 2) + '\n';
  if (process.env.LOAD_REPORT) await writeFile(process.env.LOAD_REPORT, output);
  process.stdout.write(output);
} finally {
  closeAll();
}
