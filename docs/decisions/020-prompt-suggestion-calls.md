# ADR-020: Prompt Suggestion Calls from the Cache Footprint

## Decision

After a main turn ends with `end_turn`, Claude Code makes one more API call of the same model to suggest the user's next prompt. It never appears in the transcript.
The plugin recognizes it by the cache the next turn's first call N reads, and writes it as an entry of its own (ADR-019).

- E is the last call before a turn origin, N the first call after it. A suggestion ran if `stop_reason` of E is `end_turn`, E and N have the same model, E has output tokens,
  and `N.cache_read == E.cache_read + E.cache_creation + E.output`. Otherwise nothing is written.
- The entry: E's model and timestamp; `cache_read = E.cache_read + E.cache_creation`; `cache_creation = ephemeral_1h = E.output`; `input = 506`; `output = 20`.
- Key `<E.message.id>#suggestion`. `capture()` writes it for the previous turn, `catchUpCapture()` for each turn it reads; both derive the same `entry_id`.
- The entry is not marked as reconstructed: the payload looks like any other call.

## Why

- The suggestion re-reads the whole context; in the measured transcripts it ran after 83 % of turn ends, about 8 % on top of the captured cost.
- The formula was measured with Claude Code's OpenTelemetry events (`query_source=prompt_suggestion`) and matched every sample. Cache tokens follow from E exactly;
  `input` was constant, `output` varied between 14 and 30 — the price of that difference is negligible.
- The transcript alone suffices: no local collector, no further setup.

## Consequences

- Undecidable cases are lost: the cache expired before the next prompt, a model change, a compaction in between, and the last turn of a session.
- A suggestion becomes visible one turn late. A session's last suggestion is never captured.
- If Claude Code changes the suggestion's prompt or caching, `input` or the formula goes stale; then they have to be measured again.
- Compaction calls (`query_source=compact`) are also absent from the transcript and stay uncaptured.
