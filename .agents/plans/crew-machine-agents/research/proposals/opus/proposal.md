# Redacted full proposal

Deployment examples and external URLs redacted to obey the request. Original logs remain outside git.

# Proposal: machine agents as pull-based leased executors on Crew's existing PostgreSQL authority

**Seat:** independent proposal. I made no repository edits and committed nothing. The only local check with side effects was one throwaway `systemd-run --user --scope` probe that exited immediately.

## What I checked in this checkout

- **Source anchors I read:**
  - `src/service/device-auth.ts:16,35`
  - `src/service/device-api.ts:42,46`
  - `src/service/job-api.ts:16`
  - `packages/client/src/jobs.ts:44`
  - `packages/client/src/contract.ts:2-8`: `jobRoutes` and `deviceRoutes` are registered here.
  - `src/service/webhooks.ts:43-47,72,149-153`: the envelope requires `memberId`; kinds are driven by audit rows; there are separate timestamp and signature headers.
  - `src/service/webhook-target.ts:21-25,59-74`: the only escape for private addresses is the broad `allowInsecure` switch.
  - `src/service/audit.ts:36,130`: `member: false` event types exist.
  - `src/service/store.ts:227-229`: the migration list ends at `151-recovery-github-review.sql`.
  - `src/service/gateway.ts`: both gateways listen on loopback only.
  - `src/service/device-cli.ts:8`: an operator-only `invite` command exists.
  - Test harness: `tests/service/database-fixtures.ts` plus `BIRBCREW_TEST_DATABASE_URL`. CI uses `postgres:17`.
- **Probes on this box:**
  - aarch64, Node 24.22.3 (matches `engines`), tmux 3.4.
  - `systemctl --user` reports `degraded` (it works, but some user unit has failed). Linger is on.
  - `systemd-run --user --scope` created a transient scope under `user@…service/app.slice`, so a per-task cgroup is available without sudo.
  - The help output of the CLIs on this box shows these headless flags: `codex exec --json -C -s -o`, `claude -p --output-format stream-json --allowedTools`, and `agy -p --output-format stream-json --mode`.
  - `psql` is not installed and no test database URL is set. Docker is available.
- **Not verified:**
  - agy stream semantics and exit codes; I only read its help text.
  - Any Mac behavior.
  - The current systemd and Apple lifecycle documentation.

---

## 1. Central idea

Each machine runs one unprivileged **`crew-agent`** daemon. It only ever makes outbound HTTPS/HTTP calls over the private mesh to the existing device gateway. It never listens on a port.

- **Server side:** a new **machine task** aggregate lives in the same `birbcrew_ts` PostgreSQL schema. It has its own migrations, the existing `appendAudit`, and the existing webhook outbox. It is not a second database and not a reshaped Pi coding job.
- **Agent side:** the agent long-polls for a lease. It runs the CLI inside a named tmux session wrapped in a per-task cgroup scope (Linux) or a process group (macOS). It streams fenced events and artifacts back and reports a terminal outcome.
- **Two policies, intersected:**
  - The server enforces caller scope.
  - The agent enforces a **local policy file** that the server cannot write: which profiles exist, the exact argv for each, which workdir aliases exist, and which ones need approval.
- **Path privacy:** absolute paths never leave the machine. The server and bots only ever see aliases such as `crew` or `o3b`.

The coding job lane (Pi workflow, broker, publication) is left untouched. Machine tasks are a sibling lane.

## 2. State ownership

| State | Owner | Store |
|---|---|---|
| Machine registry, names, enrollment, credential digests, last heartbeat, advertised policy digest | Server | new table `machines`, `machine_enrollments` (proposed) |
| Caller keys (bot credentials) and their scopes | Server | new table `caller_keys` (proposed) |
| Task identity, state machine, lease/fence, attempt, cancel intent, approval | Server, single writer per transition via SQL `FOR UPDATE` | `machine_tasks` (proposed) |
| Ordered task events (state, output chunks, approvals) | Server, append-only, `sequence` per task | `machine_task_events` (proposed) |
| Artifacts (bytes + sha256), bounded | Server | `machine_task_artifacts` bytea (phase 1, see §8) |
| Audit, webhook delivery | Server, existing | `audit_events`, `webhook_deliveries` |
| Profile argv, workdir alias→path, concurrency, approval flags | **Agent machine only** (user-owned file, 0600) | `$XDG_CONFIG_HOME/crew-agent/policy.json` (Linux), `Library/Application Support/crew-agent/` (macOS) (proposed) |
| Unacknowledged event spool, running-task inventory, local audit JSONL | Agent | `$XDG_STATE_HOME/crew-agent/` (proposed) |
| Machine credential | Agent | file 0600 (phase 1). Keychain is deferred to the Mac phase. |
| Endpoints, mesh ACLs | Operator private config | never in the repo |

The server never re-runs a task whose lease was lost; it is marked `lost`. This follows the repo's existing rule against repeating uncertain effects (see `job-physical-start.ts`).

## 3. Proposed types and interfaces (all **proposed**)

### `packages/client/src/machines.ts` (new; register `machineRoutes` in `packages/client/src/contract.ts` next to `jobRoutes`/`deviceRoutes`)

```ts
machineNameSchema   = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)
machineRefSchema    = z.string().regex(/^@?[a-z][a-z0-9-]{0,31}$/).transform(s => s.replace(/^@/, ""))
aliasSchema         = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)          // profile, workdir, session
machineSchema       = strictObject({ machineId, name, platform: enum(["linux","darwin"]), arch,
                        online: boolean, lastSeenAt, profiles: alias[], workdirs: alias[], policyDigest })
submitTaskSchema    = strictObject({ taskId: uuid /* client idempotency */, machine: machineRef,
                        profile: alias, workdir: alias, session: alias.optional(),
                        prompt: utf8Text(65_536).min(1), timeoutSeconds: int(60..86_400) })
taskStateSchema     = enum(["queued","awaiting_approval","leased","running","cancel_requested",
                        "succeeded","failed","cancelled","timed_out","lost","refused"])
taskSchema          = strictObject({ taskId, machine:{machineId,name}, profile, workdir, session, state,
                        attempt, exitCode: int.nullable(), cancel: enum(["none","requested","stopped","unproven"]),
                        payloadDigest, submittedBy: {kind:"device"|"caller", id}, createdAt, startedAt, finishedAt,
                        latestEventSequence, resultArtifactId: nullable })
taskEventSchema     = discriminatedUnion("kind", [state, output{stream:"stdout"|"stderr"|"json", text≤16KiB},
                        approval{approvalId, reason}, artifact{artifactId,name,bytes,sha256}])
taskEventsPageSchema= strictObject({ events: taskEvent[] ≤200, next: sequence, terminal: boolean })
cancelTaskSchema    = strictObject({ commandId: uuid })
decideTaskSchema    = strictObject({ approvalId: uuid, choice: enum(["approve","reject"]) })
// agent lane
leaseRequestSchema  = strictObject({ waitSeconds: int(0..25), freeSlots: int(0..16) })
leaseSchema         = strictObject({ taskId, attempt, fence: base64url(22), profile, workdir, session, prompt, deadline })
agentEventsSchema   = strictObject({ attempt, fence, batch: [{ localSeq, event }] ≤100 })
agentCompleteSchema = strictObject({ attempt, fence, outcome: enum(["succeeded","failed","cancelled","timed_out","refused"]),
                        exitCode: nullable, cancel: enum(["none","stopped","unproven"]) })
heartbeatSchema     = strictObject({ agentVersion, policyDigest, profiles, workdirs, running:[{taskId,attempt,fence}] })
heartbeatReplySchema= strictObject({ cancel: taskId[], revoked: boolean })
```

### Routes on the device gateway

**Caller lane** (device bearer or the new caller key):

| Route | MCP / CLI equivalent |
|---|---|
| `GET /v1/machines` | `list_agents` |
| `POST /v1/tasks` | `submit_task`. Replies 202 with the task, plus a receipt holding the `payloadDigest`. Resubmitting the same `taskId` with a different digest returns 409. |
| `GET /v1/tasks?limit&after` | — |
| `GET /v1/tasks/{id}` | `get_task` |
| `GET /v1/tasks/{id}/events?after=N&wait=0..25` | Long-poll. Polling is the stream for bots. SSE can come later for the UI. |
| `GET /v1/tasks/{id}/artifacts/{artifactId}` | — |
| `POST /v1/tasks/{id}/cancel` | `cancel_task` |
| `POST /v1/tasks/{id}/decision` | Device bearer only. Caller keys can never approve. |

**Agent lane** (machine credential only):

- `POST /v1/agent/enroll` (unauthenticated, rate-limited like `/v1/devices/pair`)
- `POST /v1/agent/heartbeat`
- `POST /v1/agent/lease`
- `POST /v1/agent/tasks/{id}/events`
- `PUT /v1/agent/tasks/{id}/artifacts/{name}`
- `POST /v1/agent/tasks/{id}/complete`

**Owner enrollment:** `POST /v1/machines/enrollments {name}` returns a one-time invitation. `POST /v1/machines/{id}/revoke`.

### Server modules (new, proposed)

- `src/service/machine-auth.ts`:
  - `parseMachineBearer` for `crewm.<uuid>.<43>` and `parseCallerBearer` for `crewk.<uuid>.<43>`. Both copy `parseDeviceBearer`'s regex, sha256 digest, and `timingSafeEqual` pattern.
  - `MachineAuth.withinMachine(...)` returns `MachineActor{ownerId,machineId}`.
  - `TaskAuth.withinCaller(...)` returns `TaskActor{ownerId, kind:"device"|"caller", principalId, scope}`. A device bearer gets full owner scope. A caller key gets `scope = {machines[], profiles[], workdirs[], actions:("submit"|"read"|"cancel")[], requireApproval:boolean, webhookId|null}`.
- `src/service/machine-tasks.ts`: `MachineTasks.submit/get/list/events/cancel/decide`, `lease`, `appendAgentEvents`, `complete`, `heartbeat`, `sweepExpiredLeases`.
- `src/service/machine-api.ts`: `routeMachine(...)` returns `{status, body} | null`, in the same style as `routeJob`.
- `src/service/sql/152-machines.sql`, `153-machine-tasks.sql`, `154-caller-keys.sql`, `155-task-webhooks.sql`, appended to `store.ts:229`. These include CHECK constraints for state transitions, `UNIQUE(owner_id, name) WHERE revoked_at IS NULL`, and `UNIQUE(task_id, attempt, local_seq)` for idempotent event upload.

### Agent package `packages/machine/` (new, proposed)

- **Why a separate package:** the root `package.json` declares `"os":["linux"]`, so the Macs cannot `npm ci` it.
- **Dependencies:** only `@birbcrew/client` (zod) and Node 24 type stripping.
- **Bins:**
  - `crew`: caller CLI with `ask`, `status`, `logs`, `cancel`, `machines`.
  - `crew-agent`: `enroll`, `run`, `install-unit`, `doctor`.
  - `crew-mcp`: stdio MCP server exposing the four tools; it calls the HTTP API with a caller key read from env or a file.
- **Uncertainty:** whether the MCP SDK dependency is acceptable. The repo has none today. The fallback is a minimal hand-rolled JSON-RPC stdio implementation of `tools/list` and `tools/call`.

## 4. Exact existing insertion points

| Where | Change |
|---|---|
| `src/service/device-api.ts:41-46` | Before the unconditional `await auth.within(...)` at :46, dispatch `/v1/agent/*` to `MachineAuth`, and `/v1/machines*` plus `/v1/tasks*` to `TaskAuth` (device or caller key). Reuse `readBody`, `json`, and the path-normalization checks. The device-only routes keep `auth.within`. |
| `src/service/device-api.ts:62-63` (next to `routeJob`) | Nothing for caller routes; they are handled before :46. Revoke and enrollment routes for owners go here with a device actor. |
| `src/service/device-api.ts` `createDeviceGateway` | Start `setInterval(sweepExpiredLeases, 15s)` and clear it in `stopped`. Bound task long-polls with the existing `shutdown` AbortController. |
| `src/service/device-auth.ts:16` | No change. Copy its pattern; don't widen the owner-wide device bearer. |
| `src/service/audit.ts` `auditEvents` (~:130) | Add `machine.enrolled`, `machine.revoked`, `caller_key.created`, `caller_key.revoked`, `task.submitted`, `task.approval_requested`, `task.decided`, `task.started`, `task.cancel_requested`, `task.finished`, all `member: false`. |
| `src/service/webhooks.ts:43-47,72` | Add kind `task.finished` with a member-less envelope variant (`memberId` optional for this kind only), body `{eventId, kind, occurredAt, taskId, machine, state, exitCode}` ≤800 B. The fan-out filters by `webhook_endpoints.caller_key_id` (new column, null = all owner tasks). |
| `src/service/webhooks.ts:149-153` | Replace the separate timestamp and `v1=` headers with one combined value, `t=<unix>,v1=<hex>`, sent in a per-endpoint configurable header name (`signature_header` column, default `Crew-Signature`, validated as an RFC 9110 token, max 64). HMAC input stays `${timestamp}.${body}` with ASCII decimal seconds. No compatibility shim (there are no active users). `webhookCapabilities.signature` is updated to match. |
| `src/service/webhook-target.ts:21-25,59-74` | Add `TargetPolicy.privateTargets: readonly {host, port, cidr}[]`. An exact host:port match whose resolved addresses all fall inside an operator CIDR is allowed even if private. `never4`/`never6` stay absolute. Loaded from a private operator file named by env (proposed `BIRBCREW_WEBHOOK_PRIVATE_TARGETS`); never from the repo; `allowInsecure` stays off. |
| `src/service/device-cli.ts:8` | Add operator commands `machine-invite OWNER NAME` and `caller-key create OWNER --machines … --profiles … --workdirs … --actions … [--approval] [--webhook ID]`, printing once like `invite`. |
| `src/service/gateway.ts` device listen (`listen(port,"<private-address>")`) | Add an optional `devices.bind` field in private config so the gateway can bind to the mesh interface address. The default stays loopback. |
| `packages/client/src/contract.ts:2-8`, `scripts/generate-openapi.mjs` | Export and register `machineRoutes`; regenerate `packages/client/openapi.json`. |
| `package.json` scripts | New: `test:machines` (unit), `test:machines:service` (gateway + Postgres), `test:machines:agent` (real tmux/systemd-run on this box). |

## 5. Execution mapping on the agent

1. **Lease.** `lease` returns `{taskId, attempt, fence, profile, workdir, session, prompt}`. The agent checks this against the **local** policy. If the profile or workdir alias is missing, or the policy digest has changed, it calls `complete(refused)` and launches nothing.
2. **Spool the prompt.** The prompt goes to `state/tasks/<taskId>/prompt.txt` (0600). It is passed to the CLI on stdin or as a single argv element and is **never shell-interpolated**.
3. **Launch, Linux:**
   ```
   tmux new-session -A -d -s crew-<session>
   tmux new-window -t crew-<session> -n <taskId8> -c <resolved workdir> -- \
     systemd-run --user --scope --quiet --unit=crew-task-<taskId> --property=RuntimeMaxSec=<timeout> -- \
     crew-agent exec --task <taskId>
   ```
   `crew-agent exec` is a wrapper that execs the profile argv. It writes `stdout.ndjson`, `stderr.log`, and `exit.json`. The `--property=RuntimeMaxSec` support for scopes needs checking during implementation.
4. **Launch, macOS:** the same tmux window. The wrapper calls `setpgid` and records its pgid, and the descendant set is tracked by ppid walk.
5. **Pinned profile argv.** These values come from this box's `--help`; each needs a qualification test before use.
   - `codex`: `codex exec --json -C <wd> -s workspace-write -o <task>/result.md -`
   - `claude`: `claude -p --output-format stream-json --verbose --permission-mode <pinned> --allowedTools <pinned>`
   - `agy`: `agy -p --output-format stream-json --mode plan|accept-edits`. Its protocol is not qualified, so it gets its own unit and acceptance gate.
6. **Stream.** The agent tails NDJSON and batches output events (16 KiB per event, 4 MiB total per task, with a truncation marker beyond that). It uploads with `localSeq` from a durable spool, so retries are idempotent.
7. **Artifacts at exit.** `result.md` (last message), `output.ndjson` capped at 32 MiB, and any files under `<workdir>/.crew-artifacts/<taskId>/` capped at 16 files and 32 MiB total.
8. **Named session.** `crew-<session>` stays alive so the owner can `tmux attach`. One running task per session; if the session is busy, the task stays `queued` until it frees (a per-session lease constraint enforced in SQL).

## 6. Auth, transport, and least privilege

- **Transport.** WireGuard or Tailscale between machines. The gateway binds to the mesh address via private config, and mesh ACLs allow only machine and bot nodes to reach that port.
  - The app layer always requires a bearer token; the network is never treated as an identity.
  - Alternative: `tailscale serve` in front of a loopback-only gateway. This collapses `remoteAddress`, so the per-source pairing rate limit degrades to the global bucket.
- **Machine credential.**
  - Scope: only `/v1/agent/*`, and only its own tasks.
  - It cannot submit, read other tasks, or approve.
  - Revocation is checked in every transaction, as `DeviceAuth` does today.
- **Caller key (bots).**
  - Holds an explicit machine, profile, and workdir allowlist plus a set of actions.
  - It can only read and cancel tasks it submitted. Approval is never allowed.
  - An optional `requireApproval` flag forces every task from that key into `awaiting_approval`.
- **Device bearer (Matt, later the UI).** Full owner scope, and the only path that can approve.
- **No secrets in the repo.** The agent's own CLI provider credentials stay wherever each CLI already keeps them on that machine. Crew never ships provider keys to agents.

## 7. Allowlist, risky-action approval, audit: where enforcement actually happens

What is actually enforced:
1. Server admission checks caller scope against the machine's advertised aliases.
2. The agent checks its local policy again; this is the authority on what may run on that machine.
3. Every profile's argv is fixed. A caller can only choose among named profiles, never flags.
4. Workdir aliases resolve only to paths in local policy, with a `realpath` check against the configured root.
5. Linux cgroup scope gives provable kill and a timeout.

**Risky actions.** A profile or workdir marked `approval: "owner"` in local policy (e.g. a `claude-yolo` profile, or a publishing repo) is advertised with that flag. Admission then puts the task in `awaiting_approval`, which creates an approval event, an audit record, and an existing-style notification. It is leased only after a device-bearer `decision`. Rejection gives `refused`.

**Not enforced, and the plan says so:** per-command approval inside a running CLI. Inside the run, the boundary is the CLI's native sandbox or permission mode as pinned in argv. Crew does not intercept the CLI's shell.

**Audit.** Every transition gets an `appendAudit` row in the same transaction. The agent also keeps a local JSONL log for launches, kills, and refusals.

## 8. Dependency-ordered units

| # | Unit | Depends on |
|---|---|---|
| U1 | Contracts `packages/client/src/machines.ts` + `machineRoutes` + OpenAPI regen | — |
| U2 | Migrations 152–153, `machine-auth.ts` (machine bearer), enrollment, registry, `@name` resolution | U1 |
| U3 | `machine-tasks.ts`: submit/lease/fence/events/complete/cancel/sweeper, audit types | U2 |
| U4 | `machine-api.ts` + `device-api.ts` dispatch + `devices.bind` | U3 |
| U5 | `packages/machine` agent core: enroll, heartbeat, lease loop, spool, Linux launcher (tmux + `systemd-run --user --scope`), codex profile | U1 (wire), U4 (live) |
| U6 | `crew` caller CLI (`ask`, `status`, `logs`, `cancel`, `machines`) | U4 |
| U7 | `crew-agent install-unit` (systemd `--user` unit, `Restart=on-failure`, linger check) | U5 |
| **Phase 1 ship: one @spark roundtrip, owner bearer, codex profile** | | U1–U7 |
| U8 | Caller keys (154), scope enforcement, operator CLI | U4 |
| U9 | Combined-header signing, `task.finished` kind, `caller_key_id` filter, `privateTargets` (155) | U3, U8 |
| **Phase 2: bot keys + done webhook** | | |
| U10 | Approval gate (`awaiting_approval`, decision route, notification) | U8 |
| U11 | `crew-mcp` four tools | U8 |
| U12 | claude profile qualification; agy profile qualification, gated on observed stream-json/exit semantics | U5 |
| **Phase 3: approvals + MCP + claude/agy on Linux** | | |
| U13 | macOS launcher (pgid tracking, `cancel:"unproven"` when not provable), LaunchAgent plist `install-unit`, Keychain credential | U5 |
| U14 | Mac live proof on real Macs: `@lunus` and the M1/M4 machines | U13 |
| **Phase 4: Macs (deferred to real hardware)** | | |

## 9. Failure and recovery

| Failure | Behavior |
|---|---|
| Agent offline when a task is submitted | The task stays `queued`. `GET /v1/machines` shows `online:false` (no heartbeat for 45 s). Submit still succeeds; callers can pass `timeoutSeconds`, and the sweeper moves queued tasks past their deadline to `timed_out` before any lease. |
| Agent dies mid-task (Linux) | The user unit restarts. The agent reads its running inventory and checks whether the scope still holds processes (`systemctl --user show crew-task-<id>.scope -p ControlGroup` plus `cgroup.procs`). If the server lease is still valid, it re-attaches and keeps streaming. Otherwise it stops the scope. |
| Lease expires (no heartbeat for 5 min) | The sweeper marks the task `lost` with `cancel:"unproven"`, writes audit, and fires the webhook. Later agent writes get `409 fence_lost`, and the agent then stops the local scope. **Tasks are never re-queued automatically.** |
| Cancel | The cancel intent is durable (`cancel_requested`). It reaches the agent through the heartbeat reply (≤10 s) or the lease reply. Linux: `systemctl --user stop` the scope, verify the cgroup is empty, report `stopped`. macOS: SIGTERM, then SIGKILL to the pgid; if any recorded descendant survives or a `setsid` child is suspected, report `unproven` (see the `text-runtime-inventory.ts` warning). |
| Duplicate submit | Same `taskId` and digest returns the existing task. A different digest returns 409. |
| Duplicate event upload | Deduplicated by `UNIQUE(task_id, attempt, local_seq)`. |
| Webhook endpoint down | Existing outbox retries: 10 attempts, exponential backoff, auto-disable. Delivery is at least once; receivers dedupe on `Crew-Webhook-Id`. |
| Recovery hold | Inherited for free: the `recovery_control` check in the auth transaction returns 503 `service_held`. Agents back off and retry. Machine tasks need adding to the recovery and backup inventories; scope that during U3. |
| Policy changes under a queued task | Lease-time digest mismatch causes `refused`. |

## 10. Live acceptance checks and commands

All of these are future commands; none have been run. Script names marked *new* don't exist yet. Linux tests run on this box.

```sh
# gate before any push (AGENTS.md)
npm ci --ignore-scripts && npm run check

# disposable PG for service tests (test-time container, fixture creds only)
docker run --rm -d --name crew-machines-pg -p <private-address>:5432 -e POSTGRES_PASSWORD=fixture-only postgres:17
export BIRBCREW_TEST_DATABASE_URL=<private-database-reference>

npm run test:machines            # new: contract + state machine + signing vectors
npm run test:machines:service    # new: gateway+PG: enroll, submit, lease, fence_lost, cancel, sweeper, scope refusal
npm run test:machines:agent      # new: real tmux + systemd-run --user scope, fake CLI profile, cancel proves empty cgroup
npm run test:webhooks            # existing, updated for combined header
npm run test:audit && npm run test:api && npm run test:client   # existing
docker stop crew-machines-pg     # stops only this named container
```

**Phase 1 live roundtrip (@spark, owner bearer, codex profile):**
1. `crew-agent enroll --invitation-file <private>`, then `crew-agent install-unit`, then `systemctl --user enable --now crew-agent.service`.
2. `crew machines` shows `@spark online`.
3. `crew ask @spark --workdir crew --profile codex "run npm run test:client and summarize"` returns a taskId. `crew logs <id> --follow` streams output, and the task reaches `succeeded` with a `result.md` artifact.
4. Submit a long task, then `crew cancel <id>`: it reaches `cancelled` with `cancel:"stopped"`, and `systemctl --user list-units 'crew-task-*'` shows no residual scope.
5. `systemctl --user kill crew-agent` mid-task: the agent re-attaches after restart.
6. Revoke the machine: the next heartbeat gets 401 and the agent exits non-zero.

**Phase 2:**
- A caller key scoped to `@spark/codex/crew` gets 403 for any other workdir.
- A local receiver checks `HMAC(secret, t + "." + rawBody)` against the configured header's `v1=` value.
- A mesh-address receiver is accepted only through `privateTargets`.

**Phase 4:** on each real Mac, `launchctl bootstrap gui/$(id -u) <plist>`, then the same roundtrip, plus a `setsid` child test that must report `unproven`. The Xcode and `scripts/verify-apple macos` checks only apply if the UI lane changes.

## 11. Tradeoffs, the main rejected alternative, and what would change my recommendation

**Tradeoffs.**
- *Gains:*
  - Pull with no inbound ports suits sleeping laptops and NAT.
  - Leases plus fences give clean "never repeat an uncertain effect" semantics.
  - Agent-local policy means a compromised server can't run arbitrary argv or paths.
  - Path privacy holds by construction.
- *Costs:*
  - Up to 10 s cancel latency.
  - Long-poll load on the device gateway (small at this scale).
  - The SQL-only lease sweeper doesn't use Temporal ordering.
  - Artifacts stored as bytea are capped; large outputs need object storage later.

**Main rejected alternative: Temporal activity workers on each machine.** Each machine would poll a per-machine task queue (`machine-<name>`) and use activity heartbeats for liveness and cancel. It is credible: it reuses Temporal's ordering and cancellation. I rejected it because:
- Every Mac and bot node would need direct, mTLS-credentialed Temporal access, which is a much wider surface than one bearer-scoped HTTP lane.
- The Temporal SDK native core adds weight to the Mac agent.
- Activity retry defaults pull toward re-execution, which the repo explicitly avoids for uncertain effects.

Also rejected:
- *Reusing `createJobSchema` and the job aggregate:* it is bound to the Pi workflow, episodes, and publication.
- *A push model where the server SSHes into tmux:* that is today's approach. It has no machine-scoped auth, and its process lifetime can't be proven.

**What would change my recommendation.**
- If the Op operator already runs Temporal reachable over the mesh with per-node mTLS and wants task history in Temporal, U3 becomes a workflow plus a machine-queue activity. Contracts and the agent CLI surface stay the same.
- If the mesh path is not end-to-end WireGuard, TLS (`tailscale serve` or native) becomes mandatory in phase 1.
- If qualification shows agy has no stable stream or exit protocol, agy ships as plain-text capture with `result.md` taken from stdout, or is dropped from phase 3.

## Uncertainty labels

- Exact headless flags and stream semantics for each CLI version (codex, claude, agy).
- Whether `RuntimeMaxSec` applies to `--user` scopes. The fallback is a wrapper-side timer.
- Cgroup-empty semantics under `degraded` user managers.
- The current launchd and Apple TCC behavior for tmux-launched CLIs on macOS 26.
- The MCP SDK dependency.
- Including machine tasks in the backup, recovery, and erasure inventories.
- Whether the Macs run Node 24.
