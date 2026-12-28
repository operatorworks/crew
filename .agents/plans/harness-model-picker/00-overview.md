# Harness and model selection for Create agent

Matt asked for a harness choice followed by a model choice. The phone currently shows one configured Claude profile. Changing the Swift picker alone would leave that account with one Claude choice. Discover the current, executable model for each available family on the server, then let the phone submit a typed selection. Show discovered images under **Image generation** in the same form. This is a product and service contract change. Implementation has not occurred.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-applicable",
    "confirmation_digest": "164e94368a97f21d16a6b3a77b1d870600bb0b0ebe44a961d588e0d03ca901a8",
    "confirmed_at": "2026-12-28T16:08:00Z"
  }
}
```

## Work order

1. [Discover and bind](01-discover-and-bind.md) covers account-scoped discovery, family selection, worker registration, and the OpenCode dependency.
2. [Catalog and phone](02-catalog-and-phone.md) covers eligibility, typed journal dispatch, image discovery and the two pickers.
3. [Execution handoff](03-execution-handoff.md) defines the service, isolated Spark and Mac acceptance gates.
4. [Decision record](research/decision.md) compares the independent proposals. [Research brief](research/brief.md) traces the existing filters.

Success means four selectable Claude families for an account with four executable families, exactly one latest eligible release per family, exact model execution for the created member, existing external routes still usable, and an image member created from discovered inventory on the same screen. Treat missing credentials or unavailable adapter discovery as scoped gaps. Never populate missing rows from the screenshot.

**Status: Blocked for full implementation acceptance.** The plan and independent refinement are complete. Crew can implement the two pickers, Claude discovery and configured-route preservation now. The Switchboard integration owner must identify released, account-matched discovery for OpenCode and Codex host-route subscriptions and demonstrate an exact selected-model turn before claiming latest-model coverage on those routes.

Opus, Sol and Astra reviewed snapshot 2eb0d44432792ce0b7bb306fd5493127487bb0b62247b2716903e0098ce797c2 (packet, numbered files and brief in that order). The [refinement dispositions](research/refinement/dispositions.md) identify the clarifications added afterward. Spark DNS was unavailable from the planning checkout. Mac UI and live provider acceptance are implementation gates.
