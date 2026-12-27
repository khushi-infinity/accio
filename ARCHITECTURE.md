# Krikbuzz Live Architecture

This document describes the application's intended hosted topology and the same-origin local/Compose mode. It is based on tracked source and documentation; the repository's deployment guide describes the hosting configuration as prepared, not independently verified as live.

## System architecture

The browser receives a static single-page application from Vercel and talks to a long-running Node.js service for match APIs and live updates. The Render service uses Turso/libSQL for durable state; local and Compose runs default to SQLite.

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->
```mermaid
flowchart TD
    subgraph Client["Browser client"]
        Browser["Web application"]
        Cache["Service worker and local score cache"]
    end
    subgraph Vercel["Vercel static hosting"]
        Assets["HTML CSS JavaScript and PWA assets"]
        BackendConfig["Build-time backend origin"]
    end
    subgraph Render["Render Node service"]
        HttpApi["HTTP API"]
        WebSocket["WebSocket endpoint"]
        MatchLogic["Match rules and application logic"]
        Simulator["Persistent simulator scheduler"]
        Fanout["Durable event replay and fan-out"]
        StorageAdapter["Async storage adapter"]
    end
    subgraph Persistence["Persistent and coordination stores"]
        Turso[("Turso libSQL")]
        LocalSqlite[("Local SQLite")]
        Redis[("Optional Redis broker")]
    end
    subgraph Integrations["Optional external integration"]
        ModelApi["OpenAI-compatible model API"]
    end

    Browser -->|"loads static app"| Assets
    Assets -->|"loads public backend config"| BackendConfig
    Browser -->|"caches assets and score snapshot"| Cache
    Browser -->|"HTTPS API requests"| HttpApi
    Browser -->|"WSS live updates and replay"| WebSocket
    HttpApi -->|"routes requests"| MatchLogic
    WebSocket -->|"replays and streams events"| Fanout
    Simulator -->|"advances match"| MatchLogic
    MatchLogic -->|"transactional reads and writes"| StorageAdapter
    MatchLogic -->|"appends committed events"| Fanout
    Fanout -->|"reads durable event log"| StorageAdapter
    StorageAdapter -->|"hosted durable storage"| Turso
    StorageAdapter -.->|"local and Compose mode"| LocalSqlite
    Fanout -.->|"cross-instance notifications"| Redis
    MatchLogic -.->|"optional grounded generation and moderation"| ModelApi
```

### Deployment and request flow

1. Vercel serves static HTML, CSS, JavaScript, images, and the service worker. Its build writes the public backend origin into a generated frontend configuration file. Local and Compose deployments leave this origin unset and use same-origin requests.
2. The browser calls the Node service over HTTPS and opens a WSS connection for real-time events. The backend permits same-origin traffic and the single explicitly configured frontend origin; it does not use wildcard CORS.
3. The Node service serves HTTP API routes, manages WebSocket connections, applies match rules, and runs the simulator and background commentary work. It uses the configured persistent database as the source of truth.
4. Match delivery, match-state, simulator schedule, and fan-out event changes are written atomically. WebSocket replay reads committed deliveries by sequence before switching the client to live events.
5. With multiple backend processes, Redis can signal that another process has appended events. The durable fan-out log remains the source for replay; polling provides a fallback if Redis is unavailable. A single backend process does not require Redis.

### Technology stack

| Layer | Technology | Version | Purpose |
| --- | --- | --- | --- |
| Frontend | Static HTML, CSS, and browser JavaScript | No framework | Match centre, account interactions, predictions, chat, and score display |
| Frontend hosting | Vercel static output | Configured by `vercel.json` | Publishes the `public/` directory and injects the backend origin at build time |
| Browser offline support | Service worker, Cache API, and local storage | Browser APIs | Caches static assets and the latest public score snapshot |
| Backend runtime | Node.js ES modules | 22.13 or later | Long-running HTTP, simulator, background jobs, and WebSocket server |
| HTTP and WebSocket | Node HTTP server and `ws` | `ws` 8.23.0 | JSON API, origin checks, and live delivery/replay channel |
| Local persistence | Node `node:sqlite` | Bundled with Node.js | SQLite database with WAL, full synchronous writes, foreign keys, and serialized transactions |
| Hosted persistence | `@libsql/client` | 0.18.0 | SQLite-compatible remote database access and explicit read/write transactions |
| Optional event broker | Redis and `redis` client | Client 5.10.0 | Cross-instance event notifications; not the durable event store |
| Optional model integration | OpenAI-compatible chat completions API via `fetch` | Provider-defined | Constrained commentary selection, summaries, grounded answers, and moderation |
| Observability | In-process Prometheus text metrics | Project code | HTTP, simulator, replay, fan-out, commentary, WebSocket, and event-loop metrics |

### Component relationships

The transport layer separates public HTTP requests from live WebSocket delivery, while application logic shares the async store contract. Local SQLite and remote libSQL are alternative implementations; only one is selected for a running backend.

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->
```mermaid
flowchart LR
    subgraph cPresentation["Presentation"]
        cBrowser["Browser application"]
        cStatic["Vercel static assets"]
    end
    subgraph cTransport["Backend transport"]
        cOrigin["Origin and request checks"]
        cHttp["HTTP API routes"]
        cWs["WebSocket gateway"]
    end
    subgraph cApplication["Application logic"]
        cAuth["Authentication"]
        cMatch["Match and scoring rules"]
        cCommunity["Predictions and chat"]
        cSimulator["Simulator and commentary workers"]
        cAi["Grounded AI integration"]
    end
    subgraph cPersistence["Persistence and events"]
        cStore["Async store interface"]
        cSqlite["Local SQLite adapter"]
        cLibsql["Remote libSQL adapter"]
        cLog["Durable fan-out log"]
    end
    subgraph cOperations["Operations"]
        cRedis["Optional Redis notifications"]
        cMetrics["Prometheus metrics"]
    end

    cStatic -->|"serves app"| cBrowser
    cBrowser -->|"same-origin or configured origin"| cOrigin
    cOrigin -.->|"checks requests"| cHttp
    cOrigin -.->|"checks upgrades"| cWs
    cHttp -->|"dispatches routes"| cAuth
    cHttp -->|"reads and changes match"| cMatch
    cHttp -->|"handles user activity"| cCommunity
    cHttp -->|"asks grounded questions and moderates"| cAi
    cWs -->|"replays and subscribes"| cLog
    cSimulator -->|"advances match"| cMatch
    cSimulator -->|"claims jobs and records events"| cStore
    cMatch -->|"atomic state changes"| cStore
    cAuth -->|"users and sessions"| cStore
    cCommunity -->|"chat and predictions"| cStore
    cSimulator -->|"optional commentary and summaries"| cAi
    cLog -->|"persists and reads events"| cStore
    cStore -.->|"local configuration"| cSqlite
    cStore -.->|"hosted configuration"| cLibsql
    cRedis -.->|"signals other processes"| cLog
    cHttp -.->|"records request metrics"| cMetrics
    cSimulator -.->|"records job metrics"| cMetrics
```

## Data model

The database stores the current demo match and its history, user activity, and the durable event log. JSON payload/state columns retain evolving cricket detail while relational keys protect ownership and event references.

| Entity/table | Key fields | Relationships and purpose |
| --- | --- | --- |
| `users` | `id` primary key, unique `email`, `name`, password hash, `role` | Fan and admin identities; signup creates fans, while admin bootstrap is configured separately. |
| `sessions` | Hashed token primary key, `user_id`, `expires` | Each session references a user and expires after its lifetime. |
| `match_state` | `id` primary key, `seq`, serialized `state` | Stores the current match state and latest global delivery sequence for the demo. |
| `simulator_schedule` | `id` primary key, `due_at`, `last_instance` | A persisted schedule claim coordinates automatic delivery across backend processes. |
| `balls` | `seq` primary key, `innings`, serialized `payload`, `commentary`, `source` | Immutable delivery sequence and its score/event payload; commentary may be filled later. |
| `fanout` | Auto-increment `id`, nullable `ball_seq`, nullable `payload` | Ordered durable replay log; each row refers either to a ball or to a non-ball event payload. |
| `predictions` | Composite primary key `(user_id, innings, over)`, `bucket`, `points` | One user pick per over; references `users`. Points are settled from completed-over runs and the leaderboard is computed from settled picks. |
| `chat` | `id`, `user_id`, `text`, `at` | Persisted fan messages; each message references its author in `users`. |
| `chat_attempts` | `user_id`, `at` | Per-user short-window chat throttling; references `users`. |
| `summaries` | `innings` primary key, serialized `highlights` | Stores the latest generated or deterministic highlights for each innings. |
| `commentary_claims` | `seq`, `owner`, `until` | Temporary worker claim for a ball; `seq` references `balls`. |
| `commentary_retries` | `seq`, `attempts`, `due_at` | Retry schedule for commentary work; `seq` references `balls`. |
| `request_limits` | Composite primary key `(scope, identity)`, `window`, `count` | Persistent request counters for rate-limited endpoints. |

### Integrity and transaction boundaries

- SQLite enforces foreign keys on local connections. The remote adapter installs equivalent insert/update triggers because remote HTTP connections may not retain SQLite's connection-scoped foreign-key setting.
- The simulator's due-time claim, match state, delivery row, prediction settlement, summary, and corresponding fan-out events are committed in one write transaction where applicable. This prevents concurrent schedulers from committing the same due delivery and prevents event replay from observing half-written match state.
- Commentary claims and updates are also transactional. The event log stores references to ball rows where possible and self-contained payloads for chat, summary, leaderboard, and commentary updates.
- The local adapter uses a SQLite write-ahead log and a mutex around operations on its connection. The remote adapter uses explicit libSQL read or write transactions. The backend should not use a local SQLite file as a Render persistence substitute.

## Trade-offs and limitations

| Decision | Benefit | Cost or limitation |
| --- | --- | --- |
| Vercel serves only static assets; Render runs the Node service | Keeps the WebSocket server and simulator on a long-running Node runtime instead of treating them as serverless functions | Requires separate frontend/backend origins, HTTPS/WSS support, and an exact backend origin allowlist configuration |
| Turso/libSQL is the hosted source of truth | Persists accounts, match state, schedule, predictions, chat, and replay data across Render restarts | Free quotas can be exceeded; current retention is unbounded, and the real remote connection and quota behavior are not validated by repository tests |
| Local SQLite remains the default outside the Render guard | Preserves local development and Compose workflows without requiring remote credentials | A local database file is not suitable for Render's ephemeral filesystem or shared across separate hosts |
| A durable fan-out log is paired with optional Redis notifications | WebSocket replay remains based on persisted event sequence; Redis can reduce cross-process notification delay | Redis is an additional dependency for multi-process prompt fan-out; without it, polling is used |
| Render Free may sleep when idle | Allows a no-cost hosting target | The service can take about a minute to wake; WebSockets disconnect, the simulator pauses, and clients must reconnect. On wake the simulator processes at most one overdue delivery rather than catching up. |
| Ball and fan-out history are retained indefinitely | Supports historical score queries and sequence replay | Storage and write usage grow without bound. Retention or archival requires a product decision because it changes history and replay availability. |
| Optional model API is constrained by locally computed facts/options | Adds commentary, summaries, answers, or provider-backed moderation while keeping cricket calculations in application code | Provider outages use local fallback or can make moderation unavailable; configured providers receive the relevant user text and/or match facts. |
| The browser caches the latest public score snapshot | Preserves a recent score view after a network failure | It is not a durable backend store and does not preserve account, chat, prediction, or simulator state. Browser auth uses a bearer token stored in local storage. |
| Metrics are process-local | Simple instrumentation with no required metrics service | Counters reset after restart and `/metrics` should be protected by the hosting/proxy configuration. |

## Operational assumptions

- The hosted topology is Vercel static frontend, Render Node backend, and Turso/libSQL durable storage. Backend secrets belong in the backend host's secret configuration; this document contains no secret values.
- Render Free's documented sleep and ephemeral-filesystem behavior means the remote database configuration is required for safe startup. A sleep/wake cycle is an availability interruption even when committed data is durable.
- The frontend can cache its public score snapshot, but API and WebSocket availability depend on the Render service waking and the configured database being reachable.
- The checked-in deployment guide says host/database provisioning and live verification are pending. This document records the requested deployment architecture; it does not claim that a live Render-to-Turso connection, WSS path, or Vercel deployment has been independently tested.

## Source references

- [Deployment guide](docs/deployment.md) - frontend/backend split, CORS, Turso setup, and free-tier limitations.
- [Server](src/server.js) - HTTP routes, WebSocket replay, simulator transactions, origin checks, and Render storage guard.
- [Store](src/store.js) - schema, local SQLite behavior, libSQL adapter, and remote foreign-key triggers.
- [Fan-out](src/fanout.js) - durable event reads/writes, replay polling, and optional Redis notifications.
- [Authentication](src/auth.js) - users, password hashing, and persisted sessions.
- [Cricket rules](src/cricket.js) - match state, delivery progression, scoring, and predictions.
- [Frontend](public/app.js) and [service worker](public/sw.js) - backend origin selection, API/WebSocket client behavior, and score caching.
