# 1. Extend Crew jobs and authority

Goal: a machine task is a Crew job with `kind: machine`, not another task system. Prerequisite: read the overview and decision record. All names below marked proposed are implementation work, not existing APIs.

## Existing boundaries

`packages/client/src/jobs.ts:36` defines commands and receipts. `src/service/job-store.ts:15` admits Pi jobs today; `src/service/sql/047-coding-job-store.sql:1` requires a member and device-backed commands. `src/service/job-reconciliation.ts:13` always starts the coding workflow. `JobObservation` in `src/service/job-observation.ts:45` assumes coding operations. These constraints require explicit changes; a machine selector added only to HTTP would not work.

## Proposed type and storage changes

Extend `packages/client/src/jobs.ts`, export through `contract.ts` and `index.ts`, and add proposed `packages/client/src/machines.ts`. Generate OpenAPI through the existing generator. Add migrations after the current last migration through `src/service/store.ts`; choose the next unused numbers at implementation time.

Keep `coding_jobs` as the canonical job table. Add relational `coding_jobs.kind: coding | machine`, defaulting existing rows to coding without rewriting their state JSON. Permit a null member only for machine jobs, guarded by SQL CHECKs. Keep coding profile/instruction/memory requirements for coding jobs; machine configuration lives in a one-to-one proposed `machine_job_bindings` row referencing `(owner_id, job_id)`. It pins machine identity, registry revision, local policy digest, workspace ID, CLI profile ID, recipe ID, session name, input digest, deadline and optional callback subscription. Create a machine episode manifest without a Pi checkpoint. No duplicate task queue/table with a separate lifecycle.

Add a principal discriminator to public receipt projections: the device branch retains `deviceId`; the caller branch has `callerId`. Persist existing device receipt JSON unchanged; new caller receipts use their own strict shape with `callerId`. SQL keeps `device_id` for device commands, makes it nullable, adds owner-qualified `caller_id`, and checks exactly one is present. This represents distinct authorities, not a legacy compatibility API. Keep existing device-only publication/approval evidence readers device-only; caller commands are machine create/stop only. Machine reports have a separate machine principal and cannot admit owner commands. Do not mint fake devices or members. Extend the common snapshot/event schemas with machine variants and explicit outcome rather than assigning a Pi checkpoint or publication status to CLI execution.

Proposed public submit shape: `{jobId, commandId, target: {machineId, registryRevision}, workspaceId, cliProfileId, recipeId, sessionName, text, deadlineSeconds, callbackSubscriptionId?}`. `text` is UTF-8 data up to 65,536 bytes, never a shell expression. Alias/session/workspace/profile/recipe names use lowercase ASCII `[a-z][a-z0-9-]{0,31}`; display names cannot select paths. `sessionName` defaults to a generated job-specific name. The service binds the policy digest from the registry; the agent compares it against its current local policy.

Use existing `desired: running | paused | stopped` controls, common command IDs, versioned cards, event sequence, and history cursor. Machine execution is `queued | preparing | running | stopping | recovery_required | settled`; a settled machine job has outcome `succeeded | failed | cancelled | timed_out | refused`. Pause prevents new actions; it does not promise OS process suspension. Stop is cancel. Interrupt ends the current turn without authorizing another attempt. Resume or follow-up uses the recorded session only after reconciliation; uncertain work cannot resume automatically.

A proposed attempt key is `{jobId, machineId, installationId, incarnationId, generation, attemptId, inputDigest, policyDigest}`. Every start permit, observation, tool result, artifact and stop receipt is bound to that key. Do not forge `containerExitEvidence` or root-broker receipts for a user agent. Add typed machine evidence to the job execution boundary instead.

## Reuse and change surfaces

- `job-store.ts`: machine admission and shared receipt replay; same command ID and identical payload returns the recorded receipt, changed payload returns conflict.
- `job-api.ts` and `device-api.ts`: machine submit/discovery and common job read/control routes with principal authorization.
- `job-reconciliation.ts`: select workflow by persisted kind before waking; use one shared terminal predicate for wake retirement, notifications and callbacks.
- Proposed `src/service/machine-controller.ts`, `machine-workflow.ts`: machine transitions and scheduling using Crew transactions and Temporal timers; no direct Temporal/database credentials on machines.
- `job-observation.ts`, `job-observer.ts`, `job-notifications.ts`: machine projection/events using the existing history and observation pipeline.
- `job-commands.ts`, `job-owner-interactions.ts`: dispatch controls/cards by kind before any Pi parsing.
- `job-operations.ts`, `job-physical-start.ts`: use their journal/claim invariants as design evidence only. Implement machine permits/action records in `machine-controller.ts` and its tables; do not widen the root-broker start API or its SQL grants.
- `audit.ts`: closed machine event vocabulary with IDs, actor, input/policy digests, decision, outcome and time; no prompts, environment values, paths or credentials in audit payloads.

## Persistence, lifecycle and migration

Add the relational kind column and validated kind/binding/principal constraints, plus machine registry/attempt/credential tables. No compatibility API, feature flag or dual-write period. Do not UPDATE existing `job_commands`, `job_events`, or `coding_jobs.state` JSON. Do not disable immutability, source-finalization, read-fence or consent triggers. Existing whole-receipt hashes and embedded receipt copies remain byte-for-byte unchanged. Relational kind backfill does not alter the existing coding state representation.

Separate strict storage contracts from wire projections in `packages/client/src/jobs.ts` and service readers. Retain the current device receipt/evidence shape (proposed name `deviceCommandEvidenceSchema`) and coding-state/event shapes for persistence and canonical hashing. Public job/receipt schemas add kind/principal tags only after reading the relational kind and `device_id`/`caller_id` columns. New caller receipts and machine events have strict new storage variants selected by those columns. `JobStore.get/list/replay/append`, snapshots and history must use the selected storage schema before projecting the API union. Persistence writers never serialize an API projection into immutable evidence.

Keep SQL 055/067/077/084/093/095/116/117/119/149 authority checks intact. Internal `job-episodes.ts`, `job-owner-evidence.ts`, `job-publication.ts`, `job-publication-consent.ts` and other sealed evidence consumers must import the strict device evidence schema and hash the original stored representation, never the tagged API DTO. Audit the current receipt/state schema imports when splitting the names. This is one canonical storage shape per job/principal kind plus an API projection, not a legacy-format reader or backward compatibility lane.

The seeded migration test captures hashes and trigger inventories before upgrade, including linked consent, captured owner facts, workflow grants and sealed repository/publication lineage. Assert no rewrite of command receipts, event snapshots or coding state; unchanged embedded receipts and grant receipt digests; unchanged immutable/source-finalization triggers; list/snapshot/history and identical-payload receipt replay still work through new projections. Apply schema and service together while dispatch is held. Regenerate shared and Apple consumers with the public schema change; changed generated Apple code needs its phase-1 real-Mac pre-push build gate.

New mutable tables inherit the installation recovery write barrier. Extend `recovery.ts`, `erasure-inventory.ts`, `content-erasure-store.ts`, `installation-maintenance.ts`, and deployment backup/restore inventory to include machine records, callback subscriptions, journals and artifact metadata. Restore holds dispatch, disables outbound deliveries, rotates machine incarnations and reconciles remote journals before release. A missing restored row cannot prove a machine never started. Never reclaim a workspace on lease expiry.

## Verification

Add proposed `tests/service/machine-contract.test.ts` and `machine-store.test.ts`: strict schema rejection; relational kind backfill with immutable JSON/hash preservation; no machine fake member; principal FK constraints; command replay/conflict; owner isolation; shared terminal predicate; no Pi parser reached for machine jobs. Use a disposable database on the current Linux box through the existing database fixture helpers. Existing checks: `npm run test:client`, `npm run test:api`, `npm run test:audit`, `npm run test:recovery`, `npm run check:openapi`.

Done: the same job ID is admitted, read, cancelled and observed through Crew's existing job ledger. No CLI starts in this package. New contract consumers compile; changed Apple consumers need the real-Mac generated-code build gate before a future phase-1 push.

## Refined invariants and service integration

A deferred constraint trigger enforces exactly one binding for every machine job and no binding for a coding job. Binding, machine, originating caller and callback subscription references use owner-qualified FKs. Persist an immutable originating principal on the job; authorize scope before command replay as well as reads/cancel. Receipt ownership alone is insufficient. Keep `activeEpisode` present in both variants and create the machine episode in the admission transaction, preserving the deferred owned-active-episode FK from migration 074. Machine attempts/reservations never consume the coding `job_execution_slots` pool.

Register proposed machine workflow, activity implementation, task queue, worker readiness and awaited shutdown in `src/service/worker.ts` and the relevant worker entrypoint; `JobReconciler` chooses the persisted kind and acknowledges only the sent wake revision. Extend `installation-maintenance-drain.ts` pending counts/drain keys with issued/claimed permits, unsettled machine attempts/actions and unreleased reservations. Put maintenance-admission guards on claim/permit/action inserts and release transitions. A backup/rollback hold cannot report drained while any machine work is unresolved. Add `installation-maintenance.test.ts` coverage.

Machine audit events preserve existing owner/system actor categories but also include authenticated principal kind/ID and machine attempt/action IDs in strict payloads. Bots never impersonate owner decisions. The terminal predicate is shared by reconciliation, job immutability, notification and callback source creation.


Machine rows set a non-Pi machine profile marker and an empty memory document to satisfy retained NOT NULL columns; coding queries explicitly select kind=coding. Machine episode rollover starts open. Route `JobStore.get/list/append`, history state parsing and observation by persisted kind before any strict coding schema/operation parser. Machine approval cards use the shared card envelope but their durable scopes/actions live in machine evidence tables; do not put them into publication-only `approval_scope`/`job_workflow_grants` or call root `claim_job_physical_start`. Existing publication grants remain device-only.
