# Rubric audit

Baseline: `c221086` plus the readability changes already in the workspace. The baseline `npm test` passed all nine tests. Its 50-client test observed 600 receives on one local server, with a 1.8 ms maximum on that run. The prior browser suite covered the offline scorecard and activity flows.

| Area | Baseline | Work for this pass |
| --- | --- | --- |
| Auth and roles (10) | Salted scrypt credentials, expiring opaque sessions, fan-only signup and admin-only simulation | Enforce shared auth throttling and verify sessions and roles across gateways |
| Ball log and score (12) | SQLite ball rows, persisted state, legal-ball accounting, extras, free hits and innings transitions | Allocate sequences inside the shared write transaction and test concurrent writers and restart consistency |
| Realtime (20) | Single-process WebSocket fan-out with ordered replay | Add Redis fan-out, durable catch-up, cross-node replay, latency metrics and a repeatable public-link test |
| Predictions (15) | Unique picks, lock and scoring within single-process assumptions | Serialize validation, insertion and settlement against writers on both instances |
| Chat (10) | Persistent chat, rolling rate limit, optional provider and local filter | Prove shared rate limits, cross-node events and fail-closed moderation with the provider configured |
| AI (18) | Match-derived answers and commentary options, stub provider tests, asynchronous commentary | Tighten unknown-stat refusals and coordinate persistent commentary jobs across nodes |
| Engineering (15) | Contract, unit and browser coverage, setup guide | Add two-process integration and load evidence, telemetry, deployment review, and a walkthrough |
| Bonus | Offline scorecard and optional voice input | Reverify mobile accessibility and offline replay, including production proxy requirements |

The hosted benchmark starts only after a target is approved and a public URL exists. Local latency evidence is recorded separately.

## Verification after the implementation

- All 10 contract and unit tests passed. The contract suite includes single-process WebSocket fan-out to 50 clients, durable restart, role restrictions, and cricket scoring rules.
- All 3 multi-process integration tests passed. They verify shared writes and limits, Redis fan-out, cross-gateway ordered replay, database recovery while Redis is unavailable, worker leases, and model moderation against an HTTP stub.
- Chromium passed sign-up, keyboard tabs and jump links, prediction settlement, moderated chat, responsive layout, offline reload from the service worker cache, and reconnect catch-up.
- The [Compose load report](compose-load.json) records the benchmark through the locally bound proxy, including all 600 receipts and five reconnects. The [public deployment review](deployment.md) covers the remaining hostname, TLS, real-provider smoke tests, and the public-URL benchmark.

## Match-day redesign and resilience pass

- The scorebook uses original SVG match-day artwork, a persistent demo label, recent-ball marks, and an emphasized latest delivery. The refreshed palette, PWA icon, and layout use local assets and system fonts.
- Eleven Node tests and four multi-process integration tests cover the previous contract plus an orderly live feed during commentary retries, upgrading commentary after restart, and automatic ball production after abruptly losing one same-host gateway.
- Chromium checked contrast for selected small labels, desktop and mobile widths from 320 px, prediction and chat interactions, live wicket emphasis, and the separate service-worker cache path. A late response could not overwrite a newer cached score, and both a server error and offline navigation recovered the saved score.
- The [current-source Compose benchmark](source-preview-load.json) uses read-only source mounts on the verified local images. The public URL, DNS, TLS, provider credentials, and hosted workload have not been exercised.
