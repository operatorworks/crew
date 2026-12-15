# Redacted full proposal

Deployment examples and external URLs redacted to obey the request. Original logs remain outside git.

I propose **centrally owned jobs with an outbound-polling agent on each machine**. Agents execute approved task profiles through named coding CLI sessions; PostgreSQL owns task intent, receipts, history and results. Temporal schedules reconciliation. The machine owns execution evidence.

This is proposal only. I inspected checkout `260312a0877e60288a7fbb6781dcdb1a3dbf2cd9`, ran one existing test suite, and made no repository edits, provisioning changes or commits. I left the existing untracked planning directory unopened.

**Central idea and boundaries**

`crew ask @spark "run the O3b test suite"` resolves an owner-scoped alias, admits a durable job and returns its receipt. The enrolled agent polls for work, launches a qualified CLI profile in an approved workspace and named session, then uploads progress, execution evidence and artifacts. Shell callers, HTTP callers, optional MCP tools and later Crew UI use the same service contract.

Use the TypeScript lane. Preserve the existing privileged Linux broker and its guarantees. Introduce a distinct machine execution controller because the current Docker/cgroup runtime contract cannot truthfully describe a user-mode Mac runner.

Start with one qualified Codex CLI profile and one approved recipe on @spark. Add Claude and agy only after qualifying their actual installed CLI protocols. Existing SDK adapters are useful evidence and reusable components; they do not establish external CLI compatibility.

**State ownership**

| Owner | Authoritative state |
|---|---|
| PostgreSQL | Machine registry, scoped principals, job admission, command receipts, approvals, attempt identities, committed events, artifact manifests and callback delivery state |
| Temporal | Workflow identity, wake watermark, timers and retry scheduling |
| Machine agent | Protected installation identity, local workspace/profile configuration, durable launch journal, native session identifiers and process evidence |
| CLI | Native conversation/checkpoint state within its assigned session |
| Caller/UI | Stable request IDs and observation cursors; cached results only |

Extend the existing job persistence. Do not introduce a separate task database.

Keep `coding_jobs` as the existing storage anchor, adding a job-kind discriminator and a machine subtype. Machine-specific attempt records reference that job; they are execution evidence, not a parallel task lifecycle. The local journal supports reconciliation and never independently declares centrally committed completion.

**Proposed contracts**

All symbols and routes described below are **new proposals**, unless explicitly identified as existing.

```ts
type MachineRef = {
  machineId: UUID;
  alias: string;                 // canonical owner-scoped @ alias
  registryRevision: number;
};

type MachineSubmit = {
  jobId: UUID;
  commandId: UUID;
  target: MachineRef;
  workspaceId: string;
  cliProfileId: string;
  sessionName: string;
  prompt: string;
  callbackSubscriptionId?: UUID;
};

type MachineAttemptKey = {
  ownerId: string;
  jobId: UUID;
  machineId: UUID;
  installationId: UUID;
  incarnationId: UUID;
  generation: number;
  attemptId: UUID;
  policyDigest: SHA256;
  inputDigest: SHA256;
};

interface MachineCliAdapter {
  qualify(): Promise<CliQualification>;
  prepare(input: MachineSessionInput): Promise<PreparedSession>;
  inspect(key: MachineAttemptKey): Promise<SessionEvidence>;
  requestCancel(key: MachineAttemptKey): Promise<CancelEvidence>;
}
```

`PreparedSession` contains a native session identifier and a retained, unopened execution gate. Releasing that gate requires a separately committed start permit. Adapter qualification records executable/version identity, supported structured events, permission behavior, resumability and cancellation limits.

Extend the public job schema into a discriminated coding/machine union. Machine jobs need explicit result outcomes—`succeeded`, `failed`, `cancelled`—alongside execution states such as `queued`, `running`, `stopping` and `recovery_required`. CLI text claiming success is never sufficient execution evidence.

Proposed public routes:

| Operation | Contract |
|---|---|
| Discover | `GET /v1/machines` |
| Resolve alias | `GET /v1/machines/resolve?alias=%40spark` |
| Submit | `POST /v1/machines/{machineId}/jobs` |
| Snapshot | Existing `GET /v1/jobs/{jobId}` |
| Observe | Existing history and event routes |
| Artifacts | Existing artifact route, extended for bounded downloads |
| Cancel | Existing command admission with action `stop` |
| Approve | Existing versioned decision mechanism, extended for machine action scopes |

Resolve aliases within the authenticated owner. Normalize a restricted ASCII alias grammar and enforce uniqueness on `(ownerId, alias)`. Return a registry revision; submission rejects stale resolution. Accepted jobs remain bound to the immutable machine ID even after alias changes.

Identical command IDs and payloads return the same receipt. Reusing an ID with changed payload returns `409 command_conflict`. Cancellation returns admission first; it reports `cancelled` only after appropriate stop evidence.

Expose optional MCP tools named exactly `list_agents`, `submit_task`, `get_task`, and `cancel_task`. Here, “agents” means enrolled machines. Each tool delegates to the HTTP contract.

**Authentication, transport and enforceable policy**

Use the existing private WireGuard/Tailscale network. Agents connect outbound to a private service listener; no inbound machine listener or SSH dispatch is required. Mesh ACLs restrict reachability, while application credentials independently restrict authority.

Introduce three distinct principal classes:

- Owner devices retain enrollment, policy administration and approval authority.
- Bot credentials receive explicit machine, workspace, profile and operation scopes.
- Machine credentials can claim assigned work and report evidence for their own machine only.

The existing device bearer is owner-wide; it must not be handed to a daemon or external bot. Generalize job receipt actor identity from device-only attribution to a typed principal, with corresponding SQL constraints. Store credential digests centrally; keep credential material in protected local storage. Enrollment tickets are short-lived, single-use and owner-bound. Re-enrollment creates a new incarnation and fences the previous one.

For phase 1, permit **named recipes**, not arbitrary shell strings. A local profile maps a recipe to an executable, bounded arguments, approved workspace, resource limits and artifact rules. Requests carry logical workspace IDs; callers cannot supply filesystem paths.

The coding CLI receives only task-scoped tools. Its native shell, arbitrary file-write and other bypass tools must be disabled through a qualified protocol. Launching a CLI in a permitted directory alone does not enforce an allowlist.

The host executor validates each action against the intersection of central grants and local policy. Risky actions require an owner decision bound to the exact command, arguments, workspace/source digest, policy digest, attempt and expiry. Changed inputs invalidate approval. Repository-local CLI settings cannot widen permissions.

Audit enrollment, policy changes, admission, denials, approvals, launch claims, cancellation, recovery and terminal outcomes. Store structured identifiers and digests; exclude credentials and raw environment contents.

This controls supported application actions. It does not create isolation between mutually hostile programs running as the same OS identity. A CLI profile that cannot reliably disable bypass tools remains unavailable.

**Exact existing insertion points**

| Existing source | Proposed change |
|---|---|
| `packages/client/src/jobs.ts:36–56` | Add machine submission and discriminated job state; generalize receipt principal attribution |
| `packages/client/src/contract.ts`, `packages/client/src/index.ts` | Export machine schemas, routes and client methods; regenerate OpenAPI |
| `src/service/device-api.ts:42` | Route caller credentials through explicit principal/scope authorization; keep machine-agent authentication separate |
| `src/service/device-auth.ts:35` | Reuse digest-backed enrollment/revocation patterns; retain its owner-device meaning |
| `src/service/job-api.ts:16` | Add machine submission before existing member-job routing; reuse job reads, receipts and control routes |
| `src/service/job-store.ts:15,43,75,146,162` | Add machine admission, principal-aware receipts and machine terminal transitions |
| `src/service/store.ts:226–229` | Register new migrations following the checked-out migration sequence |
| `src/service/sql/047-coding-job-store.sql` | Existing table/FK shape that new migrations must extend |
| `src/service/job-reconciliation.ts:13,41` | Select workflow by persisted job kind while preserving durable wake acknowledgement |
| `src/service/job-workflow.ts:10`, `src/service/worker.ts:36` | Factor shared wake/retry logic; add a machine workflow/worker without privileged broker startup |
| `src/service/job-observation.ts:45,109`, `job-observer.ts:20` | Read machine snapshots and artifacts without Pi checkpoint assumptions |
| `src/service/job-store.ts:162`, `job-notifications.ts:14` | Commit machine terminal notifications with the state transition |
| `src/service/audit.ts:37,174` | Register and append machine audit facts |
| `src/service/webhooks.ts:72,148,152,376` | Add terminal job source, combined signature header and existing delivery machinery |
| `src/service/webhook-target.ts:19,61,105,131` | Add narrow private target grants while retaining checked-address connection pinning |
| Apple `JobActions.swift` and `JobObservationConnection.swift` | Later consume the extended shared job contract |

Proposed new implementation locations are `packages/machine-agent/` for the portable daemon/adapters and service-side `machine-auth.ts`, `machine-registry.ts`, `machine-api.ts`, `machine-controller.ts` and `machine-workflow.ts`.

The existing `JobOperations` and `JobPhysicalStarts` provide the required claim-before-effect pattern. Their coding-tool schemas and privileged physical evidence are not directly reusable machine contracts. Add machine-specific journal/permit methods with equivalent invariants rather than constructing misleading Docker receipts.

The public schema change also requires updating generated consumers together. No compatibility layer or feature flags are needed.

**Lifecycle and distribution**

Package the agent separately from the root application. The root `package.json` declares Linux-only installation and builds Linux native components; installing that package unchanged on Macs is unsuitable.

For Linux, install a `systemd --user` service with bounded restart backoff, restrictive permissions, explicit environment and graceful drain. Boot/logout persistence requires lingering. The installer should attempt only the permitted user operation and report a policy denial without escalating. Lingering starts the user manager at boot and preserves it after logout. [systemd lifecycle documentation]([source URL omitted])

Run each attempt in a distinct user service with its own private tmux server and generated session identity. Cancellation targets the recorded unit and attempt. `KillMode=control-group` covers processes remaining in that unit’s cgroup; release still requires inspected scope evidence. Qualify cgroup availability and escape prevention on the actual machine. [systemd process lifecycle documentation]([source URL omitted])

For macOS, distribute a signed app/helper bundle containing the portable runner. Register its LaunchAgent through `SMAppService`, with explicit user approval and visible registration status. Apple recommends this API for managing bundled helpers. [Apple service registration documentation]([source URL omitted])

Treat the Mac agent as login-scoped. A user LaunchAgent does not promise unattended execution before login or after logout. Sleep makes the machine unavailable until reconnection. [Apple LaunchAgent lifecycle documentation]([source URL omitted])

On Macs, stopping tmux or observing a process-group exit cannot universally prove detached descendants stopped. Unsupported cleanup becomes `recovery_required`; the workspace remains reserved. Do not silently weaken the existing broker’s termination guarantees.

Install, upgrade and uninstall should be idempotent: verify a versioned bundle, drain attempts, atomically switch versions and retain the previous bundle for rollback. Uninstall revokes enrollment and removes only agent-owned service registrations and files.

**Dependency-ordered delivery units**

1. **Contracts and canonical persistence.** Add job kinds, principal attribution, machine bindings, attempts and shared terminal predicates. Update all affected consumers. Prove admission replay, owner isolation and cancellation races against PostgreSQL.

2. **Registry and scoped enrollment.** Add enrollment, rotation, revocation, alias resolution and capability heartbeats. Capabilities report qualified CLI profiles, workspaces and lifecycle limitations. Prove stale aliases and old incarnations cannot receive new work.

3. **Qualified Linux runner and first vertical slice.** Add the local journal, start gate, private tmux session, approved recipe executor and artifact upload. Ship phase 1 only after one authorized @spark roundtrip through admission, real CLI execution and retrieved result. Linux development tests remain on this current box; the @spark roundtrip is deployment acceptance.

4. **Failure, cancellation and delivery completion.** Prove daemon/service/network interruption, duplicate polling, uncertain starts, cancellation and webhook retry. Add scoped bot credentials and the generic shell/HTTP surface.

5. **Mac delivery and additional CLIs.** On real Macs, qualify LaunchAgent registration, restart/login behavior, signing access, native CLI behavior and signed-loader execution. Repeat across the intended Mac classes. Qualify Claude and agy independently.

6. **Optional MCP and UI consumption.** Add thin wrappers over the stable contract and update Apple clients. No second execution path.

**Failure and recovery**

Before launch, centrally persist an immutable attempt identity and input digest. Locally persist the prepared session and retained gate. Commit start authorization centrally before releasing that gate.

If a crash leaves uncertainty between authorization and execution, inspect the same attempt. Never launch a replacement automatically merely because a lease expired. A replacement requires verified non-start/termination evidence or a separate owner-authorized recovery operation acknowledging possible duplication.

Other required behavior:

- **Lost submission response:** retry the same command and payload.
- **Mesh loss or stale heartbeat:** stop issuing new actions; retain reservations and uncertainty.
- **Daemon restart:** reconcile the journal, service unit and native session before accepting work.
- **Cancel/start race:** cancellation fences unopened gates; a released attempt enters stopping.
- **Disk full or corrupt journal:** reject new work and quarantine affected attempts.
- **Artifact interruption:** retry bounded, digest-addressed uploads without rerunning execution.
- **Credential revocation:** reject new claims/actions; continue treating existing physical effects as unresolved until evidence arrives.
- **Database restore:** hold dispatch, fence pre-restore authority and reconcile machine journals before reopening admissions.

A terminal result is committed only after required artifacts and execution evidence are accepted. Failed or incomplete collection must be explicit.

**Done webhook**

Extend the existing audit/outbox pipeline with proposed event `job.finished`. Append its audit fact in the same transaction as the final job transition. The dispatcher can then fan it out durably through its existing retry machinery.

Persist the exact serialized body. For each delivery attempt:

```text
signed bytes = ASCII(decimal Unix timestamp) || "." || exact body bytes
digest       = HMAC-SHA256(endpoint secret, signed bytes)
header value = t=<unix>,v1=<lowercase hex digest>
```

Make the signature header name configurable through validated endpoint configuration. Reject reserved or conflicting header names. Replace the existing split signature presentation and update contract/tests together.

The body includes an immutable event ID, job ID, outcome and authenticated artifact references. Receivers verify the exact received bytes, timestamp freshness and constant-time MAC comparison, then deduplicate by event ID. Retries may have a fresh timestamp while retaining the same event ID and body.

For private callbacks, add an operator-approved target grant bound to the endpoint, HTTPS origin/port and permitted destination addresses. Validate registration and each delivery, pin accepted resolution and refuse redirects. Keep special-address denial. Do not enable the broad insecure-target switch.

**Live acceptance and commands**

All implementation and acceptance commands below are future work. Commands using proposed files or `crew` subcommands do not exist yet.

Existing local checks, on this Linux box:

```sh
npm ci --ignore-scripts && npm run check
npm run build
npm run test:api
npm run test:client
npm run test:trusted
npm run test:codex
npm run test:capabilities
npm run test:audit
npm run test:webhooks
npm run test:observers
npm run test:recovery
```

These commands come from the checked-out package scripts and qualification workflows. Database suites need a disposable local database supplied through private environment configuration. Add `test:proxy` if credential/proxy behavior changes. Do not redirect these Linux tests to @spark.

Proposed additional suites:

```sh
node --test tests/service/machine-*.test.ts
node tests/proof/machine-roundtrip.mts --target @spark
node tests/proof/machine-recovery.mts --target @spark
```

They must demonstrate one physical start despite duplicate submission and polling; owner/scope rejection; approval binding; reconnectable observation; artifact integrity; cancellation with an unrelated session surviving; and recovery after interruptions around the launch gate.

Proposed phase-1 caller commands:

```sh
crew ask @spark "run the O3b test suite" \
  --job-id "$CREW_JOB_ID" \
  --command-id "$CREW_COMMAND_ID" \
  --wait --json

crew task get "$CREW_JOB_ID" --json
crew task events "$CREW_JOB_ID" --follow
crew task artifacts "$CREW_JOB_ID"
```

Acceptance requires actual recipe exit evidence, retrieved test output and artifacts, matching submission/poll/stream identity, and one verified terminal callback. A fabricated worker response does not pass.

On real Macs, first run the existing Xcode 26.2 gate:

```sh
scripts/verify-apple macos
```

That verifier uses ad hoc signing; it does not prove deployment signing or signing-credential access. Separately qualify the proposed machine helper lifecycle and run:

```sh
crew ask @lunus "run the signed-loader check" --wait --json
```

Actual Mac lifecycle, deployment signing and native CLI checks remain deferred to those machines.

During this research I ran:

```sh
node --test tests/service/webhook-target.test.ts
```

All **5 tests passed**. No machine enrollment, live CLI roundtrip or Mac qualification was performed.

**Tradeoffs and recommendation-changing facts**

Outbound polling simplifies machine reachability, supports intermittent Macs and avoids exposing machine control listeners. Central job ownership gives bots and UI consistent receipts and recovery. The cost is additional job-schema work and a durable machine execution protocol.

I reject **direct per-machine HTTP execution with local task databases** as the primary design. It offers a faster initial daemon but fragments task identity, approvals, artifact access and recovery across machines. Wrapping today’s SSH/tmux launch commands would preserve the same uncertain-start problem.

The most important uncertainty is CLI permission control. If the installed Codex CLI cannot expose a resumable session while reliably disabling native action bypasses, I would change phase 1 to a fixed-recipe runner and keep the CLI advisory until qualified.

A requirement for Macs to execute before login or continue after logout would also change the recommendation: a user LaunchAgent cannot meet it, so the no-sudo lifecycle requirement would need revisiting.
