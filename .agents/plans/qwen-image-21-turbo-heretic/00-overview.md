# Qwen-Image 2.1 Turbo Heretic

Status: Blocked for runtime implementation. Planning only.

Offer the verified Turbo installation as a second selectable image crew member. The model host decides which actions it can execute. The daemon publishes those capabilities, Crew binds an owner-scoped profile and dispatches jobs, and Switchboard needs no change. Acceptance requires distinct identities, real generation with the Turbo schedule, independent evidence for any offered edit, and safe refusal under memory contention.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-applicable",
    "confirmation_digest": "80246f436c91c2c68e93e07bff02dc5a69e502f262e49763161c7d69ec39c15f",
    "confirmed_at": "2026-12-28T17:02:00Z"
  }
}
```

## Work order

- [Private backend](01-private-backend.md) covers repository ownership, artifact verification, action qualification and resource admission.
- [Discovery](02-discovery.md) follows the existing catalog-to-member path and defines cutover behavior.
- [Execution handoff](03-execution-handoff.md) lists offline fixtures, opt-in live gates and withdrawal.
- [Decision record](research/decision.md) records the design and review findings.

Operatorworks must create the private backend repository before backend implementation can land. Compy must verify the archive and staged runtime tree before exact component selection, fit, settings, quality or edit support can be qualified. Generic fixture tests can proceed independently at implementation time. No deployment, feature flag or compatibility migration is required for planning.
Opus and Sol reviewed packet SHA-256 ec54584f47918bfe1fa575fa8456916194ff24b33c6a1a7395a28d59a8cc0a63. The linked decision records corrections applied after review.
