# Crew machine agents

$implementation-plan

Status: Ready. Planning only; implementation, deployment and pushing have not occurred. Plan base: `260312a0877e60288a7fbb6781dcdb1a3dbf2cd9`, branch `plan/crew-machine-agents`. Change type: cross-platform execution feature extending Crew's TypeScript job/service contract and adding a portable user agent package.

## Application context

```json
{
  "application_context": {
    "has_active_users": false,
    "backward_compatibility_required": false,
    "feature_flags": "not-appropriate",
    "confirmation_digest": "4246749a185bca24ed0ab74d930dadc659dedf192a634c1774483ecc938afde6",
    "confirmed_at": "2026-12-15T16:38:21Z"
  }
}
```

Matt supplied these prerequisites in the request; the timestamp records their capture in this session. No active users, no backward compatibility and no feature flags. Use a direct schema/API transition with explicit job-kind dispatch. Testing stays on the current Linux box. Changed generated Apple consumers require a real-Mac build before a future phase-1 push. Mac-agent lifecycle, signing and native execution require the later hardware checks listed in 03.

## Outcome and selected design

Matt's number-one goal, set December 15, 2026: Op and Matt address a machine with `@name`, submit work and receive its result. Start with `crew ask @spark "run the O3b test suite"`; later `crew ask @lunus "run the signed-loader check"`. Names here are logical registry aliases only. Actual network endpoints, OS accounts, local roots and credential values are private configuration and must not appear in this plan or committed proof evidence.

Extend Crew jobs with a machine variant. PostgreSQL owns intent, receipts, approvals, history, artifacts and callbacks. Temporal schedules reconciliation. An unprivileged agent on each machine polls Crew over HTTPS on the existing private WireGuard/Tailscale network and owns local process/session evidence. Keep the current privileged Linux broker intact. Reuse the restricted native CLI/application protocol and registered tool policy; do not create another coding model driver or grant a CLI an unchecked shell.

```text
Op / shell caller / HTTP tools / later MCP or Crew UI
  -> Crew gateway: scoped auth -> @alias registry -> existing job ledger
  -> Temporal reconciliation -> assigned attempt + single-use start permit
  <- machine agent's outbound HTTPS poll
     local policy -> named CLI session -> approved recipe in local workspace
  -> bounded events + artifacts + exit/cleanup evidence
  -> Crew job history + existing audit/outbox -> signed done POST
```

[Decision record](research/decision.md): Sol's existing-job design wins on state reuse, enforcement and recovery despite more initial schema work. Opus and Grok converge on outbound pull but propose separate task lifecycles; adopt their useful local-policy, packaging and webhook-migration details. Their supervision strategies differ; do not claim three fundamentally different transports.

## Repository facts driving the plan

- `README.md`, `docs/architecture.md` and `docs/native-clients.md` describe durable members/jobs, PostgreSQL and Temporal. Existing Python `contracts/execution.v1/schema.json` is not the modern TS job contract.
- `packages/client/src/jobs.ts`, `job-store.ts`, `job-api.ts` and `job-reconciliation.ts` provide receipts/events/control, but currently bind jobs to Pi members/episodes; machine jobs require explicit typed changes.
- `device-auth.ts` provides digest-backed revocation/enrollment patterns, but its existing bearer is owner-wide. `native-agents.ts` lists members; `hosts.ts` normalizes fetch targets. Neither is a machine registry.
- `job-broker-service.ts` requires root, protected Unix peers and Linux cgroups. `coding-backends.ts` verifies runtime/broker identity. A user agent must not weaken these constraints or forge their receipts.
- `codex.ts`, `trusted-native.ts` and `trusted-native-types.ts` expose registered application tool execution, while `codex-executable.ts` and the native launcher currently require Linux. Extract the seam and qualify platform launchers; do not assume Mac portability or agy compatibility.
- `webhooks.ts` already signs timestamp-dot-body and owns delivery retries, but the split signature headers, member envelope and terminal event source need extending. `webhook-target.ts` rejects private callbacks by default; add narrow operator grants.
- `deploy/vm/` provisions privileged reference services. Root `package.json` installs only on Linux. A separately packaged user daemon builds on shared contracts; the existing deployment installer is unsuitable for Mac user installation.

See [brief](research/brief.md) for line pointers, tests, evidence gaps and initial clean-worktree inventory.

## Success, scope and release gates

Phase 1 is one real @spark roundtrip: resolve, durable submit, restricted CLI/session, approved recipe, status/history, artifact retrieval, explicit cancel and signed callback. Phase 2 proves reliable generic bot use under restart and failure. Phase 3 qualifies real Macs and remaining CLIs. Phase 4 adds optional MCP/UI consumers. Each phase has a live receipt in 05. Local fixtures do not prove intended-machine deployment or real provider behavior.

Scope includes user lifecycle, registry, scoped auth, named local sessions, approvals/audit and durable callback delivery. Non-goals: bot-specific orchestration, SSH dispatch, a second task database, rebuilding the Linux broker, hostile same-account isolation, cross-machine session migration, fleet auto-provisioning and unattended Mac operation outside a login session.

Known risks: external CLIs may bypass native tool restrictions; user process managers do not guarantee the privileged broker's containment; Mac sign-in/TCC/Keychain and detach behavior need live checks; extending the job union affects generated clients and recovery inventory. Each has an explicit gate. Failure blocks the affected phase, never permits unrestricted fallback. No unresolved blocking product decision; non-blocking owner choices and defaults are in 05.

All proposed files/symbols are identified in the work files under existing parent directories. No external repository request is needed. Bot-side research and Matt's UI are prospective consumers of the generic HTTP contract.

## Documents and review evidence

- [01: Contracts and authority](01-contracts-and-authority.md): shared job/principal types, persistence, recovery and audit ownership.
- [02: Registry, transport and policy](02-registry-transport-and-policy.md): alias resolution, scoped auth and enforceable approvals.
- [03: Runner and installation](03-machine-runner-and-installation.md): sessions, launch journal, Linux service, Mac lifecycle and later hardware gates.
- [04: Callers and callbacks](04-caller-results-and-callbacks.md): shell/HTTP/MCP contract, artifacts and required HMAC POST.
- [05: Execution handoff](05-phases-and-execution-handoff.md): ordered phases, exact commands, proof matrix and release/rollback.

All three subscription CLI proposals completed; no native replacements. All three constructive refinements and the single focused follow-up completed; Grok required one retry after a background-service timeout in the first refinement. Material findings have source-backed dispositions in [refinement closure](research/refinement/dispositions.md). Source unchanged verification passed for the proposal panel. Planning observations: pinned Node is present; user manager reports degraded but is reachable. Sol ran the existing webhook-target suite and reported five passing tests; Opus reported a disposable successful user-scope probe. These do not qualify machine execution. The main local checks are document/hash/path checks; planned implementation suites have not run.

Reviewed packet SHA-256: f498d467291da2e7509112ce16d751b64c622564e63ee9e5bcf06c3cd193b307.

The reviewed numbered-file snapshot is [recorded here](research/refinement/followup-snapshot.json). Later local corrections adopt the reviewers' immutable-storage/API-projection recommendation and per-source callback error mapping; status/coverage text was then finalized. Those local corrections were checked against the named source and were not another independent panel snapshot. No implementation acceptance test or fleet deployment is claimed. No provider substitution occurred; CLI model identifiers/provenance are recorded in the redacted research artifacts, including Sol's unreported returned model identity.
