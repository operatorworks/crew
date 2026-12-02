# Coding operation persistence

`src/service/job-operations.ts` owns the coding operation journal introduced by
migration 048. It stores logical operation identity, input, one attempt, its
outcome, and native delivery status. It does not launch containers. The coding
runtime, workflow, and publication broker still need integration.

## Identity and dispatch

Logical identity is `(jobId, episodeId, nativeCallId, kind)`. Retrying that
identity returns the same operation and attempt. Changed input produces
`operation_conflict`. Input digests use Crew's canonical JSON encoding and
preserve exact string bytes. Generation belongs to the attempt, outside the
logical key.

Every mutation checks the current job authority while holding the job row
lock. A stale generation cannot reserve a previously unseen call. One job has
at most one reserved, dispatched, or uncertain operation, enforced by a unique
database index as well as the journal.

Callers commit `claimStart` before contacting the runtime. Its first decision
is `start`, with the saved attempt ID and deterministic
`crew-attempt-<attempt UUID>` container name. Later calls return `reconcile` or
`settled`. A missing container handle does not grant a new start decision.

## Results and replacement

The trusted runtime supplies completion evidence only after it has verified
the matching container's exit, descendant termination, and retained result.
The journal validates the evidence shape, rather than independently proving
those physical facts. A deadline or expired heartbeat is insufficient.

A completed result is immutable. Native delivery can be repeated without
executing the operation again. Cancellation is possible only before dispatch.
An uncertain operation retains capacity and blocks generation replacement.

Replacement requires all operations to be settled and a persisted observation
that the previous model worker terminated. `quiesce` records that observation.
`adopt` advances the generation and checks settlement again. The runtime
manager and broker must also persist and enforce their adopted generation
before this journal is connected to execution.

Installation recovery barriers protect both tables. Held installations can
read saved evidence but cannot write a dispatch intent.

## Verification

With Node 24.22.3 and `BIRBCREW_TEST_DATABASE_URL` pointing to disposable
PostgreSQL, run:

```sh
	node --test tests/service/job-operations.test.ts tests/service/job-commands.test.ts
```

These tests use real transactions and concurrent connections. They cover
duplicate reservations, one start decision, rollback before dispatch, lost
replies, immutable result redelivery, generation replacement, stale new calls,
exact input conflicts, and installation recovery holds.

The separate `tests/proof/pi-coding-checkpoint/` proof checks the installed
Pi SDK's pause and continuation behavior across fresh processes. Hosted
`rootless-runtime.yml` probes resource limits, descendant termination, isolated
public egress, and project quotas on an owned disposable VM. Those probes do
not qualify a production host or complete the coding runtime.
