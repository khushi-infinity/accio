# Evaluator walkthrough

## A fan reconnects

1. Both gateways can run the simulator. In a SQLite write transaction, a gateway claims a due slot and reads the latest materialized score. The next slot and delivery commit together, so competing gateways cannot double-produce and a surviving gateway can claim the next due slot. It derives the new delivery, assigns the next sequence, updates the scoreboard, settles any predictions, and appends the fan-out record before committing. SQLite WAL uses full synchronization.
2. After commit the writing process dispatches locally and publishes a wake-up on Redis. The second gateway reads the same durable event log in ID order. A 250 ms polling path recovers events if a process dies after commit, if Redis disconnects, or if a notification is missed. Redis payloads are signals. The event data comes from SQLite.
3. A socket connecting with `since=N` receives balls after `N` in sequence order. Batches yield after at most 128 rows. The gateway reads the ball high-water mark and fan-out watermark in the same database snapshot as its `ready` state. Live fan-out ignores events at or below that watermark for the new socket. This works when the new socket lands on a different gateway.
4. The browser detects gaps and deduplicates, and the server drops a socket that cannot drain its outgoing buffer. The browser can then reconnect using its last processed sequence. The scorecard cache holds a public snapshot without account tokens or chat. A slower response cannot replace a newer sequence, and server failures can use the saved scorecard.

For a quick demonstration, load the two-instance preview, open the app in Chromium, go offline, reload the cached scorecard, wait three balls, and reconnect. Then run `npm run test:load -- http://127.0.0.1:8080` for an automated cross-instance sample.

## A model gets a question or a ball

Every delivery is visible immediately with a verified line rendered using only recorded information. A SQLite job lease prevents the two gateways from requesting the same ball concurrently. The worker sends only the ball facts and valid phrasings to the model. A validated index selects the line, which is persisted and fanned out as a commentary update. Timeout or invalid model output keeps the factual line. A temporary provider outage queues up to two persistent retries, honoring the provider’s retry window within a bounded range. Expired leases allow unfinished work to be reclaimed. This design does not allow a model to add a number or a fictional observation.

Ask the Match resolves explicit intents from current and previous-innings batting and bowling, plus the latest delivery and chase state. It assembles the answers from stored numbers before contacting the model. Unsupported domains, ambiguous scopes and unknown players are refused without calling the provider. Try “Who is the top scorer?”, then “What was the average score at this ground in 2019?” and compare.

Chat moderation first checks a local abuse filter. When an LLM is configured, only a valid provider verdict can permit unblocked content. User message text is treated as data. A verdict of `BLOCK` returns 422. Provider failure returns 503, and neither outcome enters chat history. Both gateways share the five-attempt/10-second rolling limit.

## At 100,000 concurrent fans

The first likely limits are outbound socket bandwidth, per-connection memory, event-loop fan-out and reconnect traffic. With a 1.5 KiB ball frame every 2.8 seconds, 100,000 connections would consume about 55 MB/s for ball payloads alone, before TLS, TCP, chat or commentary. A single VM is the current availability and capacity boundary. SQLite's single writer, large unbounded historical responses, leaderboard aggregation, and shared volume also constrain expansion.

For multi-host capacity, use a replicated durable database or durable event stream, keep one authorized sequencer per match, and give gateway pools pooled cursors and backpressure. Keep Redis for notifications or use a durable broker where gateway lag warrants it. Bound replay pages for bulk clients, archive old histories, maintain leaderboard totals incrementally and use shared edge limits. Measure peak and sustained egress, event-loop delay, memory per connection, fan-out latency by region, and recovery after deliberately losing gateways.

## Reading the benchmark

The 50 clients connect to the same tested URL and check their instance IDs and each ball sequence. They measure the time from its timestamp immediately before storage to WebSocket receipt. Clock probes bound clock offset using the lowest round trip from five requests. The reported latency uses the conservative upper bound and assumes synchronized gateway clocks. The run requires every receipt to be below 1 second. Five clients then disconnect, miss at least three balls, and verify replay before the next live ball. A local result cannot account for public TLS, routing, user geography, or the capacity of a future host.
