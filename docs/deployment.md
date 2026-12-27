# Public demo review

**Status:** The Vercel static frontend configuration is prepared. No backend host, database, paid provider, account, DNS, or site has been configured. The earlier paid proposal below is not selected for the current free-only approach.

## Earlier paid target proposal (not selected)

One DigitalOcean Basic Linux Droplet in Bangalore if capacity and region selection are approved, using the Regular 2 GiB, 2 vCPU plan listed at **$18/month** or **$0.02679/hour**. The topology runs two Node gateways with a shared simulator schedule, Redis and a Caddy HTTPS proxy. Both gateways read and write one durable SQLite WAL on the same host. Redis stays on an internal-only Docker network and needs no externally issued credential. Only Caddy publishes ports. The deployed proxy exposes the app over HTTPS, forwards WebSocket upgrades, and hides the private metrics endpoint. Choose the region based on the evaluators' location and measure the hosted result. [DigitalOcean Droplet pricing](https://www.digitalocean.com/pricing/droplets) · [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https)

## Review inputs and cost

| Item | Review decision |
| --- | --- |
| Host and region | Approve a cloud account, region, plan, and budget. Have SSH access and firewall control. |
| Domain | Approve a hostname and control its DNS records. An existing subdomain avoids a new registration purchase. |
| Admin | Choose a fresh admin email and a unique password. Supply both through an untracked deployment env file on the host. No demo password is checked in. |
| Model | Review a project-scoped key, provider, model and spending limits. One candidate is Groq's OpenAI-compatible endpoint `https://api.groq.com/openai/v1` with `openai/gpt-oss-120b`. Confirm model availability for the account and run commentary, answer and chat smoke checks with that key. |
| Chat data | The configured provider receives message text for moderation. Approve the provider and data-handling settings before accepting public chat. |

The model candidate lists **$0.33 per million input tokens** and **$0.71 per million output tokens**. For illustration, one call every 2.8 seconds at 180 input tokens and 60 output tokens including reasoning would cost about **$1.05 for an eight-hour demo** or **$94 per 30 days of continuous commentary**, before other AI calls, taxes or token variations. This is a usage scenario, based on assumed token counts. Review measured token use and set a spend limit before enabling the demo. Backups, domain registration, and excess transfer may add charges. [Groq models](https://console.groq.com/docs/models) · [Groq billing and spend limits](https://console.groq.com/docs/billing-faqs) · [DigitalOcean pricing](https://www.digitalocean.com/pricing/droplets)

## Local proof and pending checks

The [current-source Compose benchmark](source-preview-load.json) and [cached-image baseline](compose-load.json) exercised the loopback proxy, two gateway containers, shared SQLite named volume, and Redis 7.4.8. Both gateways reported Redis ready, and the proxy returned 404 for the metrics path. The disposable stack was removed after the benchmark. The [native-process benchmark](loopback-load.json) tested the same topology outside Docker. Both Compose files passed `docker compose config --quiet`.

The cache-only preview accepts exactly the existing local app image and the two already-present Docker Hub images:

| Service | Image |
| --- | --- |
| Both gateways | `krikbuzz-demo:local` |
| Redis | `docker.io/library/redis:7.4.8-alpine` |
| Caddy | `docker.io/library/caddy:2-alpine` |

```sh
docker image inspect krikbuzz-demo:local redis:7.4.8-alpine caddy:2-alpine >/dev/null
docker compose -f deploy/compose.yaml -f deploy/compose.source-preview.yaml up --no-build --pull never --wait
npm run test:load -- http://127.0.0.1:8080
```

The loopback source override mounts the current checkout over the cached app image. Use it only for local review. The public template expects an app image prepared from the reviewed source. The cached preview can run without the standalone Node base tag. A fresh build needs `docker.io/library/node:22-bookworm-slim` from Docker Hub and production dependencies from the npm registry through the lockfile. If a required cached image is absent under a no-download constraint, stop and report the missing image by tag.

Before opening public ports:

1. Review the host, region, hostname, model, environment variables, and deployment diff. Verify that secrets live outside source control, that the selected VM can keep time, and that no user data is copied from a developer's local database.
2. On the reviewed host, install Docker with Compose, copy the reviewed source, and set private file permissions on `deploy/demo.env`. Use `deploy/demo.env.example` as a template. Prepare the reviewed images on the target, then start the loopback Compose configuration and verify app readiness, simulator progress, shared writes, Redis, database permissions and proxy metrics isolation. Keep `match-data` intact when replacing containers. Back up SQLite with its online backup facility or take a consistent stopped snapshot of the data volume.
3. After approval to publish, point the hostname at the host and allow inbound TCP 80/443 to Caddy. Replace the loopback bindings with the reviewed override:

   ```sh
   docker compose --env-file deploy/demo.env \
     -f deploy/compose.yaml -f deploy/compose.public.yaml config --quiet
   docker compose --env-file deploy/demo.env \
     -f deploy/compose.yaml -f deploy/compose.public.yaml up --no-build --pull never -d
   ```

4. Check HTTPS, one continuous simulator, `/api/health`, model enrichment, an unknown-stat refusal and moderation. Install the PWA on a phone and check cached score access after disconnecting.
5. From an evaluator-relevant network, run the public benchmark:

   ```sh
   LOAD_REPORT=public-load.json npm run test:load -- https://YOUR-APPROVED-HOST
   ```

   The run requires 50 clients, two observed instance IDs, 12 common live deliveries, strictly ordered replay for five reconnects, and every sampled delivery below 1,000 ms. Save the public report and date with the review notes. No account or test-data mutations are required.

## Metrics and operations

Scrape `/metrics` from each container over the internal network or use `docker compose exec app-a node -e "fetch('http://127.0.0.1:3000/metrics').then(r => r.text()).then(console.log)"` with the same Compose flags used to start it. Use `/api/ready` to check Redis reachability and sequence progress. The proxy only uses `/api/health` for routing so durable polling continues during a broker outage. Track delivery lag, the number of clients and replayed balls, pending commentary, event-loop delay, Redis errors, backpressure disconnects, provider fallbacks, and moderation failures.

The public host would still be a shared failure domain. Either updated gateway can advance the shared delivery schedule when the other is stopped. The host and its SQLite disk remain shared dependencies. Provisioning, DNS, TLS issuance and live provider operation are pending endorsement and verification.

## Vercel frontend with a Node backend

Vercel hosts only the static frontend. The [vercel.json](../vercel.json) build runs `scripts/vercel-build.mjs`, writes the public backend origin into `public/backend-config.js`, and publishes `public/`. Set the Vercel build environment variable `KRIKBUZZ_BACKEND_ORIGIN` to the backend's HTTPS origin only, for example `https://api.example.com` (no path or trailing slash). This value is public configuration, not a secret. The browser uses that origin for API requests and connects to its `wss://` WebSocket endpoint. A missing or malformed value fails the Vercel build rather than producing a same-origin deployment that looks healthy but cannot reach the backend.

Run the existing Node service separately on a long-running host:

- Use Node.js 22.13 or later, install the locked production dependencies, and start `node src/server.js`.
- Set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` together on the backend to select the remote libSQL/Turso store. The exact Node dependency is [`@libsql/client@0.18.0`](https://www.npmjs.com/package/@libsql/client); startup creates missing tables, indexes and foreign-key enforcement triggers. Keep the auth token only in backend secrets. If both variables are omitted outside Render, the existing local `DB_PATH` SQLite store remains the default. No local database is automatically copied to Turso.
- Terminate TLS at the backend or a reverse proxy and forward WebSocket upgrades. The public endpoints must support HTTPS and WSS.
- Set `FRONTEND_ORIGIN` on the backend to exactly the Vercel origin, for example `https://accio-lemon.vercel.app` (no path or trailing slash). The backend allows same-origin requests plus this one configured cross-origin frontend; it does not send wildcard CORS headers. Browser API preflight is limited to GET/POST and the Authorization/Content-Type headers. The WebSocket handshake applies the same origin allowlist.
- If the Node service is behind a trusted proxy, set `TRUST_PROXY=1` only when it overwrites or safely appends the forwarded client address, host, and protocol headers.
- Review the existing simulator, admin bootstrap, optional model-provider, and monitoring requirements in this document before making the backend public. Do not place backend secrets in Vercel frontend build variables.

Set `KRIKBUZZ_BACKEND_ORIGIN` separately for Vercel Production and Preview environments as needed; each backend instance accepts only one configured frontend origin at a time. Preview domains must be explicitly configured on the backend before browser requests from them will work. A deployment that changes the frontend origin also requires updating `FRONTEND_ORIGIN` and restarting the backend.

Local and Compose deployments are unchanged: the checked-in frontend config leaves the backend origin empty, so the browser uses its own origin for both HTTP and WebSocket traffic. The frontend can cache its latest scorecard locally, but that does not make backend accounts, chat, predictions, match data, or simulator state durable; those remain the responsibility of the backend's configured durable store. Vercel does not run the simulator, serve the API, persist its data, or host the app's WebSocket service.

### Free-tier backend requirements

No backend host or database is provisioned by this project. Render Free services sleep after 15 minutes without inbound traffic and take about a minute to wake; their filesystems are ephemeral and lose local SQLite data on restarts and sleep. The server now refuses to start on Render unless both Turso/libSQL connection variables are configured, so it cannot quietly use ephemeral SQLite. See [Render free instance limits](https://render.com/docs/free) and [Render environment variables](https://render.com/docs/environment-variables).

Remote database transactions preserve the persisted schedule and match state across sleeps. The simulator pauses while Render sleeps; after wake it emits at most one overdue ball, then resumes the normal interval rather than trying to catch up. Clients disconnect during sleep and must reconnect; the existing sequence replay fills in committed balls after the backend wakes. First API/WebSocket attempts may see Render's startup delay, so the app can appear offline for about a minute. Metrics and other in-memory counters reset on process restart. See [Render's documented spin-down behavior](https://render.com/docs/free).

Turso's [current pricing page](https://turso.tech/pricing) lists a Free plan with 100 databases, 5 GB storage, 500 million rows read/month, 10 million rows written/month, 3 GB sync/month, and one-day point-in-time restore. Free databases are blocked after any single quota is exceeded, and deleted databases are not guaranteed recoverable. Recheck these terms before choosing it; this repository does not create a database or promise that any provider's free tier meets uptime, retention, backup, or usage needs. A single backend process needs no Redis. Multiple backend processes still require a shared broker for prompt event fan-out, while Turso remains the durable store. A Redis free tier is not a substitute for the database.

This app currently retains every ball and fan-out event indefinitely, so remote storage grows without a bound and can eventually hit the free storage/write quota. Adding retention would change historical ball queries and replay availability; choose and test a retention/export policy before treating a continuous public demo as sustainable.

The remote adapter uses the same parameterized SQLite-compatible SQL and transaction boundaries. Simulator schedule claims, match-state updates, deliveries, and replay-log inserts use one libSQL write transaction. In addition to table foreign keys, startup installs insert triggers because remote HTTP clients may not preserve SQLite's connection-scoped `PRAGMA foreign_keys` setting. The adapter has only been exercised against a mock client in this repository; a real Turso connection, database provisioning, authentication, quotas, and Render cold-start behavior remain untested.
