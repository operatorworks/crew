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

## Confined Pi cycles

`pi-coding.ts` checks each worker result against the model response observed
by the host. `pi-coding-session.ts` runs in the existing credential-free Pi
worker. It registers six explicit coding tools and `ask_owner`, with no ambient
extensions or operator configuration. Tool callbacks acknowledge proposals
without running effects. The SDK ends after one model cycle.

The checkpoint retains original native call IDs and arguments. Pending slots
hold proposed calls or authoritative stored tool results. An unresolved batch
cannot invoke the model. Once every slot is settled, a fresh worker restores
the original proposal and real results. SDK acknowledgements never enter that
checkpoint. Owner steering follows the results and retains its exact text.

The host validates the history prefix, job, episode, session, model, owner
receipts, new segment ID, SDK system changes, and complete model response.
Pi's own recorded `thinkingLevel: off` annotation is accounted for explicitly.
The host supplies usage from its observed response. It permits one request
per invocation and imposes a ten-minute deadline. A checkpoint holds at most
24 pending calls and 2 MiB of encoded JSON. Episode rollover and durable
cross-segment budget admission still require workflow integration.

The production coding lane tests use the actual confined worker:

```sh
	node --test tests/service/pi-coding.test.ts tests/service/pi-channel.test.ts tests/service/job-tools.test.ts
```

Repository tools are packaged separately in `packaging/coding-tools/`. Their
image starts as user 65534 and consumes one bounded JSON request from the fixed
read-only mount `/run/crew-input.json`. The request is owned by container root
and cannot be replaced or written by repository processes. There is no stdin
request mode. Creating the container and starting it are separate operations;
a lost attach connection never authorizes another start. The runtime must add
the resource, mount, network, quota, and termination controls before dispatch.
The hosted tool proof supplies those container controls with networking
disabled. Production manager, journal, workflow, egress, and quota allocation
still need to be connected. No public job endpoint enables execution yet.
