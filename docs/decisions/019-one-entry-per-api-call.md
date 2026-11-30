# ADR-019: One Entry per API Call

## Decision

The plugin sends **one queue entry per billed API call**. Up to 0.8.1 it sent one entry per turn and model, summed by `aggregateUsage` (ADR-008, ADR-013). `collectCalls`
dedupes the transcript by `message.id` (the last streaming artifact wins, the call keeps its first position) and returns one call per id, with exactly that call's
`message.usage`. Nothing is summed.

- **Advisor:** every `advisor_message` iteration (ADR-011) is a call of its own, with its own model and usage. Its key is `<message.id>#advisor<n>`, with `n` counting the
  advisor iterations only. Iterations carry no id of their own; in real transcripts their order (`message`, `advisor_message`, `message`) is the same in every artifact of a
  call, so the counter is stable.
- **Idempotency key:** `entryId(sessionId, callKey) = sha1("call|<sessionId>|<callKey>")`. Capture, catch-up and SubagentStop derive the same key for the same call. The
  `call|` prefix keeps it apart from every per-turn key `entryId(session, model, ids)` up to 0.8.1.
- **Non-finalized calls:** a call still non-finalized when captured is sent again by the SessionEnd catch-up (ADR-015) under the same `entry_id`; the backend keeps the larger
  value per column. The dormant `finalizedUsage` repair parameter (ADR-009) is removed.
- **Payload:** unchanged. The ingest JSON keeps its shape (`prompts[]` with `entry_id`, `session_id`, `model`, `usage`); only what an entry covers changes.
- **Turn segmentation stays** (`isTurnOriginEntry`, `findTurnOrigins`, ADR-015): it decides which calls a capture reads, not what an entry contains.

## Why

- **Prices depend on the single call.** Anthropic bills each API request on its own; a long-prompt tier (prices "for prompts over 100,000 tokens") applies to one request's
  input — input, cache reads and cache writes. A turn makes several calls, each sending the whole context again: in a sample of 254 turns of real transcripts a turn had
  3 calls in the median, 5.2 on average, 11 at the 90th and 35 at the 99th percentile; 66 % of the calls had more than 100,000 input tokens. A turn's sum says nothing
  about whether any of its calls was long — 10 calls of 30,000 tokens sum to 300,000.
- **No threshold in the plugin.** With calls, the backend classifies each record by its own size and decides which tier is billed; a new or changed threshold is a backend
  change only, not a rollout to every installation.
- **Simpler than the alternatives.** Sending the per-call prompt size next to a sum cannot be priced (a turn mixes short and long calls); classifying in the plugin needs the
  thresholds there. Per call, nothing is grouped by model, and an advisor iteration of the executor's own model cannot collide with it.

## Consequences

- About five times as many queue files and records. `FLUSH_BATCH_SIZE` (500) stays far below the backend's 5,000 per report.
- **Double counting during the update from 0.8.1, bounded:** turns a 0.8.1 `Stop` sent as per-turn entries and the SessionEnd catch-up of the same session sends again as
  per-call entries are counted twice — once per installation, at most `CATCH_UP_MAX_TURNS` turns. Accepted.
- Within one plugin version every path derives the same key for a call, so re-sends dedupe.
- **Advisor calls stay a small sum:** the flat `message.usage` of an executor call that consulted the advisor sums its executor iterations (`type: "message"`), which are
  separate sampling steps server-side. For the prompt length that entry is a sum again. Rare, and the transcript offers nothing finer.
