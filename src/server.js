import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { openStore, readBall } from './store.js';
import { createAuth, fault } from './auth.js';
import { commentaryChoices, createAI } from './ai.js';
import { applyDelivery, buckets, inningsHighlights, match, nextPrediction, predictionPoints, scorecard, simulatedDelivery } from './cricket.js';

const publicDir = new URL('../public/', import.meta.url);
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/stadium.jpg', ['stadium.jpg', 'image/jpeg']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/icon.png', ['icon.png', 'image/png']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']]
]);

const chatHistorySql = `SELECT chat.id, chat.user_id AS userId, users.name, chat.text, chat.at
  FROM chat JOIN users ON users.id=chat.user_id ORDER BY chat.id DESC LIMIT 50`;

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

export async function createApp({
  dbPath = ':memory:', intervalMs = 2800, seed = true, ai = createAI(),
  adminEmail, adminPassword, random = Math.random, trustProxy = false
} = {}) {
  const store = openStore(dbPath);
  const auth = createAuth(store);
  try { await auth.bootstrap(adminEmail, adminPassword); }
  catch (error) { store.close(); throw error; }
  const hub = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const record = store.get("SELECT seq,state FROM match_state WHERE id='demo'");
  let seq = record?.seq ?? 0;
  let state = record ? JSON.parse(record.state) : null;
  let closed = false;

  function leaderboard() {
    return store.all(`SELECT users.id AS userId, users.name, SUM(predictions.points) AS points, COUNT(*) AS predictions
      FROM predictions JOIN users ON users.id=predictions.user_id WHERE points IS NOT NULL
      GROUP BY user_id ORDER BY points DESC, predictions DESC, users.name, users.id LIMIT 100`)
      .map((entry, index) => ({ rank: index + 1, ...entry }));
  }

  function viewerPredictions(userId) {
    return store.all(`SELECT innings, over, bucket, points FROM predictions WHERE user_id=? AND innings >= ?
      ORDER BY innings DESC, over DESC`, userId, Math.max(1, (state?.innings ?? 1) - 1));
  }

  function latestSummary() {
    const row = store.get('SELECT innings, highlights FROM summaries ORDER BY innings DESC LIMIT 1');
    return row ? { innings: row.innings, highlights: JSON.parse(row.highlights) } : null;
  }

  function send(socket, payload) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > 1024 * 1024) {
      socket.terminate();
      return false;
    }
    socket.send(payload);
    return true;
  }

  function broadcast(event, includeReplaying = false) {
    const payload = JSON.stringify(event);
    for (const socket of hub.clients) {
      if (socket.live || includeReplaying) send(socket, payload);
    }
  }

  const commentaryQueue = [];
  let commentaryWorkers = 0;
  function pumpCommentary() {
    while (!closed && commentaryWorkers < 4 && commentaryQueue.length) {
      const ball = commentaryQueue.shift();
      commentaryWorkers++;
      Promise.resolve().then(() => ai.commentary(ball))
        .catch(() => ({ text: commentaryChoices(ball)[0], source: 'local' }))
        .then(({ text, source }) => {
          if (closed) return;
          store.run('UPDATE balls SET commentary=?,source=? WHERE seq=?', text, source, ball.seq);
          broadcast({ type: 'commentary', matchId: match.id, seq: ball.seq, commentary: text, commentarySource: source }, true);
        })
        .catch(error => console.error('Could not save commentary', error.message))
        .finally(() => { commentaryWorkers--; pumpCommentary(); });
    }
  }

  function deliver(delivery = simulatedDelivery(random), { history = false, at = Date.now() } = {}) {
    const { state: updated, ball } = applyDelivery(state, delivery, seq + 1, at);
    let ranked = null;
    let summary = null;
    const initialLine = commentaryChoices(ball)[ball.seq % 3];
    store.transaction(() => {
      store.run('INSERT INTO balls (seq,innings,payload,commentary,source) VALUES (?,?,?,?,?)',
        ball.seq, ball.innings, JSON.stringify(ball), initialLine, !ai.enabled ? 'local' : null);
      store.run(`INSERT INTO match_state VALUES ('demo',?,?) ON CONFLICT(id) DO UPDATE SET seq=excluded.seq,state=excluded.state`,
        ball.seq, JSON.stringify(updated));
      if (ball.overResult !== null) {
        const result = store.run(`UPDATE predictions SET points=CASE bucket WHEN '0-5' THEN ? WHEN '6-10' THEN ? ELSE ? END
          WHERE innings=? AND over=? AND points IS NULL`,
        ...buckets.map(bucket => predictionPoints(bucket, ball.overResult)), ball.innings, ball.over);
        if (result.changes) ranked = leaderboard();
      }
      if (updated.ended) {
        store.run('DELETE FROM predictions WHERE innings=? AND over>? AND points IS NULL', ball.innings, ball.over);
        summary = { innings: updated.innings, highlights: inningsHighlights(updated) };
        store.run('INSERT INTO summaries VALUES (?,?)', summary.innings, JSON.stringify(summary.highlights));
      }
    });
    state = updated;
    seq = ball.seq;
    ball.commentary = initialLine;
    ball.commentarySource = !ai.enabled ? 'local' : null;
    broadcast(ball);
    if (ranked) broadcast({ type: 'leaderboard', leaderboard: ranked });
    if (summary) {
      broadcast({ type: 'summary', summary });
      if (ai.enabled && !history) {
        ai.summarize(summary.highlights).then(({ text: highlights, source }) => {
          if (closed || source !== 'ai') return;
          store.run('UPDATE summaries SET highlights=? WHERE innings=?', JSON.stringify(highlights), summary.innings);
          if (latestSummary()?.innings === summary.innings) {
            broadcast({ type: 'summary', summary: { innings: summary.innings, highlights } });
          }
        }).catch(error => console.error('Could not enrich innings highlights', error.message));
      }
    }
    if (ai.enabled && !history) {
      commentaryQueue.push(ball);
      pumpCommentary();
    }
    return ball;
  }

  if (seed && !seq) {
    const opening = [0,4,1,0,4,1,1,0,2,4,0,1,6,0,1,2,0,4,1,2,0,'W',4,0,1,4,0,6,1,2,4,1,0,1,2,1,0,4,1,0,1,6,2,4];
    opening.forEach((mark, index) => deliver(mark === 'W' ? { batRuns: 0, wicket: true } : { batRuns: mark },
      { history: true, at: Date.now() - (opening.length - index) * 2800 }));
  }
  if (ai.enabled) {
    for (const row of store.all('SELECT * FROM balls WHERE source IS NULL ORDER BY seq')) commentaryQueue.push(readBall(row));
    pumpCommentary();
  }

  function snapshot() {
    const recent = store.all('SELECT * FROM balls ORDER BY seq DESC LIMIT 24').reverse().map(readBall);
    return {
      match, seq, balls: recent, scorecard: scorecard(state), prediction: nextPrediction(state), leaderboard: leaderboard(),
      chat: store.all(chatHistorySql).reverse(), summary: latestSummary()
    };
  }

  function makePrediction(user, data) {
    const { innings, over, bucket } = data;
    if (!Number.isSafeInteger(innings) || innings < 1 || !Number.isInteger(over) || over < 1 || over > 20 || !buckets.includes(bucket)) {
      throw fault(400, 'Choose a valid innings, over and runs bucket.');
    }
    const next = nextPrediction(state);
    if (innings < next.innings || (innings === next.innings && over < next.over)) throw fault(409, 'That over is locked because it has started or the innings ended.');
    if (innings !== next.innings || over !== next.over) throw fault(409, `Predictions are open for innings ${next.innings}, over ${next.over}.`);
    const inserted = store.run('INSERT OR IGNORE INTO predictions (user_id, innings, over, bucket) VALUES (?,?,?,?)', user.id, innings, over, bucket);
    if (!inserted.changes) throw fault(409, 'You already have a prediction for that over.');
    return { innings, over, bucket, points: null };
  }

  async function postChat(user, data) {
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    if (!text || text.length > 280 || /[\x00-\x1f\x7f]/.test(text)) throw fault(400, 'Enter a message between 1 and 280 characters.');
    const now = Date.now();
    store.transaction(() => {
      store.run('DELETE FROM chat_attempts WHERE at <= ?', now - 10_000);
      const { count } = store.get('SELECT COUNT(*) AS count FROM chat_attempts WHERE user_id=?', user.id);
      if (count >= 5) throw fault(429, 'Five messages per 10 seconds. Wait a moment and try again.');
      store.run('INSERT INTO chat_attempts VALUES (?,?)', user.id, now);
    });
    const verdict = await ai.moderate(text);
    if (verdict === null) throw fault(503, 'Chat moderation is temporarily unavailable. Try again shortly.');
    if (!verdict) throw fault(422, 'That message was blocked. Keep the conversation respectful.');
    const at = Date.now();
    const id = Number(store.run('INSERT INTO chat (user_id,text,at) VALUES (?,?,?)', user.id, text, at).lastInsertRowid);
    const message = { id, userId: user.id, name: user.name, text, at };
    broadcast({ type: 'chat', message });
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
    if (method === 'GET' && pathname === '/api/matches') return json(response, 200, { matches: [{ ...match, score: state?.score ?? null, seq }] });
    if (pathname === '/api/auth/me' && method === 'GET') return json(response, 200, { user: auth.viewer(request, true) });
    if (pathname === '/api/auth/logout' && method === 'POST') {
      auth.logout(request);
      return json(response, 200, { ok: true });
    }
    if (method === 'POST' && ['/api/auth/signup', '/api/auth/login'].includes(pathname)) {
      const address = trustProxy ? request.headers['x-forwarded-for']?.split(',').at(-1)?.trim() || request.socket.remoteAddress : request.socket.remoteAddress;
      auth.throttle(address);
      const data = await body(request);
      return pathname.endsWith('/signup') ? json(response, 201, await auth.signup(data)) : json(response, 200, await auth.login(data));
    }

    const [, id, route] = /^\/api\/matches\/([^/]+)(?:\/([^/]+))?$/.exec(pathname) ?? [];
    if (id !== match.id) throw fault(404, 'Page or match not found.');
    if (method === 'GET') {
      if (!route) return json(response, 200, snapshot());
      if (route === 'balls') {
        const since = parseSince(url.searchParams.get('since'));
        return json(response, 200, { balls: store.all('SELECT * FROM balls WHERE seq>? ORDER BY seq', since).map(readBall) });
      }
      if (route === 'leaderboard') return json(response, 200, { leaderboard: leaderboard() });
      if (route === 'predictions') return json(response, 200, { predictions: viewerPredictions(auth.viewer(request, true).id) });
      if (route === 'chat') return json(response, 200, { messages: store.all(chatHistorySql).reverse() });
    }
    if (method === 'POST') {
      if (route === 'predictions') return json(response, 201, { prediction: makePrediction(auth.viewer(request, true), await body(request)) });
      if (route === 'chat') return json(response, 201, { message: await postChat(auth.viewer(request, true), await body(request)) });
      if (route === 'ask') {
        const data = await body(request);
        const question = typeof data.question === 'string' ? data.question.trim() : '';
        if (!question || question.length > 300) throw fault(400, 'Enter a question between 1 and 300 characters.');
        const last = store.get('SELECT * FROM balls ORDER BY seq DESC LIMIT 1');
        const card = state && { ...scorecard(state), lastBall: last ? readBall(last) : null };
        return json(response, 200, { answer: await ai.ask(question, card) });
      }
      if (route === 'simulate') {
        if (auth.viewer(request, true).role !== 'admin') throw fault(403, 'Only an admin can simulate a delivery.');
        return json(response, 200, { ball: deliver() });
      }
    }
    throw fault(404, 'Page or match not found.');
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(error => {
      if (!error.status) console.error(error);
      if (!response.headersSent && !response.destroyed) json(response, error.status ?? 500, { error: error.status ? error.message : 'Something went wrong. Please try again.' });
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;

  server.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== match.id) throw fault(404, 'Match not found.');
      const since = parseSince(url.searchParams.get('since'));
      hub.handleUpgrade(request, socket, head, connection => {
        connection.live = false;
        connection.alive = true;
        connection.on('error', () => connection.terminate());
        connection.on('pong', () => { connection.alive = true; });
        let cursor = Math.min(seq, since);
        function replay() {
          if (closed || connection.readyState !== WebSocket.OPEN) return;
          const rows = store.all('SELECT * FROM balls WHERE seq>? ORDER BY seq LIMIT 128', cursor);
          for (const row of rows) {
            if (!send(connection, JSON.stringify(readBall(row)))) return;
            cursor = row.seq;
          }
          if (cursor < seq) {
            setImmediate(replay);
            return;
          }
          connection.live = true;
          send(connection, JSON.stringify({
            type: 'ready', seq, scorecard: scorecard(state), prediction: nextPrediction(state),
            leaderboard: leaderboard(), chat: store.all(chatHistorySql).reverse(), summary: latestSummary()
          }));
        }
        replay();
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
  const timer = intervalMs > 0 ? setInterval(() => {
    try { deliver(); } catch (error) { console.error('Simulator could not save a delivery', error.message); }
  }, intervalMs).unref() : null;

  return {
    server,
    deliver,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearInterval(pulse);
      for (const connection of hub.clients) connection.terminate();
      hub.close();
      await new Promise(resolve => server.close(resolve));
      store.close();
    }
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = process.env;
  const app = await createApp({
    dbPath: env.DB_PATH ?? './data/krikbuzz.sqlite',
    adminEmail: env.ADMIN_EMAIL, adminPassword: env.ADMIN_PASSWORD, trustProxy: env.TRUST_PROXY === '1',
    ai: createAI({
      baseUrl: env.LLM_BASE_URL ?? (env.LLM_API_KEY ? 'https://api.openai.com/v1' : undefined),
      apiKey: env.LLM_API_KEY, model: env.LLM_MODEL ?? (env.LLM_API_KEY ? 'gpt-4o-mini' : undefined)
    })
  });
  const port = Number(env.PORT ?? 3000);
  app.server.listen(port, env.HOST ?? '0.0.0.0', () => console.log(`Krikbuzz Live listening on http://localhost:${app.server.address().port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => app.close().catch(console.error));
}
