# Redacted full refinement

I'll review the selected plan against the brief and the checkout at the named commit, then map each explicit requirement to a plan location and an observable acceptance condition. No files will be edited.

The brief is the request. Next I’ll read the six numbered plan documents and check the claims they make against the checkout.

The plan’s risk is in the job schema, CLI gate, lifecycle evidence, and callback contract. I’ll check those against the current source before judging whether the design can be implemented as written.

The shared-job design can meet the request. It needs corrections at the existing job, start, callback, and proof boundaries before an implementer can execute it. The root broker stays unchanged. No files were edited.

HEAD is `260312a0877e60288a7fbb6781dcdb1a3dbf2cd9`. The application-context digest in `00-overview.md` matches the confirmed booleans, `not-appropriate`, and `2026-12-15T16:38:21Z`.

## Requirement coverage

| Requirement | Plan location | Observable acceptance | Coverage |
| --- | --- | --- | --- |
| One crew agent per machine; Linux `systemd --user`; macOS per-user launchd; no sudo | `03` Linux install and macOS install; `05` phase 1 vs phase 3 | Linux: `crew-agent doctor` reports the user manager; install uses `systemctl --user` only; denied linger stays login-scoped and does not invoke sudo. macOS: later real-Mac bootstrap/bootout of the user GUI domain with no sudo | Linux lifecycle is specified. macOS is correctly deferred, then contradicted by the shared Apple contract change (finding 6) |
| Owner-scoped registry and `@` resolution for logical `@spark` and `@lunus` | `02` registry; `04` resolve route; `05` phase 1 and phase 3 | Alias collision, rename, and stale revision tests; `crew agents --json` and `crew ask` use the enrolled alias | Specified |
| Agents poll Crew over the private mesh with scoped app credentials; no repo secrets; no SSH; broker unchanged | `00` flow; `02` transport table; `03` machine routes | Unauthorized route test fails closed; agent has no database, Temporal, or broker credential; mesh addresses stay in private config | Specified |
| Submit, status, poll or stream, artifacts, and cancel for a named session and an approved working directory | `01` submit shape; `03` session binding; `04` command table | Phase 1 returns exit, output, and artifacts for one approved recipe; quoted ask text is input data, not a shell command | Specified, but the shared job row cannot store it yet (finding 1) |
| Durable result through the existing job ledger and Temporal reconciliation, including later UI | `00` selected design; `01` kind dispatch; `04` existing `GET /v1/jobs/{id}` | Same job id is admitted, read, cancelled, and observed; one terminal predicate retires coding and machine wakes | Blocked by strict coding parsers and foreign keys (finding 1) |
| Action-mediated CLI session and fixed recipes; native shell cannot bypass the allowlist | `02` policy; `03` gate; `05` stop-go “CLI bypass denial” | Prompt injection requesting a native shell creates no child; a forbidden recipe launches nothing; profile stays unavailable if that test fails | Gate is right; the function named for phase 1 cannot be called as it exists (finding 5) |
| Risky-action approval and audit | `01` audit vocabulary; `02` approval cards | Modified recipe digest invalidates approval; denied action creates no child; bots cannot approve | Card reuse hits a publication-only SQL check (finding 1) |
| Done POST: HMAC-SHA256 over ASCII decimal Unix seconds, a dot, and the exact body; header value `t=<unix>,v1=<hex>` | `04` callback section | Known vectors for byte changes, Unicode, timestamp replay, one terminal event under retry, and the exact header | Blocked by the current envelope, fan-out, and body limit (finding 3) |
| Generic shell/HTTP caller; optional MCP `list_agents`, `submit_task`, `get_task`, `cancel_task` | `04` command table and MCP paragraph; `05` phases 1 and 4 | Shell submit/status/cancel exit codes; MCP tools call that same client after the HTTP contract works | Specified |
| Shippable phases; phase 1 is one real `@spark` round trip | `05` phase table and procedure | Signed terminal POST, real restricted CLI, explicit cancel, forbidden recipe launches nothing | Ship line can be met by a local daemon enrolled as `@spark` (finding 4) |
| Repository tests run on this Linux checkout; do not move them to the GPU machine | `00`; `03` verification; `05` “All repository testing runs on the current Linux box” | `npm run test:machines*` uses local disposable PostgreSQL, Temporal, and user units on this box and does not SSH | Test location is specified; it is not separated from phase-1 acceptance (finding 4) |
| Defer real Mac lifecycle, signing, and native CLI checks to real Macs, including `@lunus` and the M1/M4 machines | `03` later Mac gates; `05` phase 3 | Each listed login, sleep, Keychain, TCC, cancel, signed-loader, and `scripts/verify-apple macos` (Xcode 26.2) result is a phase-3 receipt | Deferred gates are listed; shared `Job` regeneration is ordered too early (finding 6) |
| No active users, no backward compatibility, no feature flags | `00` application context; `01` and `04` “no compatibility shim” | Direct schema/API change; webhook presentation replaces the split headers in one step | Specified; digest verified |
| Unknown start or cancel stays explicit; no second launch | `01` uncertain work; `02` unavailable is not success; `03` gate order; `05` phase 2 fault matrix | Lost start acknowledgement produces one reserved uncertain attempt, not a second process | Permit expiry and cancel-before-start contradict that result (finding 2) |
| This request is plan-only | `00` status; `05` definition of done | No implementation, provisioning, or push in this change | Specified |

No-sudo lifecycle has no separate defect. `03` already refuses sudo, reports a denied linger policy, and keeps boot persistence out of the phase-1 claim.

## Findings

### 1. Blocking — shared job row, foreign keys, and principals

**Plan:** `01` “Proposed type and storage changes” and “Reuse and change surfaces”.

**Evidence:** `coding_jobs.member_id`, `profile`, and `memory_snapshot` are `NOT NULL`, and `member_id` references `members` (`src/service/sql/047-coding-job-store.sql`). `active_episode_id` is a stored generated `NOT NULL` copy of `state->>'activeEpisode'` and references `job_episodes` (`src/service/sql/074-job-episode-sources.sql`). `job_commands.device_id` is `NOT NULL` and references `devices`. `commandReceiptSchema` requires `deviceId` (`packages/client/src/jobs.ts`). `JobStore.get`, `list`, and `append` all parse that state with the strict coding `jobSchema`, whose `state` event embeds the same object. `temporalJobWake` always starts the `codingJob` workflow (`src/service/job-reconciliation.ts`). `job_publication_approval_scope` allows only `repository_binding` and `workflow_publication` (`src/service/sql/093-job-workflow-approvals.sql`). `job_workflow_grants.device_id` references `devices` and the grant trigger requires a `push_commit` operation. `check_job_physical_start` accepts a nonce only for the service installation, a coding `work`/`execution` state, and the broker catalog digest (`src/service/sql/079-job-physical-start.sql`). `job_execution_slots` has two seeded rows.

**Failure mode:** The implementer nulls `member_id` and adds a principal tag, then the insert fails on `profile`, `memory_snapshot`, or the generated episode key. A machine row that does insert makes `JobStore.list` throw, so the shared ledger stops listing coding jobs. A caller command fails the device foreign key. A machine approval written into `approval_scope` fails the publication check. Calling `claim_job_physical_start` either refuses every machine start or weakens the coding installation check. Taking a slot consumes one of the two coding slots.

**Correction:** Keep one `coding_jobs` row and add `kind`. In the same migration, enforce coding versus machine with checks: coding keeps today’s member, profile, memory, and state; machine allows a null `member_id`, writes a non-Pi profile and empty memory document that coding queries never select, and inserts one episode whose id is `state.activeEpisode` with rollover left `open`. Make `job_commands.device_id` nullable, add a nullable caller foreign key, and check that exactly one is set. Parse receipts as a device-or-caller union. Keep machine evidence and machine approval scope out of `job_commands`, `approval_scope`, and `job_workflow_grants`; a machine card may leave `approval_scope` null. Read `kind` in SQL before any `jobSchema.parse`, and give machine history its own event payload. Branch `temporalJobWake` before `signalWithStart("codingJob")`. Do not call `claim_job_physical_start` and do not acquire `job_execution_slots` for machine attempts.

### 2. Blocking — unknown start and cancel evidence

**Plan:** `03` effect ordering, the 30-second permit expiry, and “Acknowledge `cancelled` only with qualified cleanup evidence. Timeout uses the same path.”

**Evidence:** The broker’s once-only grant is spent when the nonce is stored, and a repeated grant is not permission to open the gate again (`src/service/sql/079-job-physical-start.sql`; `docs/coding-broker.md`). The plan’s machine permit expires and is not given a successor state. `01` also lists distinct outcomes `cancelled` and `timed_out`. `02` says queue expiry is known-unstarted.

**Failure mode:** The server commits a permit, the agent starts, and the acknowledgement is lost. After 30 seconds the server treats the attempt as unstarted and issues another permit, so the recipe runs twice. A stop issued before any permit waits forever for cleanup evidence of a process that was never launched. A timeout that does get cleanup evidence is stored as `cancelled`, so the `timed_out` outcome has no writer.

**Correction:** One permit row per attempt. Expiry or a lost acknowledgement after that row exists moves the attempt to `recovery_required` and keeps the workspace reserved. It does not return the attempt to `queued` and does not allocate another permit or generation. Before a permit exists, stop and queue expiry settle `cancelled` with evidence `not_started`. After a permit exists, `cancelled` or `timed_out` requires qualified cleanup evidence; missing evidence stays `recovery_required`. Put the lost-ack case in the phase-1 proof, not only the phase-2 matrix.

### 3. Blocking — callback source, dedup, body, and exact header

**Plan:** `04` “Done callback”.

**Evidence:** `webhookEvent` builds every body with `memberId: uuid` and drops a row whose parse fails while the fan-out still advances the cursor (`src/service/webhooks.ts`). `defineKind` always prints `Member`. Endpoint kinds are capped at four names, and delivery `kind` is the same closed list (`src/service/sql/032-webhooks.sql`). Fan-out inserts one row per endpoint whose `kinds` contains the event, merges `webhookId` into the stored body, and dedupes with `ON CONFLICT (webhook_id, event_id)`. The pre-check refuses a body over 800 bytes; the delivery check refuses a body over 1024 octets. Audit payloads are also capped at 1024 octets (`src/service/sql/021-audit.sql`). `webhookSignature` returns the string `v1=` plus the hex HMAC of `` `${timestamp}.${body}` ``. `send` puts that value in `Crew-Webhook-Signature` and the timestamp in a separate header. `addressAllowed` refuses `<private-address>/8`, `<private-address>/12`, `<private-address>/16`, and `<private-address>/10` unless `allowInsecure` is on (`src/service/webhook-target.ts`).

**Failure mode:** A memberless `job.finished` row is skipped and the cursor moves past it, so the done POST never exists. Kind-wide fan-out sends one job’s result to every subscriber of that kind. A second insert in the terminal transaction uses a different id and posts twice. Sixteen artifact ids plus digests cannot fit the 800/1024 limits, so the terminal transaction rolls back. Calling `webhookSignature` and also writing `v1=` produces `t=<unix>,v1=v1=<hex>`. A private mesh callback stays refused unless the broad insecure switch is turned on.

**Correction:** Add one memberless audit type with a partial unique index on the job attempt. Do not insert `webhook_deliveries` in that transaction. Change fan-out for this kind so the only recipient is the subscription id stored in the payload; keep `ON CONFLICT (webhook_id, event_id) DO NOTHING`. Omit `memberId` from this kind and do not advance the cursor over a `job.finished` row that fails to parse. Reject the kind for non-`crew` formats. Signed bytes are exactly `webhook_deliveries.body`. The header value is `t=` plus the decimal Unix seconds plus `,` plus the existing `webhookSignature` return, which already contains `v1=`. Remove the split timestamp and signature headers for `crew` deliveries. Leave digests out of the callback body; the artifact API remains the digest source. Set the 800-byte guard and the delivery octet check from the measured maximum of `webhookId` plus 16 artifact ids, and test that maximum. Pass only that subscription’s granted prefixes into `addressAllowed` after the never-connect exclusions; leave `allowInsecure` false.

### 4. Blocking — local Linux proof versus real `@spark` acceptance

**Plan:** `05` phase-1 row, the following paragraph, and the command block that includes `node tests/proof/machine-roundtrip.mts --target @spark`.

**Evidence:** The phase-1 ship cell says a `crew ask @spark` from this Linux box is the required live proof. The next paragraph says a local proof daemon enrolled on this box does not certify the intended installation, and that the intended agent round trip is also required. `03` says real process tests run locally and must not SSH to another machine.

**Failure mode:** The implementer enrolls a daemon on this checkout’s host as `@spark`, runs the proof script, and marks phase 1 shipped. The intended installation never runs the recipe. Or the same script is treated as a repository test and the suite is aimed at the other machine.

**Correction:** Split the receipts. `npm run test:machines`, `test:machines:service`, and `test:machines:agent` run only against an isolated local enrollment on this Linux box. Phase-1 acceptance is a separate operator command whose private config selects the intended `@spark` installation; the command runs on this box; the sanitized receipt records that installation id and that the agent was the intended installation. The repository scripts do not accept a deployment target and do not SSH.

### 5. Blocking — phase-1 CLI reuse does not preserve the native-tool gate

**Plan:** `02` “Reuse `runCodexApplicationTurn`” and `03` launcher seam.

**Evidence:** `runCodexApplicationTurn` requires `CodexProfile.memberId` and writes that uuid into the checkpoint and storage path (`src/service/codex.ts`). The application lane launches `.proof/bin/member-launch`, not the Codex binary directly. `codexExecutable` throws unless the platform is Linux (`src/service/codex-executable.ts`). `native/member-launch.c` applies Landlock and does not require root. `native/job-broker-launch.c` requires root and a protected cgroup. The application policy sends `builtInTools: []` plus `codexTrustedConfigArgs` and `codexPinnedConfigArgs`.

**Failure mode:** To satisfy `memberId`, the implementer inserts a Pi member, which `01` forbids. To avoid the service binary, the agent spawns Codex directly and drops the Landlock wrapper and the pinned config, so a native shell can run while the tool-list unit test still passes. Or the agent is wired to `job-broker-launch`, which requires root and changes the broker boundary.

**Correction:** Extract the application-turn seam before phase 1 calls it. The checkpoint identity is the machine session id and is stored only in the local journal; nothing is inserted into `members`. The Linux user agent spawns `native/member-launch.c` with an empty built-in list and both pinned config argument lists. It does not spawn `job-broker-launch` and does not open the broker socket. The bypass test runs that wrapper: a prompt that requests shell or exec creates no child beyond the app-server, and a recipe process appears only after a fresh service release. A failure leaves the profile unavailable.

### 6. Blocking — shared Apple `Job` schema versus deferred Mac checks

**Plan:** `01` “Update shared client generation and Apple generated consumers together”; `05` phase 3 regenerates those consumers and holds publication for the Mac gate; `03` defers `scripts/verify-apple macos`.

**Evidence:** `scripts/generate-apple-client --check` fails when `packages/client/openapi.json` changes until the Swift files are regenerated. The generator can run on Linux with Swift 6.2 or its pinned Linux toolchain image. `npm run check` does not run it. Hand-written switches on `Components.Schemas.Job` in `apps/apple/CrewKit/Sources/CrewCore/JobActions.swift` read `desired`, `work`, and `execution`. `scripts/verify-apple macos` is the real-Mac compile and is outside this checkout.

**Failure mode:** Phase 1 changes the shared job schema and waits until phase 3 to regenerate Swift, so the generator check fails as soon as the contract changes. Or phase 1 regenerates Swift on Linux and commits an exhaustive-switch break that only a Mac compile can see, while phase 3 is also told to do that regeneration.

**Correction:** Regenerate the Apple client with `scripts/generate-apple-client` in the same change as the OpenAPI contract; that command is a Linux gate. Keep machine responses on new schema names so the existing `Job` switches stay exhaustive. Run `scripts/verify-apple macos` with Xcode 26.2 only as the phase-3 real-Mac gate for lifecycle, signing, native CLIs, and publication of the Apple app.
