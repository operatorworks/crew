# Redacted full refinement

I found 6 blocking problems and 7 smaller improvements in the plan. The selected design (extend Crew jobs, machines poll Crew over HTTPS, root broker unchanged) can meet every hard constraint, so I'm not proposing a different architecture. I worked from commit `260312a0` with only the plan directory untracked. I read the brief, the six numbered plan files and the source; I didn't read `decision.md` or the proposal reports. The plan files contain no IPs, hostnames, account names or home paths.

## Blocking findings

**B1. The command-principal migration can't change existing receipts (01 §"Proposed type and storage changes")**
- **Evidence:** `job_commands.device_id` is `NOT NULL` with a foreign key to `devices` (`047-coding-job-store.sql`). Six SQL files compare `command.device_id` or `receipt->>'deviceId'`: 077, 084, 086, 093, 116 and 117. The triggers `workflow_owner_evidence` (093:105) and `repository_owner_evidence` (077:66) raise "immutable … command" on any change to a row that has a grant or binding. TypeScript code reads `receipt.deviceId` in `job-publication.ts:56,181`, `job-owner-evidence.ts:49` and `job-publication-consent.ts:33`. `commandReceiptSchema` requires `deviceId` (`packages/client/src/jobs.ts`).
- **Failure:** Rewriting receipts into the planned `principal:{kind,id}` shape fails on bound rows, or forces the immutability triggers to be dropped. Changing the column also breaks the approval and publication triggers.
- **Smallest fix:** Keep `device_id` and the `deviceId` receipt field exactly as they are for device commands. Make `device_id` nullable, add a nullable `caller_id` foreign key to a caller table, and add `CHECK(num_nonnulls(device_id,caller_id)=1)`. Use a receipt union on a `principal` discriminator: the device variant keeps its current shape and the caller variant carries `callerId`. Callers may only submit `create` and `stop` on machine jobs. The approval triggers stay device-only, so bots still can't approve. List these trigger files and TypeScript readers in 01's change surfaces.

**B2. Start permits have no claim step, so an expired permit is ambiguous (03 effect-ordering steps 3–4 and the "permit expires after 30 seconds" default)**
- **Evidence:** In step 3 Crew commits a permit. In step 4 the agent persists it and opens the gate, with no message back to Crew. 02:11 calls queue expiry "known unstarted", but nothing says what an expired permit proves. Separately, `job-physical-start.ts` is tied to the privileged broker (`brokerRegistryIdentity` at :17 and :37), yet 01 says to reuse it.
- **Failure:** With clock skew, or a crash after the agent persists the permit, Crew can treat an expired permit as unstarted and issue a second one. That means two physical starts.
- **Smallest fix:**
  - The agent writes `claim-sent` to its journal, then calls `start`.
  - Crew does an atomic compare-and-set from `issued` to `claimed`, checking attempt key, incarnation and expiry against Crew's own clock.
  - The agent opens the gate only after a `claimed` reply.
  - Only an `issued` permit that Crew refuses to claim is known-unstarted. A `claimed` permit with no completion is `uncertain` until the same incarnation reconciles.
  - Put this compare-and-set in `machine-controller.ts` with its own table, not in `job-physical-start.ts`.
  - Acceptance: a test that drops the claim reply leaves the attempt uncertain with no second start, and a late claim is refused.

**B3. The done-callback body is too large and goes to the wrong endpoints (04 §"Done callback")**
- **Evidence:** `webhookEvent` returns `null` when the body is over 800 bytes (`webhooks.ts`, around :139), which silently skips the event forever. `webhook_deliveries.body` has `CHECK(octet_length(body) BETWEEN 2 AND 1024)`. The fan-out join (`webhooks.ts:492–497`) sends to every enabled endpoint of the owner whose `kinds` include the kind; there is no per-job filter.
- **Failure:** The planned body includes artifact IDs and digests. At up to 16 artifacts that is roughly 2 KB, so the callback is never sent. A job's terminal event would also reach every `job.finished` endpoint the owner has, leaking across callers.
- **Smallest fix:**
  - Body: `{version, eventId, kind, occurredAt, jobId, machineId, outcome, artifactCount, manifestDigest}`. The caller fetches the artifact list over HTTP.
  - Put `subscriptionId` (the webhook ID) in the audit payload and filter the fan-out on it for `job.finished`.
  - Require the signed `crew` format for that kind.
  - Add a unique partial index on `audit_events((payload->>'jobId')) WHERE event_type='job.finished'`, the same pattern as `audit_events_approval_request_fact`.
  - Acceptance: a 16-artifact job yields exactly one delivery to its subscription and none to any other endpoint.

**B4. Phase 1 changes the shared contract but defers the Apple build check (01 "Persistence" and 05 "Implementation coordination")**
- **Evidence:** `apple-native.yml` runs on pull requests touching `packages/client/openapi.json` or `packages/client/src/**`. It runs `generate-apple-client --check` and `verify-apple macos`. AGENTS.md says Apple code must first be verified on a real Mac with Xcode 26.2, not in CI. The Swift code decodes `jobSchema` and receipts strictly (`CrewAPI/Generated`, `NativeREST.swift`).
- **Failure:** Phase 1 can't be pushed the way AGENTS.md requires while the plan says "Apple build approval waits for the Mac phase."
- **Smallest fix:** Make regenerating the Apple client plus `scripts/verify-apple macos` on a real Mac a phase-1 pre-push gate. That is build verification of generated code. The brief's deferred checks (Mac agent lifecycle, signing, native CLI) stay in phase 3. If no Mac is available, phase 1 is recorded as "implemented locally, not pushable."

**B5. A job's outcome isn't tied to the recipe's exit (01 outcome enum, 03 completion, 04 `--wait` exit codes)**
- **Evidence:** `succeeded` is never defined. The Codex app-server, run via `runCodexApplicationTurn` (`codex.ts:168`), has no per-turn process exit. The model may not call the recipe at all, or may say it passed.
- **Failure:** `crew ask @spark "run the O3b test suite" --wait` can exit 0 when the suite failed or never ran.
- **Smallest fix:**
  - The agent records a list of recipe runs (`recipeId`, argv digest, exit code or signal, artifact IDs) as machine evidence. The model never writes these.
  - `succeeded` requires that the turn completed, that the bound `recipeId` ran at least once, and that every released run exited 0.
  - A missing run or a non-zero exit gives `failed`.
  - Acceptance: a fixture recipe exiting 1 gives `--wait` exit 1 even when the model's text claims success.

**B6. The maintenance drain ignores machine attempts (01 "Persistence" lists `installation-maintenance.ts` but not the drain)**
- **Evidence:** `installation-maintenance-drain.ts` uses a strict `pendingCounts` (executions, slots, models, results, watches) and computes `sqlDrained` from it. The `require_maintenance_admission` trigger covers `coding_jobs`, `job_executions` and model segments, not any machine table.
- **Failure:** A backup or rollback hold reports drained while a remote CLI or recipe is still running, or a new permit is issued during the hold.
- **Smallest fix:** Add a `machines` count (permits issued or claimed, unsettled attempts, unreleased reservations) to `pendingCounts` and the drain key union. Put the maintenance-admission trigger on permit insert. Machine attempts must never occupy `job_execution_slots`. Test with `installation-maintenance.test.ts`.

## Improvements

- **I1. Existing regression suites are missing (05 "Exact verification entrypoints").** Most coding-job tests (133 `tests/service/job-*.test.ts` files) run only in `.github/workflows/rootless-runtime.yml` lines 243–249, which cover job-effect-contract, installation-maintenance, restored history, source results, job-workflow, job-followup and backup-restore. Also missing: `content-erasure.test.ts` (`integration-api.yml:104`), `scripts/test-native-foundations` (job-commands, device-auth), and `test:jobs:history`. Add these exact commands, run locally against a disposable database, as package-1 gates. They are the only check that coding jobs still behave after the kind and principal changes.
- **I2. Linux tests touch the shared box's real user manager (03 Verification, 05 `test:machines:agent`).** `systemctl --user` reads unit files from the manager's own directories, not the test's. Use run-unique transient units (`systemd-run --user --unit=crew-test-<run>-…`). Validate the installer's output in a temp directory with `systemd-analyze --user verify`. If you test the real enable path, use one run-unique linked unit and remove it in `finally`. Clean up only recorded unit names and InvocationIDs. Give the local proof registry its own alias (for example `@local-proof`), so its evidence can't be mistaken for an `@spark` receipt.
- **I3. Cleanup evidence should name its observables (03 cancellation and Linux supervision).** Template unit names get reused, so bind evidence to the systemd `InvocationID` plus the control-group path. Cleanup is proven only when the unit is inactive and `cgroup.events` shows `populated 0` for that recorded cgroup, or the cgroup is gone.
- **I4. Linger on the headless GPU machine is an open decision (03:77, 05 "open choices").** Without linger, a user agent stops when the operator logs out, so a headless `@spark` can't serve bots. Add to Matt's choices: allow one operator-run `loginctl enable-linger` (the agent itself never uses sudo), or accept login-scoped service. Phase-1 acceptance should report the `Linger=` value and whether the agent survives logout.
- **I5. The shared Linux bot VM never gets an agent.** The brief says each machine runs one: GPU, Macs and the bot VM. Add a bot-VM install with its own logical alias and an x64/arm64 artifact to phase 2's live proof.
- **I6. Registry revision bumps and lease expiry (02:7, 02:11, 03:65).**
  - **Revision bumps:** bump the revision only on alias, identity, policy or advertisement changes, never on heartbeat or last-seen. Otherwise a 10-second heartbeat causes routine "stale resolution" rejections.
  - **Lease expiry:** decide whether a recipe already running continues to its own deadline during a network outage. Phase 2's "interrupted connectivity recovers" currently conflicts with stopping work 60 seconds after the lease expires.
- **I7. The Mac and supervisor seams need more detail (03 §Package and the Mac gate list).**
  - **Mac bypass gate:** `member-launch.c` uses Linux-only Landlock and seccomp. A Mac profile relies on Codex's read-only sandbox, `builtInTools: []` and the pinned config flags alone. Add a "prompt-injected native shell and out-of-workspace write denied under the LaunchAgent" item to the Mac gates in 03:87–95.
  - **Daemon/supervisor channel:** say which process hosts the adapter and recipe executor (the per-attempt supervisor), how it talks to the daemon (a private Unix socket in the runtime directory), and that only the daemon holds the machine credential and grants each action.
  - **Package contents:** list what the agent package must bundle: the Linux `member-launch` binary (today a fixed `.proof/bin` path in `codex.ts:322`), the vendored switchboard tarball, and `@openai/codex-<platform>`.
  - **Callback dedup key:** audit `eventId`s can repeat after a restore, so put an installation timeline value from `recovery_control` (confirm which field a restore rotates) in the signed body and make the receiver's dedup key `(timeline, eventId)`.

## Requirement map

| Brief requirement | Plan location | Observable acceptance | Status |
|---|---|---|---|
| Plan only; commit on branch; no push; later status file | 05:216 | Only plan files committed; a sibling `STATUS-plan.md` exists | OK (name the file explicitly) |
| No broad process-name termination | 03:67 | Cleanup acts only on recorded unit/InvocationID | Partial (I2, I3) |
| No IPs, hostnames, accounts or home paths | 00:52, 02:41, 05:20 | grep of plan files is clean (confirmed) | OK |
| An agent on GPU, Macs and bot VM | 03, 05 table | Live receipt per machine | Gap (I5) |
| `crew ask @spark` / `@lunus` returns results | 04 table, 05 phases 1 and 3 | `--wait` exit matches the recipe's exit; artifacts fetched | Gap (B5) |
| Generic bot contract; UI later | 04, 05 phase 4 | Shell-only bot submits, gets results and cancels; a second caller does the same | OK |
| launchd / systemd --user; avoid sudo | 03 Linux and macOS sections | Install, restart and uninstall without sudo; truthful readiness | Partial (I3, I4) |
| Owner-scoped registry and @ resolution | 02:7 | Collision, rename and stale-revision tests | Partial (I6) |
| Private mesh, least-privilege auth, no repo secrets | 02:15–25 | Every common route denied outside scope | OK |
| Submit, status, artifacts, cancel → CLI in named session and approved directory | 01, 03, 04 | One start under duplicate polls; truthful cancel | Gap (B2) |
| HMAC over `t.body`; configurable `t=,v1=` header | 04:131–143 | Known-answer vectors; one delivery per subscription | Gap (B3, I7) |
| Shell/HTTP plus optional MCP tools | 04:123 | Same IDs and errors through MCP | OK |
| Allowlist, risky-action approvals, audit | 02:27–35, 01 audit | A denied action creates no child process; approval bound to digests | OK (depends on B1) |
| Shippable phases; phase 1 is one `@spark` round trip | 05 | Live `@spark` receipt with the signed POST | Partial (B4, I4) |
| Linux tests on this box | 03:99, 05:16 | Suites run here only; no SSH-run gates | Partial (I1, I2) |
| Mac lifecycle, signing and native CLI checks deferred to real Macs | 03:87–95 | Per-Mac gate list | Partial (I7; Apple build check moves to phase 1 per B4) |
| No users, no compatibility, no flags | 00 | Direct migration | Conflicts with immutable receipts (B1) |
| Root broker unchanged | 00, 02:35 | No broker or slot changes | At risk via `job-physical-start` reuse (B2, B6) |
| AGENTS.md pre-push gates | 05:174 | Fast gate plus area suites pass locally | Gap (B4, I1) |

The overview's "No unresolved blocking product decision" should list the linger choice (I4).
