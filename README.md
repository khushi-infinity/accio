# Krikbuzz Live

A mobile-first match centre for a simulated India vs Australia T20. Follow the score, deliveries, and fan activity in a live demo.

## Features

- A seeded simulation that adds a delivery every 2.8 seconds and starts a new match after each chase. The `demo` match ID and delivery sequence carry across innings, matches, and server restarts when the backend uses persistent storage.
- A live scorecard, recent deliveries, and replay after reconnecting.
- Fan accounts, moderated chat, over-by-over predictions, and a leaderboard.
- Ask questions about match facts. Answers are grounded in the stored score and player statistics.
- A three-part innings summary with the total, top batter, and result or chase target.
- A progressive web app that can show the latest scorecard after an online visit. Wicket notifications require a connected tab and browser permission.
- Optional OpenAI-compatible model integration. Without a provider, deterministic local answers, commentary, and rule-based chat moderation are used.

## Live demo

Try the [Krikbuzz Live simulated demo](https://accio-lemon.vercel.app). The free backend may cold-start after idle, so the first request or live connection can take about a minute to recover.

![Krikbuzz Live match centre showing the India versus Australia simulated T20 score, second innings, live status, and navigation to predictions, leaderboard, Ask AI, and fan chat](docs/match-centre.png)

## Documentation

- [Architecture](ARCHITECTURE.md) - hosted topology, components, data model, and trade-offs.
- [Deployment guide](docs/deployment.md) - local and hosted configuration, review steps, and operating requirements.
- [Evaluator walkthrough](docs/walkthrough.md) - reconnect/replay behavior, model flows, and benchmark interpretation.
- [Competition evaluation](docs/competition.md) - judge signup/login, local test evidence, and the AI-tool usage log.

## Contents

- [Quick start](#quick-start)
- [Advanced local Compose preview](#advanced-local-compose-preview)
- [API](#api)
- [Verification](#verification)
- [Operating limits](#operating-limits)

## Quick start

Use Node.js 22.13 or later and npm. Redis is optional for a single local server.

```sh
npm ci
cp .env.example .env
npm start
```

Open [localhost:3000](http://localhost:3000). You can watch the match and ask questions as a guest. Create a fan account in the app to post chat messages and submit predictions.

### Local configuration

- Set `PORT`, `HOST`, or `DB_PATH` in `.env` to change where the server listens or stores data. The default database is `data/krikbuzz.sqlite`. Keep the data directory on a persistent local filesystem. Two instances must use the same SQLite file on the same host.
- Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before starting to create an administrator. Use an email that is not already registered as a fan. The bootstrap variables provision a new user; changing them does not rotate an existing administrator's password. Signup always creates a fan.
- Set `LLM_BASE_URL`, `LLM_MODEL`, and `LLM_API_KEY` only if you choose an OpenAI-compatible chat completions provider. A provider is optional; local fallback behavior works without one.
- For public hosting, use HTTPS and enable WebSocket upgrades. Set `TRUST_PROXY=1` only behind a trusted proxy that overwrites or safely appends the client address to `X-Forwarded-For`. HTTPS is also required outside localhost for the service worker and wicket notifications.
- The Vercel frontend uses a separate Node backend; see the [deployment guide](docs/deployment.md#vercel-frontend-with-a-node-backend). Local and Compose deployments continue to use same-origin API and WebSocket URLs.

## Advanced local Compose preview

For a two-instance loopback preview of the current checkout, with the three service images already cached:

```sh
docker compose -f deploy/compose.yaml -f deploy/compose.source-preview.yaml up --no-build --pull never --wait
npm run test:load -- http://127.0.0.1:8080
```

The preview binds to loopback. It uses `krikbuzz-demo:local`, `redis:7.4.8-alpine`, and `caddy:2-alpine`; a clean machine needs the images prepared before it can run this command. The same host runs two Node gateways, private Redis, Caddy, and one persistent SQLite volume. The loopback override binds the checkout's source and public assets read-only.

Both gateways need the same `DB_PATH`, `REDIS_URL`, and `REDIS_CHANNEL`, and distinct `INSTANCE_ID` values. Set `SIMULATOR=0` and `SIMULATOR_STANDBY=1` on the second gateway so it can claim delivery slots without seeding the match again. For a public demo, review the [deployment and approval steps](docs/deployment.md) first.

## API

Local and Compose requests use the same origin as the website. The Vercel frontend uses its configured backend origin. For authenticated requests, send `Authorization: Bearer <token>`. A single match ID, `demo`, is available.

| Method and route | Request and response | Authentication |
| --- | --- | --- |
| `GET /api/health` | `{"status":"ok"}` | Public |
| `GET /api/ready` | Instance ID, latest sequence, Redis and simulator state, and server clock for the latency test | Public |
| `GET /metrics` | Per-instance Prometheus metrics; restrict access at the proxy (the public Caddy route blocks access) | Private runtime |
| `POST /api/auth/signup` | `{email,password,name}` → `{token,user}` | Public |
| `POST /api/auth/login` | `{email,password}` → `{token,user}` | Public |
| `GET /api/matches` | `{matches}` with the live match and current score | Public |
| `GET /api/matches/demo` | A recent-ball snapshot, current scorecard, and active prediction target | Public |
| `GET /api/matches/demo/balls?since=44` | `{balls}` with every delivery after 44, oldest first. Omit `since` to start at 0. | Public |
| `GET /ws?matchId=demo&since=44` | WebSocket upgrade. Ball events have `type:"ball"` and an increasing integer `seq`. | Public |
| `POST /api/matches/demo/predictions` | `{innings,over,bucket}` → `{prediction}` | Fan or admin |
| `GET /api/matches/demo/leaderboard` | `{leaderboard}` with ranked point totals | Public |
| `POST /api/matches/demo/chat` | `{text}` → `{message}`. Moderation blocks return 422 and rate-limit blocks return 429. | Fan or admin |
| `POST /api/matches/demo/ask` | `{question}` → `{answer}` | Public |
| `POST /api/matches/demo/simulate` | Adds one delivery immediately and returns `{ball}` | Admin |

Over numbers in predictions are one-based. The open target is the next over whose first delivery has yet to be recorded. A wide or no-ball locks the over immediately. The score counts all runs, and only legal deliveries advance the over. Picks are unique per user, innings, and over. Exact buckets score 10 points and adjacent buckets score 3. If an innings ends mid-over, that over settles on the runs actually scored. Predictions for overs that never start are discarded. The leaderboard accumulates points across demo matches.

## Verification

```sh
npm test
npm run test:redis
npx playwright install chromium
npm run test:ui
```

`test:redis` starts a disposable Redis on loopback using `redis-server` or `REDIS_SERVER_BIN`. To use an existing test broker, set `TEST_REDIS_URL`. The tests launch two separate Node processes and use an isolated channel and temporary SQLite database. `CHROMIUM_PATH` can point the UI test at an existing Chromium executable.

- The contract suite covers auth, role restrictions, ball and score feeds, predictions, chat, grounded answers, and persisted three-highlight innings summaries.
- The Redis suite covers cross-node fan-out with polling disabled for the duration, concurrent writes and picks, shared limits, cross-node replay, broker outage fallback, simulator failover after a process exit, and background model work through a local HTTP provider stub. A local HTTP stub is not a real-provider test.
- The browser suite covers keyboard navigation, responsive layouts from 320 px, demo and wicket indicators, small-label contrast, and offline recovery after an older or failed score response.

See the [rubric audit](docs/rubric-audit.md), [current-source Compose load results](docs/source-preview-load.json), [cached-image baseline](docs/compose-load.json), and [native-process comparison](docs/loopback-load.json). Real-provider and public-URL testing remain review gates. The load command observes the simulator through the supplied URL and needs no administrator credentials.

The opt-in [`npm run test:provider`](docs/competition.md#local-verification-evidence) test requires explicitly supplied provider environment variables and is not run by `npm test`. It does not load `.env`.

## Operating limits

- Both gateways share one host and SQLite disk. This reduces moving parts for the demo. Either gateway can keep issuing balls if the other exits. Playback pauses if neither scheduler can write to the shared database.
- The demo keeps all deliveries and the fan-out log. Retention, storage monitoring, off-host backups, and a bounded historical API are needed for a long-running deployment.
- Q&A supports known English match-stat questions. A compatible model selects from answers computed from stored state. Without a provider, the app uses deterministic descriptions, answers, and rule-based chat moderation. Temporary commentary failures are retried twice without delaying the ball feed. When a configured moderation service is unavailable, messages are rejected until it recovers.
- The PWA keeps the most recent scorecard after an online visit. Wicket notifications require a connected tab and browser permission. Voice input depends on browser support.

The current match-day artwork is the original, locally authored [public/matchday.svg](public/matchday.svg).
