# 3. Portable machine runner and lifecycle

Prerequisites: packages 1–2; one enrolled machine, scoped caller, private mesh ingress and pinned CLI profile. All new package files below are proposed. Implement on this Linux box first.

## Package and local state

Add `packages/machine-agent/` with a separately locked portable build and two bins: `crew-agent` and `crew`. Depend on the shared client/contracts, not root service modules or the Linux root install. Factor reusable CLI protocol and policy logic from `src/service/codex.ts` behind an explicit launcher/storage interface; portable code must not import service database modules. Keep Linux confinement code in its existing launcher. A Mac launcher is a separate qualified implementation of that seam, not the removal of Linux checks. Node/tool versions come from verified package/release records.

The local policy resolves workspace IDs to working directories. A named session maps to a machine/workspace/profile and a native CLI session/checkpoint. Record a generated supervisor identity and optional private tmux session for inspection; tmux names and CLI output never establish task success. Use a task-private tmux server/socket if tmux is enabled, so an unrelated tmux server cannot inherit the attempt's process scope. Reusing a session requires matching binding/version and a settled previous turn. One workspace writer and one session turn run at a time.

Store private local state in platform-discovered per-user config/state/data directories, with directories mode 0700 and files 0600. Reject unsafe links, ownership or writable credential/policy files. The durable journal holds the attempt key, prepared native session, launch gate, exact executable/input digest, event offsets, manager unit identity, start evidence, exit evidence and pending artifact uploads. Fsync before acknowledging a phase. A singleton lock prevents two daemons adopting one installation. Corruption/disk-full stops admission and requires reconciliation.

## Agent protocol and effect ordering

Proposed machine-only routes under `/v1/machine-agent/`: `enroll`, `heartbeat`, `poll`, `prepare`, `start`, `events`, `artifacts`, `complete`, `reconcile`. Authenticate the machine on every route except bounded invitation redemption. Poll returns only work assigned to that machine/incarnation. No generic proxy to the privileged broker is exposed.

1. Crew commits the job and immutable attempt reservation before making it pollable.
2. The agent verifies local policy, acquires its workspace/session reservation, prepares a supervisor with an unopened gate, and syncs its journal.
3. Crew checks desired state, incarnation, generation, input/policy digests and approvals, then commits an issued single-use start permit. The agent journals `claim-sent` and calls `start`; Crew atomically changes issued to claimed against its own clock and returns that same claimed identity on retries.
4. The agent journals the claimed reply and releases the same prepared gate once. A lost claim reply stays uncertain; inspection/retry can recover the same claimed permit, never mint a replacement. An expired unclaimed permit is refused centrally; expiry of a claimed permit proves no physical outcome. Duplicate polls or lost replies inspect this attempt; they never prepare a second physical launch.
5. The agent uploads monotonically numbered events. Crew deduplicates by attempt plus local sequence and rejects changed duplicate bytes, stale generations and oversized batches.
6. Completion uses an evidence union: known-unstarted refusal/cancel needs no fake exit; started-and-cleaned requires recipe/CLI evidence plus cleanup; unknown remains recovery_required and retains reservations. A consumed permit or absent PID cannot prove unstarted work. Success requires the required bound recipe to have actually run, every released recipe run to exit zero, the CLI turn to finish and required artifact manifests to be accepted. A no-call turn, failed recipe or lying model summary cannot succeed. For app-server sessions distinguish turn completion from CLI process exit. Crew commits the final job event, audit fact and callback source in one transaction.

Proposed defaults: poll waits up to 25 seconds; heartbeat every 10 seconds; start permit expires after 30 seconds; machine lease 60 seconds; task deadline default 30 minutes, operator ceiling 24 hours. Each new recipe action requires a fresh service release authorization. On loss of service, release no new actions and stop active owned execution after lease expiry. A short outage may reconcile; an outage beyond 60 seconds cancels or leaves uncertainty, never promises continued execution to the recipe deadline. Lease expiry is scheduling evidence, never proof of physical death. Keep the workspace reserved with `recovery_required` if cleanup cannot be proved.

Cancellation admits existing `stop` with a stable command ID, prevents gate opening and reaches the agent through poll/heartbeat. Stop the exact recorded attempt service, allow a bounded graceful interval, then terminate only its owned scope. Acknowledge `cancelled` only with qualified cleanup evidence. Timeout uses the same path. A stop racing completion is serialized centrally: whichever outcome is committed first wins; a late stop receipt remains readable without rewriting successful history. Settled jobs are immutable. A later turn starts a new job ID bound to the same qualified named session; it cannot create another terminal outcome for the old job. No process-name termination commands.

After daemon restart, reconcile the same journal, manager unit and native session. An uncertain start stays uncertain. Artifact upload retry never starts another CLI. Re-enrollment, crash or expired lease cannot steal a reservation. Owner-authorized new recovery operations require separate identity and acknowledge possible duplication; do not auto-resume a CLI whose prior effect is unknown.

## Linux installation and supervision

Add proposed `deploy/machine-agent/` under existing `deploy/`, with `crew-agent.service`, an attempt unit template and installer documentation. Install a versioned verified artifact and user units through the package's proposed `crew-agent install`. It writes only agent-owned files, runs `systemctl --user daemon-reload`, then `systemctl --user enable --now crew-agent.service`. Use foreground execution, restrictive umask/environment, `Restart=on-failure`, restart backoff/rate limits and graceful shutdown. Do not start a nested daemon or shell login profile.

Each attempt runs in a distinct user service with `KillMode=control-group`, timeout and private tmux/CLI children inside its scope. The daemon service can restart without losing the attempt service. Record the actual manager InvocationID and control-group path. Cleanup requires the exact invocation to be inactive and its recorded cgroup to show `populated 0`, or verified removal of that exact scope; unit-name reuse alone proves nothing. Qualify process escape/descendant cleanup; delegated user cgroups are not equivalent to Crew's privileged broker. If a supported CLI can escape its unit, fail qualification or retain cleanup uncertainty rather than claiming termination.

Check user-manager availability and linger explicitly. `loginctl enable-linger` without an account argument requests linger for the current user; local policy may deny it. Report that prerequisite with an operator action; never invoke sudo or modify system accounts. Without linger, advertise login-scoped availability, not boot persistence. Do not repurpose `deploy/vm` privileged provisioning scripts.

Upgrade: stop new assignments, drain/reconcile attempts, verify new package/checksums, atomically switch the versioned launcher and restart only this service. Retain the previous version. Rollback stops dispatch, preserves journal and unknown effects, and switches only to a version accepting the current schema/policy; otherwise leave the machine drained. Uninstall revokes enrollment, drains/retains evidence and removes only owned registrations/files. Never erase a workspace or provider login.

## macOS installation and explicit later live checks

Use a per-user launchd LaunchAgent, with foreground `ProgramArguments`, `RunAtLoad`, `KeepAlive`, restart throttling, explicit working directory/environment and bounded log rotation. The proposed installer resolves the user LaunchAgents directory and current GUI domain at runtime, writes the plist atomically, uses `launchctl bootstrap`/`print`/`bootout` against that exact label and never asks for sudo. A signed bundled helper plus `SMAppService` can replace registration only if later packaging requires an app; it is not a phase-1 dependency.

A user LaunchAgent runs while its user is logged in. It does not promise pre-login or post-logout service. Sleep marks the machine unavailable; wake reconnects and reconciles before executing. Do not disable sleep or alter login/security policy. Use a separate per-attempt launchd job and record its identity. Process group or parent exit alone cannot prove detached children stopped; qualify the actual CLI helper inventory and keep `recovery_required` when incomplete. This limitation is visible to callers.

Later real-Mac gates, individually required for logical @lunus and the intended M1/M4 installations:

- Install, bootstrap, restart after crash, upgrade/rollback and uninstall without sudo.
- Login/logout, reboot-before-login, sleep/wake and mesh reconnect show truthful readiness.
- Node/package architecture and pinned native Codex/Claude/agy protocol behavior work from a noninteractive LaunchAgent environment.
- Keychain access, locked/unlocked behavior, CLI provider login, TCC/workspace access and signing identity permissions are observed under the actual agent context.
- Named session reuse, timeout, detached child cancellation and unrelated process survival produce honest evidence.
- Run the actual signed-loader recipe via `crew ask @lunus`; retain its exit and artifacts.
- Run `scripts/verify-apple macos` with Xcode 26.2 for changed Apple/shared generated consumers. Ad hoc build signing does not qualify deployment signing.

## Verification

Add proposed `tests/service/machine-runner.test.ts`, `machine-recovery.test.ts`, and `tests/proof/machine-roundtrip.mts`. Prove one start under duplicate polls, crash points around the gate, journal corruption, disk exhaustion, revoked permits, unit timeout and cancel with a real detached heartbeat child and an unrelated surviving session. Run real process/user-unit tests locally, not by SSHing to another machine. Fixture success qualifies mechanics only; phase 1 also requires a real restricted CLI session and approved test result.

## Durable recipe actions and process boundary

The per-attempt supervisor hosts the restricted CLI adapter and recipe executor; the daemon alone holds the machine credential. They communicate on a private, attempt-bound Unix socket, with strict bounded messages and journal identities. Do not place bearer material in child argv/environment or grant the CLI direct service authority. The daemon mediates each action's central release check.

Persist proposed `machine_actions` execution evidence keyed by attempt plus native-call ID, with a unique request digest and action UUID. It pins recipe/arguments, approval, gate/process scope, start claim, result and result-delivery acknowledgement. Replayed calls return the retained result; changed arguments conflict; an uncertain action never executes again automatically. Apply the same claim-before-gate protocol to each effect, not just the outer CLI. Long test recipes use bounded `start_recipe`/`get_recipe` registered calls returning a durable action ID; no tool call blocks for the entire suite or exceeds the existing trusted tool deadline. Polling a result cannot grant another run.

Bundle verified platform dependencies in the portable package: the locked Switchboard artifact, native Codex platform package and Linux launcher built from `native/member-launch.c`; inject installed paths rather than retaining a fixed development `.proof/bin` path. Mac packaging supplies its own qualified launcher seam. Each Mac profile must prove prompt-injected native shell, plugin/config widening and out-of-workspace writes are denied under the actual LaunchAgent context. Protocol flags alone are not a qualification receipt.

Local process tests use run-unique transient user units and InvocationIDs, with an explicit owned-resource manifest and finally cleanup. Validate generated installer units in a temporary directory with `systemd-analyze --user verify`; test linking/enabling only a run-unique unit and undo that exact registration. Do not replace a shared user's existing agent unit. Local fixture alias is @local-proof; it can never be confused with the intended @spark acceptance receipt.


The extracted application-turn checkpoint uses the machine session UUID, replacing the current required member identity at the portable seam. Never create a fake Pi member to satisfy `CodexProfile.memberId`. Preserve the empty built-in tool list, both pinned/trusted config argument lists and Linux `member-launch` wrapper; direct unwrapped spawn is not an acceptable extraction. Test the actual wrapper against native exec/shell requests and out-of-workspace access. The machine never uses `job-broker-launch` or the broker socket. Proposed package source modules: `src/agent.ts`, `src/cli.ts`, `src/policy.ts`, `src/journal.ts`, `src/runner.ts`, and `src/adapters/codex.ts`, all new under the proposed package anchored to `packages/`.

The terminal writer preserves the requested stop reason: cleanup after deadline produces timed_out, explicit stop produces cancelled, and queued expiry without a claimed start produces timed_out with known-unstarted evidence. Only the single permanent issued permit refused by the central compare-and-set can establish unclaimed; it is not replaced. Claimed or ambiguously observed starts retain uncertainty and reservations.
