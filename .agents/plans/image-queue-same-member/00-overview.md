# Queue another image generation with the same member

Status: Ready for implementation after batch integration. Planning only.

On the Dec 28 phone release, a second POST encounters two independent barriers. The service rejects any unfinished row for the member, and migration 153 enforces the same rule with a unique partial index. The phone interprets a definitive capacity rejection as an editable draft and displays a settings notice. Earlier completed pictures do not occupy unfinished slots.

Apply queueing to both request widths. The selected delivery follows the batch integration, where every submission creates four candidates. Admit two full batches for one owner, including the same member, subject to global and storage capacity. A second accepted batch appears waiting and executes on the same source after earlier eligible work. Keep server-side image_operations as the sole execution queue.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-applicable",
    "confirmation_digest": "eb85ba9241e24a04fe6b389ffb63e23c98612a87b3e87af0ef4bd2f857adca7e",
    "confirmed_at": "2026-12-28T17:46:29Z"
  }
}
```

## Implementation order

- [Admission and dispatch](01-admission-and-dispatch.md) covers bounds, source claims and migration coordination.
- [Phone submission](02-phone.md) covers controls, receipts and recovery.
- [Execution handoff](03-execution-handoff.md) defines concurrency, gallery, migration and Mac qualification gates.
- [Decision record](research/decision.md) compares the alternatives and records review coverage.

Opus and Sol completed independent proposals and a fresh review of the selected plan. [Review dispositions and packet digest](research/refinement/dispositions.md) identify subsequent corrections.
