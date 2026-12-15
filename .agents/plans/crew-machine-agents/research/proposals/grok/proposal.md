# Redacted full proposal

Deployment examples and external URLs redacted to obey the request. Original logs remain outside git.

I'll ground one implementation proposal in the current checkout and the existing service seams, then return only the proposal. No plan files, edits, or other seats' reports.

The checkout matches the named service files. Next I’ll read the device, job, webhook, and broker seams so the proposal names real insertion points.

The service keeps one PostgreSQL task record. Each machine runs a user daemon that dials out, and that daemon is the only process allowed to start a CLI. Phase 1 is one `@spark` fixture roundtrip on this Linux box.

## Central idea

Add a machine-task plane beside the existing device and job APIs. An owner-scoped alias such as `@spark` names one machine. A bot or `crew ask` submits a prompt to that alias. The daemon on that machine long-polls the service over the operator’s private mesh, checks a standing allowlist, and only then starts a named session in an approved directory. Terminal facts commit in the existing database and leave through the existing webhook outbox. The HMAC input stays ASCII decimal unix time, a dot, and the exact body. Machine-task done deliveries write that as one header value, `t=<unix>,v1=<hex>`.

The coding-job controller, the root broker, device bearers, and the static administrative token stay on their current jobs.

## Fact that changes the recommendation

`packages/client/src/devices.ts` allows device platforms `macos`, `ios`, and `ipados` only, and `DeviceAuth.within` (`src/service/device-auth.ts`) yields an owner-wide `DeviceActor`. A machine that enrolled as a device could create members, read every job, and pair more devices. `webhook-target.ts` also puts shared address space and ordinary private ranges in `private4` and `private6`, and the only current bypass is the broad insecure-target switch. The service therefore must not dial machines, and a private done-callback needs a separate narrow host allowlist. Combined with `rootRequired()` and the Unix-socket-only `brokerClientConfiguration` in `src/service/job-broker-api-contract.ts`, remote CLI launch cannot be a job-broker client.

## Ownership

| Owner | Holds | Does not hold |
| --- | --- | --- |
| Service in `src/service` and `birbcrew_ts` | Alias registry, task admission, leases, artifacts, approval decisions, audit, webhook outbox | Processes, mesh endpoints, secrets |
| `packages/machine-agent` daemon | User-daemon lifecycle, 0600 credential file, allowlist enforcement, session spawn, cancel attempt | A second task database |
| `crew` CLI and optional MCP server in that same package | `list_agents`, `submit_task`, `get_task`, `cancel_task` over HTTP | SSH, tmux as the source of truth |
| Operator-local config | Service URL, approved private callback hosts, signature header name | Anything committed in the repo |
| Existing job controller and `src/service/{codex,claude,pi}.ts` | Pi, Claude, and Codex SDK member sessions | External CLI sessions |

`src/service/hosts.ts` stays a lexical fetch-host matcher. `src/service/native-agents.ts` stays member create and list. `contracts/execution.v1/schema.json` stays the old Python execution schema.

## Tradeoff

The daemon pulls work. Bots see results only after the daemon commits them, so a down machine shows a queued task with an expired lease rather than a connection error from a push. That keeps the service from storing SSH credentials or opening machine listeners, and it matches the device gateway, which is already a server that clients dial. The residual risk is explicit: once an allowlisted coding CLI is running, its own shell is outside Crew’s tool gate. `src/service/tool-calls.ts` says nothing calls that ledger yet, and `docs/member-capabilities.md` says no engine runs those tools.

## Rejected alternative

The credible alternative is to extend `createJobSchema` and send the run through `JobBrokerClient`. Jobs already have command receipts, artifacts, observation, and cancel. It fails the current types. `createJobSchema` is only `jobId`, `commandId`, `title`, and `text`. `jobSchema` requires a member, an episode, and the Pi work enum. `brokerClientConfiguration` accepts a filesystem socket path, a GID, and a broker identity. `rootRequired()` in `src/service/job-broker-service.ts` exits unless the process is uid 0 and gid 0. A Mac user agent and a Linux `systemd --user` unit cannot satisfy that, and turning the check off would weaken the broker `docs/coding-broker.md` keeps privileged. `package.json` is also `os: linux` with `cpu: arm64` and `x64`, so a Mac agent cannot install the root package.

## Proposed types and insertion points

Proposed symbols are marked **proposed**. Existing symbols are the ones named in the current tree.

**proposed** `packages/client/src/machines.ts`, exported from `packages/client/src/contract.ts` next to the device and job exports, and spread into `routes` at the object that already spreads `jobRoutes` and `deviceRoutes` (around line 630). `scripts/generate-openapi.mjs` walks that `routes` object, so the new entries enter `packages/client/openapi.json` through the existing generator.

- **proposed** `machineAliasSchema`: `^[a-z][a-z0-9-]{0,31}$`, without the `@`.
- **proposed** `machineSchema`: `machineId`, `alias`, `displayName`, `platform` of `linux` or `macos`, `status` of `enrolled` or `revoked`, timestamps.
- **proposed** `workspaceSchema`: owner-registered `workspaceId` plus a directory digest. Submitters send the id, never a path.
- **proposed** `launcherIdSchema`: `fixture`, `codex`, `claude`, `agy`. This is not `engineSchema`. `agy` is absent there, and there is no `src/service/agy.ts`.
- **proposed** `createMachineTaskSchema`: client `taskId`, `launcherId`, `workspaceId`, prompt text bounded like other owner prompts.
- **proposed** `machineTaskSchema`: those fields plus `status` of `queued`, `running`, `approval_required`, `completed`, `failed`, `cancelled`, `rejected`, or `termination_unproven`, a `leaseId`, a prompt digest, and a result digest.
- **proposed** `machineEventSchema`: cursor sequence, `spawned`, `output`, `exit`, `cancel_requested`, `approval`.
- **proposed** routes:
  - `GET /v1/machines`
  - `POST /v1/machines/{alias}/tasks`
  - `GET /v1/machine-tasks/{taskId}`
  - `GET /v1/machine-tasks/{taskId}/events?after=`
  - `GET /v1/machine-tasks/{taskId}/artifacts/{artifactId}`
  - `POST /v1/machine-tasks/{taskId}/cancel`
  - daemon-only `POST /v1/machines/current/poll`, `POST /v1/machines/current/tasks/{taskId}/events`

Client methods land in `packages/client/src/index.ts` beside `pairDevice`.

**proposed** `src/service/machine-auth.ts`. `parseDeviceBearer` stays `crewd.<uuid>.<secret>`. New parsers accept `crewm.` and `crewa.` and store only digests, same comparison as `DeviceAuth`. Every machine transaction checks `birbcrew_ts.recovery_control` for `phase='active'` the way `DeviceAuth.authorized` does.

Bearer reach:

- Existing `crewd`: owner register, list, revoke, allowlist, approve, submit, read, cancel. No daemon poll.
- **proposed** `crewm`: poll and append events for that one machine. No list of other machines, no submit.
- **proposed** `crewa`: list, submit, get, and cancel for aliases the owner granted that app.
- Gateway static token in `src/service/gateway.ts`: unchanged, and it does not gain these routes.

Dispatch is a new branch at the start of `createDeviceGateway`’s `route` in `src/service/device-api.ts`, before `auth.within`. `routeJob` is not modified. `NativeAgents.create` continues to reject engines other than `pi`.

**proposed** `src/service/sql/152-machine-agents.sql`, registered as version 152 in the migration list inside `MemberStore.migrate` (`src/service/store.ts`). That list currently ends at `151-recovery-github-review.sql`. Tables, all with the existing `recovery_write_barrier` trigger:

- `machines` unique on `(owner_id, alias)` while not revoked
- `machine_credentials` digest-only
- `machine_workspaces` and `machine_launchers` (launcher id, binary digest, argv template with one prompt slot)
- `machine_tasks` unique on `(owner_id, task_id)`, with `lease_id` and `lease_until`
- `machine_task_events` unique on `(task_id, event_id)`
- `machine_artifacts`
- `machine_decisions` for the approval phase

Audit rows go in `src/service/audit.ts` `auditEvents` with `member: false`, actor `system` or `owner`, payload limited to ids, digests, and statuses. **proposed** types: `machine.enrolled`, `machine.revoked`, `machine_task.admitted`, `machine_task.finished`, `machine_task.approval_decided`. `actorKinds` stays `owner` and `system`.

Webhook insertion is `webhookKinds` in `src/service/webhooks.ts`. **proposed** kind `machine_task.finished` maps to audit type `machine_task.finished`. The current `defineKind` envelope requires `memberId`, and the kind list in `032-webhooks.sql` is a four-name array with cardinality at most 4. Migration 152 replaces that CHECK with five names and cardinality at most 5. The same change widens the `webhook.created` payload `max(4)` in `audit.ts`. The new kind uses a memberless body: `taskId`, `machineId`, `status`, `resultDigest`. Prompt and transcript text stay on the task row; the caller fetches them with `get_task`. `webhookSignature` already HMACs `` `${timestamp}.${body}` `` and returns `v1=<hex>` for the split headers. Leave that function for the current kinds. **proposed** `machineDoneSignature` reuses the same HMAC and returns `t=<unix>,v1=<hex>`. The header name is a required column on endpoints that subscribe to this kind, set by the operator, default name **proposed** `Crew-Machine-Signature`.

Private callbacks: **proposed** `approvedPrivateHosts` on `TargetPolicy` in `webhook-target.ts`, fed by operator config, default empty. A target is accepted only when every resolved address is in `private4` or `private6`, none are in the never-connect lists, the host is on that list, and the set does not mix public and private answers. `allowInsecure` stays off.

The daemon and CLI live in **proposed** `packages/machine-agent`, depending on `@birbcrew/client` and Node built-ins. They do not import `src/service`. Root `package.json` stays Linux-only. The optional MCP server in that package uses the already-declared `@modelcontextprotocol/sdk` `1.29.0` and exposes the same four operations. It is not part of the phase 1 proof.

Session authority is the daemon’s `leaseId` plus the recorded pid, not tmux. A tmux wrapper can be a later launcher backend. The session name is `crew-` plus the task UUID.

## Dependency-ordered units

1. Client schemas and route table, then `npm run openapi`.
2. Migration 152 and the `auditEvents` entries. Service code that writes them comes after the migration list knows version 152.
3. `machine-auth` and registry enrollment: one-time invitation, digest storage, owner-scoped alias.
4. Task admission with client `taskId` replay, workspace id check, launcher id check.
5. Device-gateway branch for `crewd`, `crewa`, and `crewm`.
6. Daemon poll, lease fencing, fixture spawn, event append, artifact bytes.
7. `machine_task.finished` fan-out and `machineDoneSignature`, including the narrow private-host policy.
8. `crew ask @spark`, `crew agents`, `crew task`, `crew cancel` over the app credential.
9. Linux user unit **proposed** `crew-machined.service`: `Type=simple`, `Restart=on-failure`, `NoNewPrivileges=yes`, `WantedBy=default.target` in the user systemd config directory. Install with `systemctl --user daemon-reload` and `systemctl --user enable --now`. Then `loginctl enable-linger` with no user argument, which the current loginctl manual defines as the caller’s own user. A non-zero result from polkit is an operator precondition. The installer does not call sudo. The existing `deploy/vm` units stay the privileged reference deployment.
10. Approval decisions for a launcher or workspace outside the standing allowlist. The daemon spawns only after a committed `approved` row for that policy digest. Phase 1 fixture tasks are pre-allowlisted and rejected otherwise, so the allowlist is already enforced before cards exist.
11. Optional MCP server on top of the same client.
12. Mac LaunchAgent plist and `launchctl bootstrap` into the caller’s `gui/<uid>` domain, from `launchctl(1)`. No Mac execution in this plan. Headless `user/<uid>` with `LimitLoadToSessionType=Background` is unverified. Apple’s archived agent guide still describes login-scoped agents. Signing, `scripts/verify-apple macos`, and Xcode 26.2 stay on a real Mac.

`codex` and `claude` launcher ids stay refused until a binary digest is recorded and unit 10 is in place. `agy` stays refused until a protocol note exists. Enabling a launcher does not add it to `engineSchema` and does not call the SDK adapters.

## Failure and recovery

Admission of an existing `(owner, taskId)` returns the original receipt. A daemon crash leaves the task `running` until `lease_until`. The next poll of that machine mints a new `leaseId`. Events carrying the old lease are rejected. If the recorded pid is still the same process, the new lease attaches. If it is gone and no exit event committed, the status becomes `termination_unproven`, not `completed`.

Cancel commits `cancel_requested` first. The daemon signals the session. The fixture has no double-fork, so phase 1 records `cancelled` only after the pid is gone and the exit status is stored. Detach-capable CLIs stay `termination_unproven`. `src/service/text-runtime-inventory.ts` already refuses to treat a missing helper inventory as a clean stop. Stopping the user unit uses the user manager’s cgroup for that service. That is the Linux recovery path for children the daemon spawned. It is not a claim about Mac or about a CLI that has left the cgroup.

Webhook delivery stays the current at-least-once outbox: lease, retry, and disable after consecutive failures. A lost event POST is retried with the same `eventId`. Service hold during recovery returns the same unavailable response device auth already returns. Allowlist mismatch rejects before any spawn.

## Live acceptance

Phase 1 runs on this box. It does not redirect work to another machine, and it does not claim the mesh, `agy`, or Mac were exercised. `BIRBCREW_TEST_DATABASE_URL` is the disposable database variable `tests/service/webhooks.test.ts` already requires.

**Proposed** `package.json` script `test:machines`:

```bash
npm run test:machines
```

covering **proposed** `tests/service/machine-registry.test.ts`, `tests/service/machine-auth.test.ts`, and `tests/service/machine-webhook-signature.test.ts`. Those tests check owner alias isolation, `crewm` refusal of submit, `crewa` refusal of poll, task replay, allowlist rejection with no child process, and a done POST whose header value matches `t=<unix>,v1=<hex>` for the HMAC of the timestamp, a dot, and the exact body.

**Proposed** live proof:

```bash
node tests/proof/machine-spark-roundtrip.mts
```

The script migrates, binds the device gateway on an ephemeral port, enrolls alias `spark` with launcher `fixture` and one workspace, starts the daemon as a child pointed at that port, submits a prompt, polls until `completed`, reads the fixture artifact, checks the local receiver’s signature header, then cancels a second fixture task and observes `cancelled`.

Touched existing gates:

```bash
npm run test:webhooks
npm run test:api
npm run test:client
npm run openapi
npm run check:openapi
```

User-manager check, only when a user manager is already available:

```bash
systemctl --user daemon-reload
systemctl --user enable --now crew-machined.service
systemctl --user status crew-machined.service
loginctl enable-linger
```

The future push gate from the root agent instructions remains `npm ci --ignore-scripts && npm run check`. That command is not part of this plan request.

## Uncertainty

No machine has been enrolled against a live service in this checkout. `agy` has no adapter and no qualified argv. Private mesh reachability was not probed. Whether this box’s user manager will accept `loginctl enable-linger` without an administrator depends on polkit and was not tried. Mac `gui/<uid>` bootstrap is taken from the `launchctl(1)` manual. A LaunchAgent on a Mac with no GUI login is not established. The signature header name is the configurable part. The value grammar is fixed.
