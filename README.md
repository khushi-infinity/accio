# Krikbuzz Live

A mobile-first cricket match centre for an always-live India vs Australia T20 simulation. The simulator starts from a seeded innings, adds a delivery every 2.8 seconds, and starts a new match after each chase. The `demo` match ID and delivery sequence carry across innings, matches, and server restarts.

## Local setup

Use Node.js 22.13 or later and npm.

```sh
npm ci
cp .env.example .env
npm start
```

Open [localhost:3000](http://localhost:3000). You can watch and ask questions as a guest. Create a fan account in the app to post chat messages and submit predictions.

- Set `PORT`, `HOST`, or `DB_PATH` in `.env` to change where the server listens or stores data. The default database is `data/krikbuzz.sqlite`. Keep the data directory on a persistent volume for a hosted instance.
- Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before starting to create an administrator. Use an email that is not already registered as a fan. The bootstrap variables provision a new user. For an existing administrator, editing the variables does not rotate the password. Signup always creates a fan.
- Set `LLM_BASE_URL`, `LLM_MODEL`, and `LLM_API_KEY` for an OpenAI-compatible chat completions provider. The base URL includes the provider's version prefix, such as `https://api.openai.com/v1`. For a local compatible endpoint that requires no key, set the URL and model. Supplying only an OpenAI API key defaults to OpenAI and `gpt-4o-mini`.
- Serve the app behind HTTPS with WebSocket upgrades enabled for public hosting. Set `TRUST_PROXY=1` only behind a trusted proxy that overwrites or safely appends the client address to `X-Forwarded-For`. Outside localhost, HTTPS is also required for the service worker and wicket notifications.

## API

JSON requests and responses use the same origin as the website. For authenticated requests send `Authorization: Bearer <token>`. A single match ID, `demo`, is available.

| Method and route | Request and response | Authentication |
| --- | --- | --- |
| `GET /api/health` | `{"status":"ok"}` | Public |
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

Over numbers in predictions are one-based. The open target is the next over whose first delivery has yet to be recorded. A wide or no-ball locks the over immediately. The score counts all runs, and only legal deliveries advance the over. Picks are unique per user, innings and over. Exact buckets score 10 points and adjacent buckets score 3. If an innings ends mid-over, that over settles on the runs actually scored. Predictions for overs that never start are discarded. The leaderboard accumulates points across demo matches.

## Walkthrough

### Reconnect and replay

The server commits the ball, match state, and any settled predictions in one SQLite transaction. After the commit it broadcasts the delivery. A fan who last processed sequence `N` sends `since=N`. The server replays in batches of 128, keeping that socket out of live fan-out until its cursor reaches the current sequence. It then switches the socket to live delivery and sends `ready`. The browser ignores duplicates and reconnects if it sees a gap. Separate `commentary`, `chat`, `leaderboard`, and `summary` events carry their own payloads.

### Grounded AI

The server computes match facts from persisted deliveries and current state. For live commentary, the ball is broadcast immediately with a factual line. A background model request selects a line from a catalogue made from that delivery alone, then the server stores and publishes the selected line. For Q&A, the server recognizes supported questions and constructs candidate answers from the scorecard. The model can choose a candidate by index. Its free-form output never becomes an answer, so it cannot add runs, wickets or player names. Unsupported questions get an explicit refusal. At the innings break the server derives three highlights, and a configured model can order them.

Chat runs through a local abuse filter, then a configured model checks the message. Rate limiting counts attempts, including blocked messages, and allows at most five per signed-in user in a rolling 10-second window. When a configured moderation provider fails, chat temporarily returns 503. If no provider is configured, local commentary, factual Q&A, highlights, and rule-based moderation keep the demo usable. Test the chosen provider with real traffic before relying on that moderation setup.

### At 100,000 fans

The first limits on this design are one process's WebSocket fan-out loop, socket and memory limits, and network egress. Large replay responses and reconnect storms amplify those costs. A scaled deployment would keep one sequencer, use a durable database or event stream for replay, publish committed events through a broker such as Redis, and distribute sockets across several gateways. It would also need shared rate limits, IP-aware edge protection, replay and backpressure metrics, and a load test against the hosted deployment.

## Verification

```sh
npm test
npx playwright install chromium
npm run test:ui
```

The automated suites cover the API contract, auth and role boundaries, cricket scoring, prediction settlement, moderation and chat rate limits, database restart, model guardrails, and reconnect replay. The fan-out test measures 12 deliveries across 50 simultaneous loopback WebSocket clients and checks every receipt against the 1-second budget. The Chromium test covers sign-up, keyboard-operated tabs, predictions, chat, the offline scorecard, reconnect catch-up, and the mobile viewport. Set `CHROMIUM_PATH` to use an existing browser executable.

## Remaining limits

- This project runs in one Node process with SQLite. Redis, multi-instance operation, a public deployment, and internet latency testing are outside the current implementation.
- Model requests were tested with a stub provider. A live provider requires its own credentials. Without one, the moderation rules have limited coverage of languages and obfuscated language, and Q&A covers supported match facts in English.
- The PWA keeps the latest available scorecard after a successful online visit. Wicket notifications require an open, connected app and browser permission. Voice input is offered where the browser provides speech recognition.
- The demo keeps all deliveries so any cursor can replay. Long-running production use would need a retention and archival policy, bounded responses, and broader protection for public endpoints. The simulation covers common delivery outcomes, including extras and free hits, with a simplified dismissal and bowling model.

The stadium background is [public/stadium.jpg](public/stadium.jpg). It was generated with the built-in imagegen tool using the prompt “Wide cinematic 3:1 photo for a live cricket scorecard background. Realistic open oval modern Indian cricket stadium at late blue hour from the grandstands, panoramic oval stands sweeping across the frame, distant small perfectly white bright stadium floodlights mostly on the far right, atmospheric deep navy sky with a trace of teal, the cricket grass and pitch visible low in the right side. Left half naturally dark and simple for overlay, no fake UI, no graphics, no lettering, no logos, no readable signs, no close people. Rich authentic sports broadcast photography, dark moody restrained exposure, horizontal widescreen.”
