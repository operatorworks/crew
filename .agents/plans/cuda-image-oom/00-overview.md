# Recover an image request after a CUDA context allocation failure

Status: Blocked (formal panel coverage). Planning only. The proposed change is a Spark worker reliability fix. A qualified image model should stay ready while the original request recovers from a transient context allocation failure. A successful retry must produce one result for the same operation.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-appropriate",
    "confirmation_digest": "3bb50e9247f3a2bdecd069a425f0d4cc27613641bb1cf45a6fbb6a064687f8cc",
    "confirmed_at": "2026-12-28T16:16:34Z"
  }
}
```

## Execution path

Today the Spark adapter acquires the shared lock, emits started and launches the isolated worker. A failed child with OOM text triggers exit 77 and a per-model fault. The daemon records a terminal receipt and the catalog drops model actions for a minute. The direct Turbo retry failed before Comfy could submit a graph. The original phone Turbo failure coincided with the same kernel diagnostics. Flux showed the same kernel error class. Its exact failing Python call is unknown.

The proposed adapter retries only a positively identified context allocation failure before any potentially effective inference submission. A successful retry remains inside the original daemon operation. Persistent startup failure consumes a bounded budget; it does not invalidate model qualification. Weight-loading and inference OOM retain their existing terminal behavior.

## Work order

1. [Classify startup failures](01-classify-startup.md) at each inference runtime’s process boundary.
2. [Recover the operation](02-recover-operation.md) with bounded fresh attempts under the existing lease.
3. [Verify and hand off](03-execution-handoff.md) with fault injection, cancellation, contention and qualification gates.

See the [incident record](research/incident.md) for verified timestamps and limitations and the [decision record](research/decision.md) for alternatives and review coverage. Crew and Switchboard require no production changes. No deployment or live GPU experiment occurred.

Opus and Sol reviewed packet SHA-256 `5018d464b6b7699ba362e9cec2e04e40e7f7b04b7700fe85fb248a3104790dcc`. Subsequent corrections and limits are documented in [refinement](research/refinement.md).
