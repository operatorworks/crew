# Redacted full focused follow-up

I checked every revised boundary against the current source at `260312a0`. Thirteen hold. The stored-JSON conversion does not, and it is the one blocking issue. There is also one smaller defect in callback fan-out and one minor gap in the callback status values.

## Boundaries that hold

| Boundary | Plan location | Source evidence |
|---|---|---|
| One job table, kind-aware, with an active episode and a single binding | 01 "Refined invariants" | `active_episode_id` is generated from `state->>'activeEpisode'` and has a deferred owner-scoped foreign key (`sql/074:23-25`). The `maintenance_job_admission` guard (`sql/145:36`) automatically covers machine inserts into `coding_jobs`. |
| Device-only publication checks | 01 | Every job-evidence file that reads `device_id` is listed (`sql/077/084/086/093/116/117`, plus the `job-owner-evidence`/`job-publication*.ts` files). Checks of the form `command.device_id=NEW.device_id` fail closed when the value is NULL. |
| Typed originating principal; authorization on every route | 01, 02 | Today `job-api.ts:21-29` scopes by owner only. The plan correctly requires scope checks on snapshot, history, artifact and receipt routes, and before command replay. |
| Separate machine approval/permit/action tables; no reuse of coding slots or the root broker's physical start | 01, 03 | Coding slots (`job_execution_slots`) and the root physical-start claim are explicitly excluded. |
| Issued → claimed compare-and-set before one retained gate; lost-reply and expiry semantics | 03 steps 3–4 and closing section | Internally consistent. |
| Durable identity per native call; long recipes via bounded start/poll tools | 03 "Durable recipe actions" | `nativeCallId` exists, and trusted tool `deadlineMs` is capped at 120 s (`trusted-native.ts:39,60`). Splitting long recipes into start/poll calls is therefore required, and the plan does it. |
| Known-unstarted vs. claimed uncertainty; outcomes derived from the actual recipe run | 03 step 6 and final paragraph | Consistent. |
| Adapter seam without a fake member | 03 | `CodexProfile.memberId` feeds the checkpoint and the principal string (`codex.ts:85,253,310`). The plan replaces it at the seam, keeps the `member-launch` wrapper and the empty built-in tool list, and swaps the hard-coded `.proof/bin` path for injected install paths. |
| Worker registration and maintenance drain | 01 | `worker.ts:49-52` and `installation-maintenance-drain.ts:11,29-36` are the right seams. |
| Signature header, retries, exact subscription | 04 | `webhookSignature` already returns `"v1="+hex` over `${t}.${body}` (`webhooks.ts:151-153`), so `t=<unix>,`+return is correct. The 10-attempt retry policy, per-delivery stored body, `ON CONFLICT (webhook_id,event_id)`, the 800-byte pre-envelope check and the 1024-byte body CHECK (`sql/032:104`) all match the plan's limits. |
| Artifact and callback-status reads | 04 | Today there is only a per-ID artifact route that returns inline text up to 1 MiB. The proposed list and content routes are new and specified. |
| `@local-proof` vs. intended `@spark` acceptance; fleet matrix | 05 closing sections | Separate entrypoints, the binding is refused if the machine UUID or incarnation doesn't match, and all five logical installations are covered. |
| Linux Swift generation, then a real-Mac build | 01, 05 | `scripts/generate-apple-client` supports Linux through a pinned Docker toolchain image (`tools/apple/pins.json`). The real-Mac `verify-apple` run stays a pre-push gate, separate from the phase-3 Mac checks. |

## Blocking: the stored-JSON conversion breaks immutable evidence

**Location:** 01 "Persistence, lifecycle and migration". The migration adds a principal discriminator to stored receipts, rewrites nested `job_events` state snapshots, and disables only the `repository_owner_evidence` and `workflow_owner_evidence` triggers.

**Evidence:**
1. The digest of the whole receipt is stored and checked again later, not just the payload digest:
   - `job_workflow_grants.receipt_digest` is a NOT NULL column (`sql/093:26`), checked against `job_prepared_digest(job_preparation_canonical(command.receipt))` at `sql/093:55`.
   - The publication grant body embeds `receiptDigest` the same way (`sql/116:77`).
   - Workflow consent checks it again at `sql/117:29`.
2. `job_events` has the `immutable_job_event` trigger (`sql/067:16`), which rejects any UPDATE. The plan doesn't name it.
3. `job_commands` has three more update triggers the plan doesn't name:
   - `job_linked_consent` (`sql/055:90`) raises an error for any changed command that an owner-linked operation references.
   - `job_command_read_fence` (`sql/095:97`) has side effects on any `UPDATE OF receipt`.
   - The deferred `job_source_finalization_command` (`sql/149:265`).

**Failure mode:** On a real coding history, either the migration aborts, or (if more triggers are disabled) every existing workflow or publication grant stops matching its rewritten receipt. Owner evidence is then silently invalidated, which breaks the plan's own requirement to keep device-only publication checks and same-payload replay working.

**Smallest correction:** Don't rewrite stored receipts, events or coding state JSON. The plan already routes reads by persisted kind before strict parsing, so:
- Take the job kind from the new `coding_jobs.kind` column.
- Take the principal from the `device_id`/`caller_id` columns with an exactly-one CHECK.
- Add the discriminator in the API projection only.
- Write new caller receipts and machine events in their own strict variants.

Add a migration test that:
- asserts no UPDATE touches `job_commands`, `job_events` or `coding_jobs.state`;
- confirms recomputed receipt digests still equal the stored `receipt_digest` values and grant bodies;
- compares a `pg_trigger` inventory of the touched tables against the migration's assumptions.

This is a plan defect, not an implementation gate already specified: the planned seeded-history test would only discover the failure after the design is committed.

## Material but small: "hold the cursor" stalls every owner's webhooks

**Location:** 04, final paragraph: a malformed machine-terminal source must "hold its cursor position for correction".

**Evidence:** `webhook_cursor` is one shared singleton for all owners and all kinds (`webhooks.ts:472-502`). The existing code deliberately skips non-conforming rows so that one bad row can't "hold up every later event" (`webhooks.ts:134-136`). Audit rows are immutable, so the only way to "correct" one is a code deploy.

**Failure mode:** One bad source stops all webhook delivery for the whole installation until the next release.

**Smallest correction:** In the same fan-out transaction, record a per-source error and then advance the cursor. The error can be a terminal delivery row with reason `malformed_source` and a fixed minimal body, or a small machine callback-error row. `GET /v1/jobs/{id}/callback` reports it as `failed`, and an operator alert is raised. The existing pre-commit construction check stays the primary guard.

## Minor (not blocking)

The callback status values in 04 (`not_requested|pending|sending|delivered|failed|disabled`) have no mapping for existing `cancelled` deliveries. Restores cancel deliveries with `recovery_restore`, and disabling an endpoint cancels pending ones (`webhooks.ts:177,254,275`). They also don't cover a source that was committed while the subscription was already disabled, where fan-out creates no row. The fix is to map these explicitly, for example to `cancelled`, or to `disabled` with a sanitized reason.

Everything else in the list above is either sound or already covered by a specified acceptance gate.
