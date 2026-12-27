# Provider API keys for hosted members

Status: Ready. Design only; implementation has not occurred.

A paired Apple user selects a trusted provider template, enters a key once, and creates a member after the Crew worker reports that the selected model is runnable. The phone submits the key directly to its existing Crew HTTPS origin. Crew binds encrypted credentials to the owner, activates an owner-specific hosted profile and returns public readiness metadata. The Apple picker keeps external text profiles, qualified coding models and discovered image members together.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-appropriate",
    "confirmation_digest": "c0db73477621b104ac68c1c435e8a19cc556eb12d75d6217674efcaf4f54e16a",
    "confirmed_at": "2026-12-27T19:31:00Z"
  }
}
```

Implement directly without feature flags or compatibility shims. Keep the existing hosted provider capabilities and operator subscription configuration. ChatGPT subscription enrollment is a separate follow-up after merge to main. All changes belong in Crew. Machine-specific image qualification remains behind discovery. No Switchboard change, PR #91 merge or separate Spark backend repository is needed.

## Work packages

1. [Settings and secret storage](01-settings.md) defines the owner, wire contract, backup boundary and mutation semantics.
2. [Runtime activation](02-runtime.md) connects stored settings to real hosted pollers and confines credentials at execution.
3. [Apple](03-apple.md) covers secure entry, unknown outcomes and model selection.
4. [Execution handoff](04-execution-handoff.md) specifies test infrastructure, gates, rollback and evidence.

The current worker captures its profiles at import, and fresh runners independently import the configuration. A durable registration alone cannot prove readiness. The app's exact-body command journal makes it unsuitable for credential submission. See the [repository brief](research/brief.md) and [design decision](research/decision.md). The live installation inventory and actual provider entitlements remain deployment qualification inputs. Do not modify the live phone stack during implementation qualification.

Opus, Sol and Grok completed independent proposals, refinement and a focused follow-up. Final reviewed packet SHA-256: 04f1492b3b444245b1499843d797d08f9da0b75baf7f05fae93b136189912305. Subsequent local clarifications to runner packaging, recovery and account replacement are recorded in the [review dispositions](research/refinement/dispositions.md). Implementation starts with package 01. Live deployment and entitlement checks are execution gates.
