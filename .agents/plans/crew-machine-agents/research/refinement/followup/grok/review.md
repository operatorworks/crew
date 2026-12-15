# Redacted full focused follow-up

I'll recheck the revised machine-agent plan against the stated boundaries, starting from the brief and the six numbered plan documents, then verifying claims in current source.

The numbered plans are in. Next I’ll check the source seams those boundaries depend on—job schema, receipts, permits, webhooks, drain, and the adapter—so findings stay tied to what the code actually does.

The existing-job and outbound-agent design still covers the rechecked boundaries. Two blocking conversion holes remain. The other items below are already specified acceptance gates.

## Coverage

Kind-aware jobs, `activeEpisode`, and the deferred one-binding rule are in `01`. The generated episode foreign key is `owned_active_coding_episode` in `src/service/sql/074-job-episode-sources.sql`. Originating principal and route-wide authorization are in `01` and `02`. Machine approval, action, and permit rows stay off `job_execution_slots`, `approval_scope`, `job_workflow_grants`, and `claim_job_physical_start`. Issued-to-claimed compare-and-set, one retained gate, and unclaimed only after that refusal are in `03`, along with per-native-call action identity, known-unstarted versus claimed uncertainty, and recipe-derived outcomes.

The adapter seam is grounded in `src/service/codex.ts`: checkpoint `memberId`, `builtInTools: []`, `codexPinnedConfigArgs`, `codexTrustedConfigArgs`, and the `member-launch` wrapper. `03` keeps that wrapper, both argument lists, and a machine session id in place of a Pi member. Long recipes use `start_recipe` / `get_recipe` under the trusted-native tool ceiling (`deadlineMs` maximum 120000 in `src/service/trusted-native.ts`). Worker registration and maintenance drain counts are in `01`.

Callback shape fits the existing limits: `webhookEvent` allows 800 bytes before `webhookId`, and `webhook_deliveries.body` allows 1024. A full compact body is about 435 bytes. `webhookSignature` already returns `v1=` plus the hex HMAC of `timestamp + "." + body`, so `t=<unix>,` plus that return is the required header. One terminal source, exact subscription fan-out, and a held cursor on a malformed machine-terminal source are in `04`. Artifact list/content routes and callback status are in `04`. `@local-proof` suites are separate from intended-installation proof clients in `03` and `05`. The fleet table lists `@spark`, `@bot-vm`, `@lunus`, `@mac-m1`, and `@mac-m4`. Linux `scripts/generate-apple-client` and real-Mac `scripts/verify-apple macos` before a future phase-1 push are in `05` and `00`, separate from phase-3 lifecycle, signing, and native CLI receipts.

## Blocking findings

**1. Adding a discriminator to stored device receipts changes receipt identity.**
Location: `01` migration paragraph; `commandReceiptSchema` in `packages/client/src/jobs.ts`; `canonicalDigest` in `src/service/canonical-json.ts`.
Evidence: `payloadDigest` covers only the command payload (`src/service/job-store.ts`). Episode activation compares `canonicalDigest(receipt)` to the digest stored in the captured owner fact (`src/service/job-episodes.ts`). `job_publication_expected_grant` rebuilds `receiptDigest` from `command.receipt` and lineage checks require the stored `linked_permission` to equal that value (`src/service/sql/116-job-publication-consent.sql`, `src/service/sql/119-job-publication-lineage.sql`). Sealed repository bindings store `authority.receipt` equal to `command.receipt` (`src/service/sql/084-job-repository-approvals.sql`). `job_linked_consent` rejects any change to a command referenced by `job_operations.owner_command_id` (`src/service/sql/055-job-operation-origins.sql`); the plan disables only `repository_owner_evidence` and `workflow_owner_evidence`.
Failure mode: preserving `payloadDigest` still changes `canonicalDigest(receipt)`. Coding episode activation and publication lineage then reject historical commands, and linked-consent rows block the update.
Smallest correction: leave historical device receipt JSON byte-identical, including sealed binding copies. Keep `device_id` and top-level `deviceId` as the device branch. Put `callerId` only on new caller receipts.

**2. Coding kind cannot be written into existing state events.**
Location: `01` says the migration updates nested `job_events` state snapshots, and names only the two command triggers above.
Evidence: `immutable_job_event` rejects every update or delete (`src/service/sql/067-job-observation-indexes.sql`). State events embed `jobSchema` (`packages/client/src/jobs.ts`). `coding_jobs.state` itself can gain `kind`; the event copies cannot.
Failure mode: a required `kind` makes history parsing of existing state events fail, and the migration cannot rewrite those rows.
Smallest correction: in the same locked migration transaction, disable `immutable_job_event` only while adding the coding kind to state-event snapshots, then re-enable and validate it. Leave `job_source_finalization_event` enabled. Change no event id, sequence, or other snapshot field.
