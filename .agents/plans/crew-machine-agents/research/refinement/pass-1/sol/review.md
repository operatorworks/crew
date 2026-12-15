# Redacted full refinement

Keep the selected architecture. The checkout supports extending Crew’s job authority and Temporal reconciliation while preserving the privileged broker. The plan needs the corrections below before implementation handoff.

Reviewed the normalized brief, all six numbered documents, and source at `260312a0877e60288a7fbb6781dcdb1a3dbf2cd9`. No files changed, tests run, implementation, provisioning, commits, or pushes. No decision document, proposal/refinement reports, or recursive panel were consulted.

References such as `01:13` mean document `01-contracts-and-authority.md`, line 13; likewise for `00`–`05`.

**Blocking findings**

1. **Make the shared job migration explicit enough to preserve existing persisted evidence.**
   **Plan:** `01:13–15,36`. **Source:** `packages/client/src/jobs.ts:39,53,127`; `src/service/job-store.ts:68,155`; `src/service/sql/074-job-episode-sources.sql:23`; `src/service/sql/077-job-repository-bindings.sql:57`. Jobs, nested historical state events, and receipts contain their current JSON shapes. Some bound command rows reject every update. Backfilling only the new SQL discriminator leaves historical reads/replay incompatible; rewriting receipts can hit the immutable-command trigger.
   **Smallest correction:** enumerate every persisted representation requiring migration, preserve IDs/sequences/payload digests, and specify controlled migration treatment for protected command rows. Explicitly retain the active-episode FK through the machine manifest.
   **Acceptance:** migrate a database containing coding history, receipts and repository-bound commands; list, snapshot, history and replay still work under the new strict schemas.

2. **Specify database invariants and durable submitting-principal ownership.**
   **Plan:** `01:13–15,25`; `02:22–25`. **Source:** `src/service/sql/047-coding-job-store.sql:1,26`; `src/service/job-store.ts:20,48,68`; `src/service/audit.ts:153,166,174`. A child FK does not require every machine job to have a binding or exclude coding jobs from that table. Existing replay is owner-scoped, and audit attribution defaults to owner/system. Receipt attribution alone does not define which caller owns a job.
   **Smallest correction:** specify kind/binding cardinality enforcement, owner-qualified machine/caller/subscription FKs, exactly one command-principal variant, and an immutable originating principal for machine jobs. Authorize before replay and preserve actual caller/machine attribution in audit.
   **Acceptance:** reject missing/wrong-kind/cross-owner bindings and invalid principal combinations; one caller cannot replay, read or cancel another caller’s job unless explicitly granted access.

3. **Extend durable effect identity to each recipe invocation.**
   **Plan:** `02:33`; `03:17–24,28`. **Source:** `src/service/codex.ts:442,457`; `src/service/trusted-native.ts:47–60`. The adapter dispatches identified native tool calls, but its duplicate tracking is in memory. A single-use CLI start permit does not prevent a recipe from running twice after a crash between execution and result persistence.
   **Smallest correction:** add a durable action record keyed by attempt, native-call ID and request digest. Bind approval/release, prepared process scope, result and delivery acknowledgement to that record. Replayed calls return retained results; uncertain effects require reconciliation.
   **Acceptance:** crash before execution, after execution and before result delivery; each case produces one known invocation or explicit uncertainty, never automatic re-execution. Require this before phase 1 ships.

4. **Define terminal evidence for unstarted work and authoritative recipe success.**
   **Plan:** `01:19`; `02:11`; `03:22,26`; `04:18`. **Source:** `src/service/codex.ts:420,445,469` shows that a completed model turn can contain no recipe call or receive an error result. Also, rejected or cancelled-before-start work has no process exit to satisfy `03:22`.
   **Failure mode:** an unstarted job cannot settle, or a successful CLI/model turn is mistaken for a successful test suite.
   **Smallest correction:** define evidence variants for known-unstarted, started-and-cleaned, and unknown execution. Derive success from required recipe execution and its recorded exit/result; retain model prose separately. A consumed/expired permit alone cannot establish “unstarted.”
   **Acceptance:** refusal and pre-start cancellation settle without fabricated exit evidence; no-call and failed-recipe turns cannot succeed; uncertain start/cancel remains reserved and produces no terminal-success callback.

5. **Specify selected-subscription routing and terminal-source uniqueness.**
   **Plan:** `01:19,27`; `04:28–30`. **Source:** `src/service/webhooks.ts:483–497` currently fans an event to all matching enabled owner endpoints; `webhooks.ts:113–128` also supports unsigned formats. Delivery deduplication does not deduplicate multiple terminal audit sources.
   **Smallest correction:** require a scoped, signed Crew-format subscription for the requested done callback; route using the job’s immutable subscription binding. Define one unique terminal audit fact per owner/job, referencing the final job-event sequence, then retain endpoint/event delivery deduplication. Make settled machine jobs immutable; subsequent turns use a new job with the same qualified session.
   **Acceptance:** two subscriptions receive only their selected jobs; repeated/conflicting completion reports cannot create a second terminal fact; retries preserve event ID/body and use the exact configurable combined header.

6. **Fit the callback artifact description within the existing pipeline’s byte limits.**
   **Plan:** `04:20,30,48`. **Source:** `src/service/webhooks.ts:137–143` silently rejects bodies above 800 bytes; `src/service/sql/032-webhooks.sql:104` caps stored bodies at 1,024 bytes; audit payloads are capped at 1,024 bytes in `021-audit.sql:23`. Sixteen artifact UUID/digest pairs exceed 1,600 bytes before JSON overhead.
   **Failure mode:** a valid completed job silently loses its callback, or terminal persistence fails if the full manifest enters audit.
   **Smallest correction:** send an immutable artifact-manifest ID and digest, with artifacts available through the authenticated read contract. Keep audit facts compact and specify the resulting byte budget.
   **Acceptance:** a maximum-artifact job produces one signed callback; oversized bodies are rejected observably rather than discarded during fan-out.

**Concrete improvements**

7. **Name the Temporal worker integration and shared regression gates.**
   **Plan:** `01:27–28`; `05:22–49`. **Source:** `src/service/worker.ts:49–58` registers only coding/watch workers; `job-reconciliation.ts:15` starts only `codingJob`. The existing shared-job suites appear in `.github/workflows/rootless-runtime.yml:243` but are absent from the listed npm gates.
   **Correction:** add worker registration, activities, queue, health and shutdown integration to package 1. Add exact local commands for affected existing job-store/commands/reconciliation/observation/HTTP/stop-proof suites, using the disposable fixture harness where applicable.
   **Acceptance:** the real service executes and reconciles a machine job through Temporal, and the affected existing coding-job tests pass locally.

8. **Complete the artifact and callback-status read contracts.**
   **Plan:** `04:13,22,42`. **Source:** `src/service/job-api.ts:21–29` exposes individual artifacts, without an artifact-list route. The proposed callback read interface has no specified route/schema.
   **Correction:** specify bounded artifact-manifest listing and job-scoped callback delivery status, including pagination, authorization and failure states.
   **Acceptance:** a polling-only caller discovers and downloads artifacts and observes exhausted callback delivery without owner-wide webhook access or private filesystem knowledge.

9. **Add an installation-by-profile acceptance matrix.**
   **Plan:** `00:25`; `03:46–54`; `05:9–16,63`. The brief requires an agent on every listed machine class, but the phase receipts do not explicitly require a deployed agent roundtrip on the shared Linux bot VM.
   **Correction:** list every intended installation using logical labels, with platform/architecture, qualified CLI profiles, lifecycle scope and receipt status. Separate local fixtures, actual @spark acceptance, shared-VM deployment acceptance and deferred real-Mac gates.
   **Acceptance:** every required installation has its own lifecycle/session/result/cancel evidence; unsupported profiles remain unavailable. Local tests cannot substitute for deployment receipts.

**Explicit requirement coverage and acceptance**

| Requirement | Plan location | Observable acceptance condition |
|---|---|---|
| Agents across the specified Linux and Mac fleet | `00:25`; `03:30–54`; `05:9–11` | Each intended installation has its own receipt; complete with finding 9. |
| Codex, Claude and agy CLI sessions | `02:31,35`; `03:50`; `05:11` | Independently qualified native CLI/version profiles; unavailable profiles cannot launch. |
| Simple @spark and @lunus ask journeys | `00:25,55`; `04:10,16`; `05:9,11` | Simple commands select approved defaults and return actual recipe results/artifacts. |
| One Crew ledger for bots and later UI | `00:27`; `01:13,25–31`; `05:12` | Submission, control, history and UI observation use the same job ID and authority. |
| Root broker unchanged | `01:21,31`; `02:35`; `03:7,15` | Existing broker protections remain enforced; machine evidence cannot impersonate broker receipts. |
| Owner-scoped registry and @ resolution | `02:7–11` | Collisions, stale revisions and unauthorized resolution fail; renames never retarget accepted jobs. |
| Private WireGuard/Tailscale HTTPS transport | `02:15`; `03:15` | Outbound polling uses verified private HTTPS; no inbound task listener or SSH dispatch. |
| Least privilege application authentication | `01:15`; `02:17–25` | Every route and replay enforces authenticated scope; complete principal details with finding 2. |
| No repository secrets or deployment literals | `00:25`; `02:17`; `03:11`; `04:44`; `05:3,49` | Private configuration and sanitized evidence contain no committed deployment identifiers or credentials. |
| Linux systemd user lifecycle without sudo | `03:32–38` | Install/restart/upgrade/rollback/uninstall touch only owned resources; readiness reflects actual manager/linger availability. |
| macOS launchd lifecycle without sudo | `03:42–54` | Real-Mac lifecycle receipts pass; login/logout/sleep availability is truthful. |
| Named sessions and approved working directories | `01:17`; `02:29`; `03:9` | Binding checks, exclusive session/workspace use and path-escape rejection pass. |
| Durable submit and admission recovery | `01:25`; `04:18` | Lost replies replay the same IDs/payload; changed payload conflicts and causes no second start. |
| Status streaming or polling | `01:29`; `04:11–12,20` | Poll/history and reconnecting observation agree on committed state and uncertainty. |
| Results and artifacts | `03:22`; `04:20–22` | Recipe evidence determines outcome; complete authenticated discovery/read semantics with findings 4 and 8. |
| Explicit cancellation and timeout | `01:19`; `03:24–28` | Pre-start cancel launches nothing; started cancel needs cleanup evidence; unknown work stays reserved. |
| Fixed allowlist and native-bypass prevention | `02:29–35,39` | Real CLI attempts at undeclared native actions/config/plugin access execute no unauthorized action. |
| Risky-action approvals and audit | `02:33`; `01:32` | Exact, expiring, single-use owner approval gates durable action identity; findings 2–3 complete attribution/replay. |
| Signed done POST | `04:34–42` | Receiver verifies HMAC-SHA256 over ASCII decimal timestamp, dot and exact body; configured header is exactly `t=<unix>,v1=<hex>`. |
| Callback source, deduplication and retries | `03:22`; `04:28–44` | One terminal source, selected subscription, stable retry body/event ID and visible failure; findings 5–6 close gaps. |
| Generic shell/HTTP caller | `04:7–24` | External bot discovers, submits, polls, retrieves artifacts and cancels through scoped APIs. |
| Optional MCP tools | `04:24`; `05:12` | `list_agents`, `submit_task`, `get_task`, `cancel_task` delegate to the same contracts and scope. |
| Shippable phases; phase 1 actual @spark roundtrip | `00:55`; `05:9,16,51–53` | Intended enrolled @spark completes real restricted CLI/recipe/result/cancel/callback proof; fixtures alone fail acceptance. |
| Linux tests on the current box | `01:42`; `03:58`; `05:3,16,49` | Repository suites and Linux process tests run locally; deployment proof does not relocate CI suites. |
| Real-Mac lifecycle, signing and native checks deferred | `03:46–54`; `05:11,57` | Explicit pending gates until real hardware, signing context and required Xcode verification pass. |
| No active users, compatibility period or feature flags | `00:11–21`; `01:36`; `05:14,59` | One direct schema/API transition passes migration checks; no compatibility lane or flags. |
| Local-first checks before any future push | `05:25–37` | Required fast and affected-area checks pass locally before a separately authorized push. |
| Plan-only; lead commits current branch; no push/implementation/provisioning/publication | Brief `3,7`; `00:5`; `05:67` | Review leaves checkout unchanged; lead alone performs the authorized plan commit with supplied author identity. |
| Later sibling status handoff | Brief `3`; `05:67` | Lead writes the requested `STATUS-plan.md`, separating completed planning from deferred implementation and hardware gates. |
| No broad process-name termination | `03:26,38` | Cancellation/uninstall targets recorded owned resources; unrelated processes survive. |
| No external dependency request or other-seat review material | `00:61`; `04:24`; `05:65` | Handoff depends on this checkout and generic contracts; this review uses only the permitted documents/source. |
