# Competition evaluation

## Judge access

Open the [live simulated demo](https://accio-lemon.vercel.app). The free backend may be asleep after inactivity; allow about a minute for its first request or WebSocket connection to recover. You can view the match and use Ask without an account. A fan account is needed for chat and predictions.

### Sign up and verify sign-in

1. Select **Sign in** in the header, then select **Create an account**.
2. Enter a name, a valid-format email address, and a password of at least eight characters. Signup creates a fan account.
3. After signup, select **Sign out**. Select **Sign in** and use the same email and password to verify that login works.
4. Return to the match and try a prediction or fan chat.

There is no seeded judge or shared test login documented in the tracked project. Do not use or publish an administrator password for judging: public signup always creates a fan, and only an administrator can manually simulate a delivery.

## Local verification evidence

These checks run against local processes and isolated in-memory or temporary databases; they do not verify Vercel, Render, public networking, or a hosted database.

**Local run on 2026-12-27:** the isolated direct-Node run passed all 18 contract, cricket, libSQL mock-adapter, and Vercel tests. The 50-client test observed 600 deliveries with 2.3 ms worst local fan-out and passed its replay-order assertions. Redis integration was skipped because `redis-server` was unavailable on the whitelisted PATH; no install was attempted. The opt-in provider test, browser test, and hosted load test were not run.

- `npm test` runs the contract, cricket rules, libSQL mock-adapter, and Vercel build tests. The 50-client contract test asserts that all 12 sampled live deliveries reach each connected client in under one second, then checks replay of missed balls before the next live event. Its timing is local-only.
- `npm run test:redis` runs separate local Node processes against shared temporary SQLite and Redis. Leave `TEST_REDIS_URL` unset to have the test start its own loopback Redis. The suite verifies notifications across two gateways with database polling delayed, shared writes and predictions, subsecond local fan-out, and reconnect replay on the other gateway. Its provider fixture is a local HTTP stub, not a real AI provider.
- `npm run test:provider` is a separate, opt-in integration against the HTTPS endpoint configured in the process environment. It sends synthetic match facts, a benign moderation example, and the targeted-abuse fixture `You are a fool.` The fixture passes the local abuse filter, so the test asserts that it reaches the configured provider and receives `BLOCK`; the benign example must receive `ALLOW`. It also checks that commentary and summaries stay within precomputed choices, supported Q&A stays within score-derived answers, unsupported Q&A does not call the provider, and the innings summary has three items. This tests the provider classifier directly, not the chat API's persistence or deployed backend behavior.

The provider test requires `LLM_BASE_URL`, `LLM_MODEL`, and `LLM_API_KEY` in the process environment. It makes five provider requests (commentary, supported Q&A, ALLOW moderation, BLOCK moderation, and summary); unsupported Q&A makes none. It does not load `.env`, is not part of `npm test`, rejects loopback and non-HTTPS endpoints, and does not print the key. The test sends synthetic content to the configured endpoint; review that provider's data terms before running it. The script cannot independently prove that a non-loopback HTTPS endpoint belongs to a real provider, so verify the endpoint and model yourself. No real-provider test was run for this work because no provider credentials were supplied or accessed.

The 50-client test and Redis integration are separate local tests: the first uses one local backend, while the second uses two local backend processes and a local broker. Neither is a public load test. Do not describe either result as verification of the Vercel/Render deployment.

## Hosted smoke evidence and remaining checks

**Session observations on 2026-12-27:** Earlier in this session, the Render Free backend and Turso database were observed as provisioned, Vercel's backend origin was observed as configured, and both deployments reported ready. A single-client incognito smoke at the live demo showed an advancing match and grounded/refusing Ask responses, with a brief reconnect. No cloud settings or credentials were accessed for this documentation update.

These observations establish only a brief single-client smoke. They do not establish hosted 50-client subsecond fan-out, complete reconnect replay under load, two-node Redis behavior, a real model-provider call, or full deployment configuration. Grounded and refusing Ask responses can come from the local fact resolver and do not prove a model provider is configured. The tracked [deployment guide](deployment.md) still has a pending-provisioning status that conflicts with these observations; it was not edited as part of this update.

**Hosted load attempt (2026-12-27):** A bounded, clean-environment run of `scripts/load.mjs` against the single Render backend failed for fan 3 with `delivery order`: expected 901, received 902. It did not establish 50-client latency or replay success. The cause is not yet established; no deploy or rerun has been performed. Reading the backend may wake the simulator and advance persisted match state. A local replay-handoff patch passed two isolated loopback/in-memory regression tests for ordering and overflow; this does not verify the deployed backend or prove the hosted failure's cause.

For the free single-instance setup, the remaining checks are to confirm that Render is actually using Turso for persisted reads and writes, that the exact frontend-origin CORS and WSS path work, and that state survives a Render sleep/restart. A single backend process does not require Redis. Render's cold-start delay and Turso's finite free-tier quotas still apply; review [deployment limits](deployment.md#free-tier-backend-requirements), including unbounded ball and fan-out retention. These hosted checks were not run in this coding session.

For real-provider evidence, an operator must select and verify an OpenAI-compatible HTTPS provider/model, then supply `LLM_BASE_URL`, `LLM_MODEL`, and `LLM_API_KEY` through a secure process or hosting environment and review the provider's data terms. Configure these only on the backend. The operator can run `npm run test:provider` locally with those variables in the process environment; the test does not read `.env` or print the key. Do not paste credentials into chat, source, or shell command text. Record the verified provider, model, date, and result after running it. Its BLOCK case checks the real provider response through `createAI.moderate`, while the mock integration separately checks the chat route's 422 behavior; a real-provider chat persistence check and a hosted smoke test remain outstanding. No real-provider credentials were supplied or accessed, and no provider test was run.

## Development AI-tool usage log

This log covers AI assistance in the current coding conversation, not the optional AI features in the running application.

| Item | Confirmed record |
| --- | --- |
| Assistant/tool | An AI assistant using Copilot SDK in VS Code participated in this conversation. |
| Use | The assistant reviewed tracked project source, documentation, and tests, and contributed to local test and documentation changes. |
| Provider/model/version for the coding assistant | Unknown in this conversation; no model name or version is claimed. |
| Live application-provider calls during this work | None were made by the assistant. The local HTTP fixtures used by tests are mocks, not real-provider evidence. The opt-in provider test was not run. |
| Context and service handling | Tracked source excerpts were included in this Copilot session. The underlying model identity and service-side retention or training terms are unknown here. |
| Human review and AI contribution percentage | Not established by this conversation. Review the changes and any generated output before submission. |
