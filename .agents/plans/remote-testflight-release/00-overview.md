# OP-37 · Remote iOS TestFlight releases

Status: Planned. Implementation and release qualification are pending.

Build from the integrated main commit containing hosted-member creation. Two changes are needed: use native pointer activation in macOS UI tests and expose the existing release prerequisites through a read-only preflight with a fresh-clone runbook. The same procedure must work from either eligible Mac without selecting a machine by name or model.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-applicable",
    "confirmation_digest": "6d0ec32844e23ecb2980d2c65122536fadb387f7fb71b852e2197e1196f64512",
    "confirmed_at": "2026-12-28T13:13:44Z"
  }
}
```

## Work order

- [UI activation](01-ui-activation.md) restores the six shared journeys without a diagnostic exception.
- [Remote release](02-remote-release.md) moves from a clean SHA through read-only inventory, three native destinations, unsigned compile and verified local export. It defines the later operator upload boundary.
- [Execution handoff](03-execution-handoff.md) separates disposable Spark integration, native qualification, signing proof and implementation review.
- [Design decision](research/decision.md) records planning review and its scope.

The release-readiness question remains open until an authorized local export succeeds in the intended remote session. A signed-in account, an older IPA and simulator passes each answer a different question. No production backend, schema, model-selection logic or CI runner changes are called for.

Baseline da87ccc8 is the main commit for “Restore hosted crew members alongside image generation” (#118). CrewAgentForm in CrewForms.swift renders workspace.registeredProfiles alongside ready coding and image options, then passes the selected engine and profile to createAgent. Use this as the source baseline for the release. A passing test on the older TestFlight branch cannot demonstrate that the installed binary contains this change.
