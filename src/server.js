import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { openStore, readBall } from './store.js';
import { createAuth, fault } from './auth.js';
import { createFanout } from './fanout.js';
import { createMetrics } from './metrics.js';
import { limitRequests } from './limits.js';
import { commentaryChoices, createAI } from './ai.js';
import { applyDelivery, buckets, inningsHighlights, match, nextPrediction, predictionPoints, scorecard, simulatedDelivery } from './cricket.js';

const publicDir = new URL('../public/', import.meta.url);
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/backend-config.js', ['backend-config.js', 'text/javascript; charset=utf-8']],
  ['/stadium.jpg', ['stadium.jpg', 'image/jpeg']],
  ['/stadium-bg.svg', ['stadium-bg.svg', 'image/svg+xml']],
  ['/matchday.svg', ['matchday.svg', 'image/svg+xml']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/icon.png', ['icon.png', 'image/png']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']]
]);

const chatHistorySql = `SELECT chat.id, chat.user_id AS userId, users.name, chat.text, chat.at
  FROM chat JOIN users ON users.id=chat.user_id ORDER BY chat.id DESC LIMIT 50`;
const pendingFanoutLimit = 128;

function parseSince(value) {
  if (value === null) return 0;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw fault(400, 'since must be a nonnegative integer.');
  return Number(value);
}

async function body(request) {
  const parts = [];
  let length = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    length += part.length;
    if (length > 8192) {
      // Keep the connection valid long enough to return the error.
      request.resume();
      throw fault(413, 'Request body is too large.');
    }
    parts.push(part);
  }
  if (!length) return {};
  try {
    const data = JSON.parse(Buffer.concat(parts));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw fault(400, 'Send a JSON object.');
  }
}

function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

function configuredOrigin(value) {
  if (!value) return null;
  let url;
  try { url = new URL(value); }
  catch { throw new Error('FRONTEND_ORIGIN must be an exact HTTPS origin.'); }
  if (url.protocol !== 'https:' || url.origin !== value) {
    throw new Error('FRONTEND_ORIGIN must be an exact HTTPS origin without a path or trailing slash.');
  }
  return url.origin;
}

export async function createApp({
  dbPath = ':memory:', intervalMs = 2800, seed = true, ai = createAI(),
  adminEmail, adminPassword, random = Math.random, trustProxy = false, frontendOrigin, redisUrl, redisChannel,
  libsqlUrl, libsqlAuthToken, libsqlClient, pollMs = 250, instanceId = 'local', commentaryWorker = true
} = {}) {
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(instanceId)) throw new Error('INSTANCE_ID must be 1–40 letters, numbers, underscores or hyphens.');
  frontendOrigin = configuredOrigin(frontendOrigin);
  const store = await openStore(dbPath, { url: libsqlUrl, authToken: libsqlAuthToken, client: libsqlClient });
  const auth = createAuth(store);
  try { await auth.bootstrap(adminEmail, adminPassword); }
  catch (error) { await store.close(); throw error; }
  const hub = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const metrics = createMetrics();
  let closed = false;

  async function current(connection = store) {
    const row = await connection.get("SELECT seq,state FROM match_state WHERE id='demo'");
    return { seq: row?.seq ?? 0, state: row ? JSON.parse(row.state) : null };
  }

  function address(request) {
    const proxyAddress = trustProxy ? request.headers['x-forwarded-for']?.split(',').at(-1)?.trim() : null;
    return (proxyAddress || request.socket.remoteAddress || 'unknown').slice(0, 100);
  }

  function originAllowed(request, origin) {
    if (frontendOrigin && origin === frontendOrigin) return true;
    try {
      const host = trustProxy
        ? request.headers['x-forwarded-host']?.split(',')[0]?.trim() || request.headers.host
        : request.headers.host;
      const protocol = trustProxy
        ? request.headers['x-forwarded-proto']?.split(',')[0]?.trim()
        : request.socket.encrypted ? 'https' : 'http';
      return Boolean(host && ['http', 'https'].includes(protocol) && new URL(origin).origin === origin &&
        new URL(`${protocol}://${host}`).origin === origin);
    } catch {
      return false;
    }
  }

  async function leaderboard(connection = store) {
    return (await connection.all(`SELECT users.id AS userId, users.name, SUM(predictions.points) AS points, COUNT(*) AS predictions
      FROM predictions JOIN users ON users.id=predictions.user_id WHERE points IS NOT NULL
      GROUP BY user_id ORDER BY points DESC, predictions DESC, users.name, users.id LIMIT 100`)
    ).map((entry, index) => ({ rank: index + 1, ...entry }));
  }

  async function viewerPredictions(userId) {
    return store.transaction(async tx => {
      const { state } = await current(tx);
      return tx.all(`SELECT innings, over, bucket, points FROM predictions WHERE user_id=? AND innings >= ?
        ORDER BY innings DESC, over DESC`, userId, Math.max(1, (state?.innings ?? 1) - 1));
    }, { readOnly: true });
  }

  async function latestSummary(connection = store) {
    const row = await connection.get('SELECT innings, highlights FROM summaries ORDER BY innings DESC LIMIT 1');
    return row ? { innings: row.innings, highlights: JSON.parse(row.highlights) } : null;
  }

  function send(socket, payload) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > 1024 * 1024) {
      metrics.increment('ws_backpressure_disconnects_total');
      socket.terminate();
      return false;
    }
    socket.send(payload);
    return true;
  }

  function dispatch(event, eventId) {
    const payload = JSON.stringify(event);
    let sent = 0;
    for (const socket of hub.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (!socket.live) {
        if (socket.pendingEvents.length >= pendingFanoutLimit) {
          metrics.increment('ws_replay_buffer_overflows_total');
          socket.pendingEvents.length = 0;
          socket.terminate();
          continue;
        }
        socket.pendingEvents.push({ eventId, payload, event });
        continue;
      }
      if (eventId <= socket.eventCursor) continue;
      if (send(socket, payload)) sent++;
    }
    if (event.type === 'ball' && sent) {
      metrics.increment('ws_live_deliveries_total', sent);
      metrics.observe('ws_dispatch_lag_ms', Math.max(0, Date.now() - event.at));
    }
  }

  const fanout = await createFanout({ store, redisUrl, channel: redisChannel, pollMs, dispatch, metrics });
  const useWorker = ai.enabled && commentaryWorker;
  let activeJobs = 0;

  async function pumpCommentary() {
    if (!useWorker || closed || activeJobs >= 4) return;
    const jobs = await store.transaction(async tx => {
      const now = Date.now();
      const rows = await tx.all(`SELECT balls.*, COALESCE(commentary_retries.attempts,0) AS retries
        FROM balls LEFT JOIN commentary_claims ON balls.seq=commentary_claims.seq
        LEFT JOIN commentary_retries ON balls.seq=commentary_retries.seq
        WHERE balls.source IS NULL AND (commentary_claims.until IS NULL OR commentary_claims.until <= ?)
          AND (commentary_retries.due_at IS NULL OR commentary_retries.due_at <= ?)
        ORDER BY balls.seq LIMIT ?`, now, now, 4 - activeJobs);
      const jobs = [];
      for (const row of rows) {
        const claim = randomUUID();
        await tx.run(`INSERT INTO commentary_claims VALUES (?,?,?) ON CONFLICT(seq)
          DO UPDATE SET owner=excluded.owner,until=excluded.until`, row.seq, claim, now + 15_000);
        jobs.push({ ball: readBall(row), claim, retries: row.retries });
      }
      return jobs;
    });

    for (const { ball, claim, retries } of jobs) {
      activeJobs++;
      const started = performance.now();
      Promise.resolve().then(() => ai.commentary(ball))
        .catch(() => ({ text: commentaryChoices(ball)[0], source: 'local' }))
        .then(({ text, source, retryAt }) => {
          if (closed) return;
          return store.transaction(async tx => {
            const removed = await tx.run('DELETE FROM commentary_claims WHERE seq=? AND owner=?', ball.seq, claim);
            if (!removed.changes) return 'lost';
            if (retryAt && retries < 2) {
              await tx.run(`INSERT INTO commentary_retries (seq,attempts,due_at) VALUES (?,?,?)
                ON CONFLICT(seq) DO UPDATE SET attempts=excluded.attempts,due_at=excluded.due_at`,
              ball.seq, retries + 1, Math.max(Date.now() + 500, retryAt));
              return 'retry';
            }
            await tx.run('DELETE FROM commentary_retries WHERE seq=?', ball.seq);
            await tx.run('UPDATE balls SET commentary=?,source=? WHERE seq=?', text, source, ball.seq);
            await fanout.append({ type: 'commentary', matchId: match.id, seq: ball.seq, commentary: text, commentarySource: source }, tx);
            return 'saved';
          }).then(result => {
            if (result === 'retry') metrics.increment('commentary_retries_total');
            if (result === 'saved') {
              metrics.increment(source === 'ai' ? 'commentary_model_total' : 'commentary_fallback_total');
              return fanout.notify();
            }
          });
        })
        .catch(error => console.error('Could not save commentary', error.message))
        .finally(() => {
          metrics.observe('commentary_job_ms', performance.now() - started);
          activeJobs--;
          wakeCommentary();
        });
    }
  }

  let commentaryScheduled = false;
  function wakeCommentary() {
    if (!useWorker || closed || commentaryScheduled) return;
    commentaryScheduled = true;
    setImmediate(() => {
      commentaryScheduled = false;
      pumpCommentary().catch(error => console.error('Commentary queue read failed', error.message));
    });
  }

  async function deliver(delivery, { history = false, at, expectedSeq, automatic = false } = {}) {
    const started = performance.now();
    let summary = null;
    const ball = await store.transaction(async tx => {
      const timestamp = at ?? Date.now();
      if (automatic) {
        const claimed = await tx.run(`UPDATE simulator_schedule SET due_at=?,last_instance=?
          WHERE id='demo' AND due_at<=?`, timestamp + intervalMs, instanceId, timestamp);
        if (!claimed.changes) return null;
      }
      const { seq, state } = await current(tx);
      if (expectedSeq !== undefined && seq !== expectedSeq) return null;
      const { state: updated, ball } = applyDelivery(state, delivery ?? simulatedDelivery(random), seq + 1, timestamp);
      const initialLine = commentaryChoices(ball)[ball.seq % 3];
      await tx.run('INSERT INTO balls (seq,innings,payload,commentary,source) VALUES (?,?,?,?,?)',
        ball.seq, ball.innings, JSON.stringify(ball), initialLine, ai.enabled ? null : 'local');
      await tx.run(`INSERT INTO match_state VALUES ('demo',?,?) ON CONFLICT(id) DO UPDATE SET seq=excluded.seq,state=excluded.state`,
        ball.seq, JSON.stringify(updated));
      await fanout.append(ball, tx);
      if (ball.overResult !== null) {
        const result = await tx.run(`UPDATE predictions SET points=CASE bucket WHEN '0-5' THEN ? WHEN '6-10' THEN ? ELSE ? END
          WHERE innings=? AND over=? AND points IS NULL`,
        ...buckets.map(bucket => predictionPoints(bucket, ball.overResult)), ball.innings, ball.over);
        if (result.changes) await fanout.append({ type: 'leaderboard', leaderboard: await leaderboard(tx) }, tx);
      }
      if (updated.ended) {
        await tx.run('DELETE FROM predictions WHERE innings=? AND over>? AND points IS NULL', ball.innings, ball.over);
        summary = { innings: updated.innings, highlights: inningsHighlights(updated) };
        await tx.run('INSERT INTO summaries VALUES (?,?)', summary.innings, JSON.stringify(summary.highlights));
        await fanout.append({ type: 'summary', summary }, tx);
      }
      return { ...ball, commentary: initialLine, commentarySource: ai.enabled ? null : 'local' };
    });
    if (!ball) return null;
    metrics.observe('ball_commit_ms', performance.now() - started);
    metrics.increment('balls_committed_total');
    if (automatic) metrics.increment('simulator_deliveries_total');
    if (!history) {
      await fanout.notify();
      wakeCommentary();
    }
    // Optional summary enrichment uses the same grounded resolver as commentary.
    if (summary && ai.enabled && !history) {
      ai.summarize(summary.highlights).then(({ text: highlights, source }) => {
        if (closed || source !== 'ai') return;
        return store.transaction(async tx => {
          await tx.run('UPDATE summaries SET highlights=? WHERE innings=?', JSON.stringify(highlights), summary.innings);
          if ((await latestSummary(tx))?.innings === summary.innings) {
            await fanout.append({ type: 'summary', summary: { innings: summary.innings, highlights } }, tx);
          }
        }).then(() => fanout.notify());
      }).catch(error => console.error('Could not enrich innings highlights', error.message));
    }
    return ball;
  }

  if (seed && !(await current()).seq) {
    const opening = [0,4,1,0,4,1,1,0,2,4,0,1,6,0,1,2,0,4,1,2,0,'W',4,0,1,4,0,6,1,2,4,1,0,1,2,1,0,4,1,0,1,6,2,4];
    for (const [index, mark] of opening.entries()) {
      await deliver(mark === 'W' ? { batRuns: 0, wicket: true } : { batRuns: mark },
        { history: true, expectedSeq: index, at: Date.now() - (opening.length - index) * 2800 });
    }
    await fanout.notify();
  }
  const workerPoll = useWorker ? setInterval(wakeCommentary, 500).unref() : null;
  wakeCommentary();

  async function snapshot() {
    return store.transaction(async tx => {
      const { seq, state } = await current(tx);
      return {
        match, seq, balls: await recentBalls(tx), scorecard: scorecard(state), prediction: nextPrediction(state),
        leaderboard: await leaderboard(tx), chat: (await tx.all(chatHistorySql)).reverse(), summary: await latestSummary(tx)
      };
    }, { readOnly: true });
  }

  async function recentBalls(connection = store) {
    return (await connection.all('SELECT * FROM balls ORDER BY seq DESC LIMIT 24')).reverse().map(readBall);
  }

  async function makePrediction(user, data) {
    const { innings, over, bucket } = data;
    if (!Number.isSafeInteger(innings) || innings < 1 || !Number.isInteger(over) || over < 1 || over > 20 || !buckets.includes(bucket)) {
      throw fault(400, 'Choose a valid innings, over and runs bucket.');
    }
    return store.transaction(async tx => {
      const { state } = await current(tx);
      const next = nextPrediction(state);
      if (innings < next.innings || (innings === next.innings && over < next.over)) throw fault(409, 'That over is locked because it has started or the innings ended.');
      if (innings !== next.innings || over !== next.over) throw fault(409, `Predictions are open for innings ${next.innings}, over ${next.over}.`);
      const inserted = await tx.run('INSERT OR IGNORE INTO predictions (user_id, innings, over, bucket) VALUES (?,?,?,?)', user.id, innings, over, bucket);
      if (!inserted.changes) throw fault(409, 'You already have a prediction for that over.');
      return { innings, over, bucket, points: null };
    });
  }

  async function postChat(user, data) {
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    if (!text || text.length > 280 || /[\x00-\x1f\x7f]/.test(text)) throw fault(400, 'Enter a message between 1 and 280 characters.');
    const now = Date.now();
    await store.transaction(async tx => {
      await tx.run('DELETE FROM chat_attempts WHERE at <= ?', now - 10_000);
      const { count } = await tx.get('SELECT COUNT(*) AS count FROM chat_attempts WHERE user_id=?', user.id);
      if (count >= 5) throw fault(429, 'Five messages per 10 seconds. Wait a moment and try again.');
      await tx.run('INSERT INTO chat_attempts VALUES (?,?)', user.id, now);
    });
    const verdict = await ai.moderate(text);
    if (verdict === null) {
      metrics.increment('chat_moderation_unavailable_total');
      throw fault(503, 'Chat moderation is temporarily unavailable. Try again shortly.');
    }
    if (!verdict) {
      metrics.increment('chat_blocked_total');
      throw fault(422, 'That message was blocked. Keep the conversation respectful.');
    }
    const message = await store.transaction(async tx => {
      const at = Date.now();
      const id = Number((await tx.run('INSERT INTO chat (user_id,text,at) VALUES (?,?,?)', user.id, text, at)).lastInsertRowid);
      const message = { id, userId: user.id, name: user.name, text, at };
      await fanout.append({ type: 'chat', message }, tx);
      return message;
    });
    metrics.increment('chat_accepted_total');
    await fanout.notify();
    return message;
  }

  async function handle(request, response) {
    const url = new URL(request.url, 'http://localhost');
    const { pathname } = url;
    const method = request.method;
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    if ((method === 'GET' || method === 'HEAD') && files.has(pathname)) {
      const [file, type] = files.get(pathname);
      const content = await readFile(new URL(file, publicDir));
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': pathname === '/stadium.jpg' ? 'public, max-age=3600' : 'no-cache' });
      return response.end(method === 'HEAD' ? undefined : content);
    }
    if (method === 'GET' && pathname === '/api/health') return json(response, 200, { status: 'ok' });
    if (method === 'GET' && pathname === '/api/ready') {
      const { seq } = await current();
      const schedule = await store.get("SELECT due_at, last_instance FROM simulator_schedule WHERE id='demo'");
      return json(response, 200, {
        status: 'ready', instanceId, seq, redis: redisUrl ? fanout.ready() : null, now: Date.now(),
        simulator: { enabled: intervalMs > 0, nextDueAt: schedule?.due_at ?? null, lastInstance: schedule?.last_instance ?? null }
      });
    }
    if (method === 'GET' && pathname === '/metrics') {
      const { seq } = await current();
      const pending = (await store.get('SELECT COUNT(*) AS count FROM balls WHERE source IS NULL')).count;
      response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
      return response.end(metrics.render({
        ball_seq: seq, ws_connections: hub.clients.size, redis_ready: Number(fanout.ready()),
        fanout_pending: await fanout.lag(), commentary_pending: pending
      }));
    }
    if (method === 'GET' && pathname === '/api/matches') {
      const { seq, state } = await current();
      return json(response, 200, { matches: [{ ...match, score: state?.score ?? null, seq }] });
    }
    if (pathname === '/api/auth/me' && method === 'GET') return json(response, 200, { user: await auth.viewer(request, true) });
    if (pathname === '/api/auth/logout' && method === 'POST') {
      await auth.logout(request);
      return json(response, 200, { ok: true });
    }
    if (method === 'POST' && ['/api/auth/signup', '/api/auth/login'].includes(pathname)) {
      await limitRequests(store, 'auth', address(request), 20);
      const data = await body(request);
      return pathname.endsWith('/signup') ? json(response, 201, await auth.signup(data)) : json(response, 200, await auth.login(data));
    }

    const [, id, route] = /^\/api\/matches\/([^/]+)(?:\/([^/]+))?$/.exec(pathname) ?? [];
    if (id !== match.id) throw fault(404, 'Page or match not found.');
    if (method === 'GET') {
      if (!route) return json(response, 200, await snapshot());
      if (route === 'balls') {
        const since = parseSince(url.searchParams.get('since'));
        return json(response, 200, { balls: (await store.all('SELECT * FROM balls WHERE seq>? ORDER BY seq', since)).map(readBall) });
      }
      if (route === 'leaderboard') return json(response, 200, { leaderboard: await leaderboard() });
      if (route === 'predictions') return json(response, 200, { predictions: await viewerPredictions((await auth.viewer(request, true)).id) });
      if (route === 'chat') return json(response, 200, { messages: (await store.all(chatHistorySql)).reverse() });
    }
    if (method === 'POST') {
      if (route === 'predictions') return json(response, 201, { prediction: await makePrediction(await auth.viewer(request, true), await body(request)) });
      if (route === 'chat') return json(response, 201, { message: await postChat(await auth.viewer(request, true), await body(request)) });
      if (route === 'ask') {
        const data = await body(request);
        const question = typeof data.question === 'string' ? data.question.trim() : '';
        if (!question || question.length > 300) throw fault(400, 'Enter a question between 1 and 300 characters.');
        await limitRequests(store, 'ask', address(request), 12);
        const card = await store.transaction(async tx => {
          const { state } = await current(tx);
          const last = await tx.get('SELECT * FROM balls ORDER BY seq DESC LIMIT 1');
          return state && { ...scorecard(state), lastBall: last ? readBall(last) : null };
        }, { readOnly: true });
        const started = performance.now();
        const answer = await ai.ask(question, card);
        metrics.observe('ask_ms', performance.now() - started);
        return json(response, 200, { answer });
      }
      if (route === 'simulate') {
        if ((await auth.viewer(request, true)).role !== 'admin') throw fault(403, 'Only an admin can simulate a delivery.');
        return json(response, 200, { ball: await deliver() });
      }
    }
    throw fault(404, 'Page or match not found.');
  }

  const server = createServer((request, response) => {
    response.setHeader('X-Krikbuzz-Instance', instanceId);
    response.once('finish', () => metrics.increment(`http_${Math.floor(response.statusCode / 100)}xx_total`));
    const origin = request.headers.origin;
    if (origin && !originAllowed(request, origin)) return json(response, 403, { error: 'Origin is not allowed.' });
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
    }
    if (request.method === 'OPTIONS' && request.headers['access-control-request-method']) {
      const requestedMethod = request.headers['access-control-request-method'].toUpperCase();
      const requestedHeaders = (request.headers['access-control-request-headers'] ?? '')
        .split(',').map(header => header.trim().toLowerCase()).filter(Boolean);
      if (!origin || !['GET', 'POST'].includes(requestedMethod) ||
          requestedHeaders.some(header => !['authorization', 'content-type'].includes(header))) {
        return json(response, 403, { error: 'CORS preflight is not allowed.' });
      }
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      response.setHeader('Access-Control-Max-Age', '600');
      response.writeHead(204);
      return response.end();
    }
    handle(request, response).catch(error => {
      if (!error.status) console.error(error);
      if (!response.headersSent && !response.destroyed) json(response, error.status ?? 500, { error: error.status ? error.message : 'Something went wrong. Please try again.' });
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;

  hub.on('headers', headers => headers.push(`X-Krikbuzz-Instance: ${instanceId}`));
  server.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.headers.origin && !originAllowed(request, request.headers.origin)) {
        throw fault(403, 'Origin is not allowed.');
      }
      if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== match.id) throw fault(404, 'Match not found.');
      const since = parseSince(url.searchParams.get('since'));
      hub.handleUpgrade(request, socket, head, connection => {
        connection.live = false;
        connection.pendingEvents = [];
        connection.alive = true;
        connection.on('error', () => connection.terminate());
        connection.on('pong', () => { connection.alive = true; });
        let cursor;
        const started = performance.now();
        async function replay() {
          if (closed || connection.readyState !== WebSocket.OPEN) return;
          try {
            if (cursor === undefined) cursor = Math.min((await current()).seq, since);
            const rows = await store.all('SELECT * FROM balls WHERE seq>? ORDER BY seq LIMIT 128', cursor);
            for (const row of rows) {
              if (!send(connection, JSON.stringify(readBall(row)))) return;
              cursor = row.seq;
            }
            metrics.increment('ws_replayed_balls_total', rows.length);
            const ready = await store.transaction(async tx => {
              const { seq, state } = await current(tx);
              if (cursor !== seq) return null;
              return {
                watermark: await fanout.highWater(tx),
                payload: { type: 'ready', seq, instanceId, scorecard: scorecard(state), prediction: nextPrediction(state),
                  leaderboard: await leaderboard(tx), chat: (await tx.all(chatHistorySql)).reverse(), summary: await latestSummary(tx),
                  commentary: (await recentBalls(tx)).map(({ seq, commentary, commentarySource }) => ({ seq, commentary, commentarySource })) }
              };
            }, { readOnly: true });
            if (!ready) {
              setImmediate(() => { void replay(); });
              return;
            }
            connection.eventCursor = ready.watermark;
            connection.live = true;
            const pendingEvents = connection.pendingEvents;
            connection.pendingEvents = [];
            if (!send(connection, JSON.stringify(ready.payload))) return;
            pendingEvents.sort((left, right) => left.eventId - right.eventId);
            for (const pending of pendingEvents) {
              if (pending.eventId <= ready.watermark) continue;
              if (!send(connection, pending.payload)) return;
              if (pending.event.type === 'ball') {
                metrics.increment('ws_live_deliveries_total');
                metrics.observe('ws_dispatch_lag_ms', Math.max(0, Date.now() - pending.event.at));
              }
            }
            metrics.observe('ws_replay_ms', performance.now() - started);
          } catch (error) {
            metrics.increment('ws_replay_errors_total');
            console.error('WebSocket replay failed', error.message);
            connection.close(1011, 'Replay failed');
          }
        }
        void replay();
      });
    } catch (error) {
      socket.end(`HTTP/1.1 ${error.status ?? 400} Invalid WebSocket request\r\nConnection: close\r\n\r\n`);
    }
  });

  const pulse = setInterval(() => {
    for (const connection of hub.clients) {
      if (!connection.alive) { connection.terminate(); continue; }
      connection.alive = false;
      connection.ping();
    }
  }, 25_000).unref();
  let timer;
  if (intervalMs > 0) {
    await store.run("INSERT OR IGNORE INTO simulator_schedule (id,due_at) VALUES ('demo',?)", Date.now() + intervalMs);
    const pollInterval = Math.min(100, Math.max(5, Math.floor(intervalMs / 5)));
    let checking = false;
    timer = setInterval(() => {
      if (checking || closed) return;
      checking = true;
      store.get("SELECT due_at FROM simulator_schedule WHERE id='demo'")
        .then(({ due_at }) => due_at <= Date.now() ? deliver(undefined, { automatic: true }) : null)
        .catch(error => {
          metrics.increment('simulator_errors_total');
          console.error('Simulator could not save a delivery', error.message);
        }).finally(() => { checking = false; });
    }, pollInterval).unref();
  }

  return {
    server,
    deliver,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearInterval(pulse);
      clearInterval(workerPoll);
      fanout.close();
      metrics.close();
      for (const connection of hub.clients) connection.terminate();
      hub.close();
      await new Promise(resolve => server.close(resolve));
      await store.close();
    }
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = process.env;
  const libsqlUrl = env.TURSO_DATABASE_URL;
  const libsqlAuthToken = env.TURSO_AUTH_TOKEN;
  if (env.RENDER === 'true' && (!libsqlUrl || !libsqlAuthToken)) {
    throw new Error('Render uses an ephemeral filesystem. Configure TURSO_DATABASE_URL and TURSO_AUTH_TOKEN before starting.');
  }
  const app = await createApp({
    dbPath: env.DB_PATH ?? './data/krikbuzz.sqlite',
    adminEmail: env.ADMIN_EMAIL, adminPassword: env.ADMIN_PASSWORD, trustProxy: env.TRUST_PROXY === '1',
    frontendOrigin: env.FRONTEND_ORIGIN,
    libsqlUrl, libsqlAuthToken,
    intervalMs: env.SIMULATOR !== '0' || env.SIMULATOR_STANDBY === '1' ? 2800 : 0,
    seed: env.SIMULATOR !== '0',
    redisUrl: env.REDIS_URL, redisChannel: env.REDIS_CHANNEL, instanceId: env.INSTANCE_ID ?? 'local',
    ai: createAI({
      baseUrl: env.LLM_BASE_URL ?? (env.LLM_API_KEY ? 'https://api.openai.com/v1' : undefined),
      apiKey: env.LLM_API_KEY, model: env.LLM_MODEL ?? (env.LLM_API_KEY ? 'gpt-4o-mini' : undefined)
    })
  });
  const port = Number(env.PORT ?? 3000);
  app.server.listen(port, env.HOST ?? '0.0.0.0', () => console.log(`Krikbuzz Live listening on http://localhost:${app.server.address().port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => app.close().catch(console.error));
}
