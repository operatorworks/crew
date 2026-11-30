# Trusted Codex application context and registered tools

Status: Blocked — model support scope awaits user confirmation. Implementation had not occurred at this planning snapshot.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-appropriate",
    "confirmed_at": "2026-11-30T19:50:55Z",
    "confirmation_digest": "1ce6b209ca894343427f75eeea35726acb63ddcf8b824fc68bdefc7a4589f16d"
  }
}
```

The user confirmed no active users, no backward compatibility requirement, and no feature flags. The confirmation was recorded at the timestamp above. Preserve ordinary member and Claude/Pi behavior; reject old trusted Codex checkpoints explicitly rather than introducing migration scaffolding.

## Outcome and scope

Implement hub request [crew-r-gzqm](https://github.com/mattsp1290/hub/blob/main/projects/crew/requests/crew-r-gzqm-support-codex-in-the-trusted-application-context-and.md), owned by Crew and tracked by execution issue crew-3v97. Change type: backend integration plus qualification and public capability documentation. No external dependency blocks the selected design: vendored Switchboard 55e04a1 already exposes the required public interface. No new repository, service, observer authority, provider fallback, database migration or live-account deployment is proposed.

Success means a Codex backend request with zero or more registered tools preserves the existing trusted store's authorization, generation, effect receipt and recovery guarantees. Real locked 0.169.0 app-server tests must prove only the registered catalog is visible on fresh/restored sessions, and retained Claude/Pi and ordinary Codex tests must pass. All eight request criteria map to [qualification](02-qualification.md).

## Repository facts and target design

At origin/main 72bcd1f, both trusted runners refuse Codex although engineTraits.codex.trustedContext is true. The member driver already owns the Switchboard adapter, isolated launcher, private storage, scoped credential routes, transcripts, checkpoints and usage baseline. Reuse that executor through separate member/application entrypoints and an internal discriminated lane input. Do not expose arbitrary launcher policy through the public member input.

The real empty-catalog probe found builtInTools:[] alone still exposes request_user_input. A second disposable probe with tools.experimental_request_user_input.enabled=false and tools.update_plan.enabled=false passed fresh/restored empty catalogs. These are trusted-only native restriction settings, not rollout feature flags. Keep the member settings intact.

Switchboard reports tool delivery as unknown even after a completed native item. Trusted Codex continuations report unknown effect and delivery knowledge. Store receipts may be completed and released while acknowledged=false. Do not infer provider durability from local reply writes or a successful final model response.

Flow: authenticated backend → TrustedContextStore open/submit/begin/admitted → shared bounded trusted-native boundary → trusted-codex mapping → one Codex executor/host adapter → bounded dispatch → existing store validation/current authorization/receipt/release → private final text and usage → existing usage write → generation/authorization-checked store commit/result. No speculative text goes to observers.

Keep the existing codex/<ownerDigest>/<memberId>/<nativeThreadId> storage layout: trusted generations already receive distinct UUIDs and refuse legacy member turns. Distinguish application checkpoint state with a strict tagged envelope and policy digest; require a native fingerprint. Missing, mismatched, unsupported or absent-on-existing-storage state must fail, with no retry that creates a replacement thread.

See [decision record](research/decision.md) for independent approaches, scoring, convergence and adopted ideas. Opus, Sol and Grok completed the current proposals and final constructive refinement via their subscription CLIs. Grok's first refinement timed out; the documented longer-timeout retry completed. No native substitutions. Final reviewed packet SHA-256: 4107212eb2fc7cb06a966261f4f6d3cce4a537a3cf9cbdfde978f8bfda3f89fa. Later local changes only record readiness and clarify accepted test sequencing/proxy/retention details; they do not change the reviewed architecture or boundaries. Full reports and immutable packets are preserved in the local evidence archive identified by research/evidence-index.md. Baseline build and 30 trusted tests passed; these baseline tests include Codex refusal and do not prove support. Two disposable native probes were run; all production qualification remains proposed.

## Risks, gates and rollback

Original planning gates passed: three current proposals, bounded alternative exploration and three final constructive refinements completed. During implementation, newer models failed the native isolation gate. The user must choose qualified gpt-5.4-only support or require broader runtime/adapter work before merge. This is the only current product blocker; technical work and draft review can continue. See [implementation evidence](research/implementation-deviations.md). Native catalog isolation is a hard integration gate. The refined plan also bounds pending native text per delta and rejects combined checkpoint/volume loss using existing same-generation completed-request history before claim. The driver change touches order-sensitive transcript and teardown code; preserve their structure and run member regressions. Recovery is conservative about effects and delivery. No exactly-once promise is added.

No rollout flag or data conversion. Roll back the branch deployment to the earlier service revision; that revision refuses trusted Codex. Stop trusted workers and reconcile/rotate native state before retrying, retaining receipts and request fences. Do not restore an older checkpoint over advanced native history.

Existing unrelated .agents/plans/typescript-pi-ag-ui content is untracked user work and must remain intact and excluded. Use an isolated checkout for implementation/review if necessary to meet the gauntlet clean-worktree requirement. The user authorized branch, commits, pushes, both review phases, correctness approval and merge/push main. Merge and request fulfillment remain blocked on the pending model-scope clarification in implementation-deviations.md.

## Document map

1. [01 — Native execution and authority](01-native-execution.md): lane types, checkpoint contract and durable boundary.
2. [02 — Qualification](02-qualification.md): exact request coverage, fixture cases and regression gates.
3. [03 — Public contract and recovery](03-public-contract.md): capability schema, documentation and operator recovery.
4. [04 — Execution handoff](04-execution-handoff.md): implementation order and review/merge completion.

## Verified evidence and first action

Baseline build and 30 trusted tests passed. Disposable real-native probes proved empty and nonempty catalogs on fresh/restored sessions, arbitrary lookup_context mapping with an 86-byte opaque identity, and explicit unsupported results for forced shell/plan/image/user-input calls. These are planning experiments, not production implementation qualification. Implement [W1](01-native-execution.md), then run the production matrix in W2 before publishing Codex support.
