# Public demo review

**Status:** Deployment files are prepared. The work stopped before buying infrastructure, configuring credentials, pointing DNS, or publishing a site. The checked-in hostname is a placeholder.

## Proposed target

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
