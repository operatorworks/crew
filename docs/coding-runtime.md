# Coding operation persistence

The [coding worker service](coding-service.md) connects this journal and controller to the actual runtime, broker, candidate backend, and Temporal queues. Its protected configuration and shutdown behavior are separate from job intent.

`src/service/job-operations.ts` owns the coding operation journal introduced by
migration 048. It stores logical operation identity, input, one attempt, its
outcome, and native delivery status. `job-tool-relay.ts` commits dispatch intent
before contacting the physical runtime. `JobController` and `codingJobWorkflow`
coordinate bounded native model cycles, tools, owner controls and cleanup.
Publication effects still need their broker integration.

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

Each new reservation also stores its catalog-derived backend, capability, and
prepared execution contract. The original input digest and preparation digest
are separate immutable facts. PostgreSQL derives the preparation digest from
the exact canonical JSON bytes. First dispatch checks the saved descriptor
against the installed catalog. A catalog mismatch blocks execution.

Migration 078 classifies existing container operations without inventing their
preparation. An old never-started reservation can bind preparation before its
first dispatch. An already dispatched or completed operation keeps null
preparation during reconciliation and delivery. Its existing completion and
acknowledgment bodies keep their original format. SQL refuses preparation
replacement, backend reassignment, deletion, and truncation of operation history.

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
`adopt` advances the generation and checks settlement again. The physical
runtime also persists and enforces the adopted generation. An explicit owner
retain-and-stop decision can release a proven stopped generation while keeping
its unknown outcome; that exception never authorizes a successor generation.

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

## Local micro-VM validation

`npm run test:runtime:local` runs the production tool program in two Gondolin
guests on the current Linux host. It checks exact file edits, stale digests,
independent workspaces, command failures, timeout, inspector denial and absence
of synthetic host files and credentials. Closing a guest must reap its original
QEMU process before the proof reports termination. The other guest must remain
usable. The report records content-derived guest image IDs and checksums.

This check needs Node 24.22.3, dependencies, readable/writable `/dev/kvm`, native
QEMU and `qemu-img`. It does not need host user namespaces or a separate host.
On APT based Linux, prepare private QEMU binaries and run it with:

```sh
CREW_GONDOLIN_QEMU_PATH="$(scripts/prepare-local-qemu)" npm run test:runtime:local
```

The helper unpacks packages under `.proof/local-qemu` and leaves system package
state unchanged. Existing system QEMU installations can run the npm command
directly. Gondolin is pinned to 0.14.0, with separate pinned ARM64 and x86_64
guest builds. The local proof exercises tool execution and VM termination;
the combined SQL/Temporal/physical-runtime journey remains a separate gate.

## Confined Pi cycles

`pi-coding.ts` checks each worker result against the model response observed
by the host. `pi-coding-session.ts` runs in the existing credential-free Pi
worker. It registers six explicit coding tools and `ask_owner`, with no ambient
extensions or operator configuration. Tool callbacks acknowledge proposals
without running effects. The SDK ends after one model cycle.

Host-authored linked-operation reports use Pi's real `custom` message format
with one allowed type, `crew.linked-effect-result.v1`. They add no owner receipt
or invented assistant call. The provider sees a labeled data reference in its
user-role transport; only authenticated SQL commands establish owner intent.
The host still verifies the complete prior history prefix and rejects newly
added worker messages other than the observed assistant response and known SDK
system entries.

References fit 32 KiB of encoded JSON, retain head/tail previews and the full
result digest, and identify the stored full-result artifact. Their identities
come from the messages themselves and the operation journal. Exact redelivery
is idempotent. A pending tool batch or exhausted checkpoint budget blocks a new
reference. Existing checkpoints keep their exact history without a second
reference-receipt list. The remaining linked-recovery journal and owner-consent
integration must establish the report's authority before using this projection.

The sole operation journal distinguishes observed Native calls from owner-linked
intent. A queued owner-linked operation has no Native call ID, execution generation,
or worker-slot claim. Its immutable identity binds the applied duplication consent,
original unknown operation, and exact request artifact. The original unknown still
holds ordinary admission; the link alone cannot authorize replacement execution.
Ordinary Native dispatch also refuses owner-linked rows. Physical cleanup and named
permission integration remain required before enabling that owner action.

The private runtime's linked-scope readback binds the original attempt and input,
its termination proof, installation, runtime policy, and verified workspace lease.
The lease digest identifies the provisioned workspace and security limits; it makes
no assertion about mutable file contents. Readback uses the current generation and
returns the original attempt's generation, so the same scope can be rechecked
after an empty paused generation. A scope readback supplies no dispatch permission.

The shared recovery contract carries an explicit scope offer. Linked consent
requires its artifact ID and digest plus literal duplication acknowledgment. The
full typed request is a separate, untruncated recovery-scope artifact. Native
clients require that matching artifact before enabling consent and echo its scope
in the saved command. These contracts do not enable server-side linked dispatch;
the authenticated journal transaction and private permission still need integration.

Scope artifacts are created only from a matching unknown journal operation,
finalized cleanup certificate, complete saved attempt enumeration, and private
runtime scope readback. Repeated readback reuses the same immutable artifact.
Its public projection retains the full typed request beside a bounded UTF-8
preview. Recording this data leaves the unknown result, Native history, owner
receipts and execution capacity unchanged.

Recovery cleanup has a separate durable release preparation. `JobEffects` coordinates
the runtime, broker, and allocator under the same SQL adoption identity. It attempts
every backend cleanup even when another backend fails. Release requires complete
coverage from all three backends and independent model-worker termination. Missing
coverage retains the slot. SQL is fenced before physical quiescence is requested.
A successful release records the complete evidence and frees the slot while the
unknown operations and Native history remain unchanged. This release grants no
successor generation or linked dispatch permission.

New cleanup artifacts and released executions use version 2 records. Legacy
cleanup artifacts, Stop proofs, and released executions remain readable without
rewriting their bodies or hashes. Retained result strings use the lossless SQL
encoding, including NUL characters. A lost result-acknowledgment reply is retried
before releasing a sealed generation.

Verified-result adoption also accepts a released execution with its matching
cleanup certificate. The original generation stays quiesced; ordinary late
completion cannot use that authority. The fresh-card owner transaction adopts
only the saved verified result and commits its actual Native delivery. Result
retirement has a separate immutable runtime acknowledgment. A lost acknowledgment
must be retried for the original attempt before a successor generation can start.

An owner may also retain the unknown result and stop after cleanup has released
the worker. That applied decision binds the finalized cleanup certificate and
records terminal consent for the old generation. Only the original observed
tool slots receive unknown/cancelled delivery; no effect starts and no worker
authority reopens. A preparation without the runtime acknowledgment is insufficient.

Encoded dispatch input fits 512 KiB. A larger observed Native proposal receives
a saved `input_limit` cancellation and error result before dispatch. Its exact
arguments remain in Native history and its full digest remains in the journal;
the cancelled row omits the oversized payload. Owner cancellation follows the
same path, so escaping overhead cannot strand Stop behind an unrecordable call.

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
disabled. No public job endpoint enables execution yet.

`job-runtime.ts` connects the physical tool image to the privileged quota
allocator. The execution account owns its rootless Docker socket. Its private
API uses a separate client group, which must not grant access to that socket.
`JobRuntimeClient` checks the API directory and socket ownership and permissions
on each call, bounds responses, and performs no automatic mutation retries.
After a crash the service replaces only its verified, inactive Unix socket.
`job-runtime-launch` refuses root and holds an exclusive kernel lock on the
private state directory across exec. It supplies a cleared environment.

Checkout-enabled runtime configuration contains the broker control identity;
it rejects database URLs. The execution account has no SQL connection or driver
dependency. A narrow `/v1/runtime-start` request forwards the exact prepared
start identity through the allocator's protected Unix socket. The Root
allocator requires its version-3 SQL policy, matching installation and pool,
and commits the existing one-use claim. The runtime checks the echoed request
and complete receipt before opening its retained handle's gate. A lost claim
reply cannot be retried as permission: SQL returns `spent`, which preserves the
historical receipt and never authorizes a second start.

The broker, allocator and runtime also authenticate each private control request
using Linux `SO_PEERCRED`. A bounded native reader receives the live accepted
socket descriptor; caller headers and body fields cannot supply its identity.
The allocator allows Root and its configured execution UID. Broker/runtime
configuration lists permitted worker UIDs in `clientUids`; Root and the runtime's
own account retain their administrative/control access. Socket group permissions
remain required. An omitted worker UID fails closed even if that user belongs
to the socket group.

The descriptor bridge uses Node's internal socket handle and therefore requires
the pinned Node 24.22.3. A changed Node version or missing descriptor/helper
refuses the request. The owned VM proof checks that the configured execution UID
can connect while another UID in the same socket group receives 403, including
when it sends a forged identity header. No process ID read here is used to
signal a process or infer command completion.

The physical registry retains the highest adopted generation for each job and
stable operation/attempt/container identities. It writes start intent before
issuing a start. Retries inspect that original attempt; missing containers and
lost start replies cannot authorize another start. A successor generation
requires quiescence with every prior attempt settled. Termination first fences
new dispatches, removes the known container, checks its cgroup, and revokes the
network lease before acknowledging. Confirmed termination carries no invented
exit code or command result. An interrupted command can remain uncertain.
The manager observes running attempts and their deadlines independently of
worker polling. Startup also verifies the actual cgroup path with a fixed
credential-free preflight container before accepting any repository work.

The application owns adoption, termination, and quiescence across all three
backends through `JobEffects`. The runtime manages its containers and networks.
Its allocator proxy forwards explicit control requests and releases the local
copy fence after a matching Root seal. Runtime startup does not adopt or seal
allocator authority. Replaying an adoption reports the saved phase. The controller
releases an inactive generation before requesting a fresh execution claim.

Allocator status, workspace allocation, recovery inspection, and snapshot waits
run outside the runtime's shared queue. The runtime tracks pending preparation
per job. Stop seals command authority and cleans up known containers before
waiting for that job's preparation, then checks cleanup again. A delayed reply
cannot start a container after the seal or delay cleanup of a sibling job.
Snapshot preparation fences workspace writers before its first asynchronous
step. A lost snapshot reply keeps that fence until a matching Root seal. Root
checks snapshot authority inside its pool queue before allocating storage.

Completion has two durable steps: retain the bounded result and observed exit,
then remove the container and revoke connectivity. A replacement manager can
finish this cleanup from the retained receipt. Only then does the attempt
release runtime capacity. SQL acknowledgment retires the result to a digest;
it cannot launch the operation again. A persistence failure after a write
starts holds the manager until restart and reconciliation.

The hosted `tests/proof/job-runtime/` fixture uses the actual allocator, assigned
container UID, kernel lock, Docker API, cgroups, and tool image. It launches the
production runtime entrypoint with root-owned configuration, then drives its
private API. The runtime owns each job's internal dual-stack bridge, separate
proxy, and firewall rules. A public dependency HEAD request exercises their
integration. Full bypass coverage of that lifecycle, SQL/Pi/Temporal dispatch,
and installation on the production host remain qualification gates. There is
no automatic unconfined or direct-network fallback.

Repository commands may change permissions on their own workspace, home, and
cache roots. The allocator checks their owner, device, project inheritance, and
quota on reuse. The enclosing execution-owned directory remains private and is
never mounted into the job.

The egress proxy is packaged in `packaging/coding-egress/` with the same pinned
Node base as the coding tools. Its address policy is `job-egress-policy.ts`,
which reuses the webhook destination validator. The proxy validates a bounded
configuration, binds both job-facing addresses, refuses kernel forwarding, and
pins every upstream connection to checked DNS answers. Its image health check
connects to both listeners. `scripts/stage-zod` stages only the lockfile-pinned
schema package after checking archive integrity and safe extraction.

The hosted egress proof builds this image, reads its source files back to
compare their hashes, and then exercises public downloads and bypass attempts.
Both execution images also check source readability as UID 65534 during the
build. This rejects files hidden behind an untraversable parent directory even
when a privileged image copy could read them.
`JobEgress` connects this image to `JobRuntime`. Network and proxy identities,
including interrupted setup/revocation, share version 2 of the private physical
registry with attempts. Repository tools receive only their job's proxy address;
the proxy receives bounded, credential-free policy through `CREW_EGRESS_CONFIG`.
The service reads its configuration from a protected root-owned file. It checks
image identity, both network attachments, listener health and private firewall
rules before returning a lease. Revocation removes the proxy before control
acknowledgment, then removes the job bridge once its last endpoint is gone.
An interrupted termination continues on service restart.

Each attempt binds its tool kind as well as its input digest. The host checks
the returned kind and distinguishes the helper's exit from the repository
command's exit. A shell failure, signal or timeout remains a tool error even
when the helper successfully returned its JSON result.

`RootlessNetworkNamespace` and `job-network-guard` restrict firewall changes to
the dedicated daemon's network namespace. The guard first verifies the rootless
UID mapping, refuses the VM's initial namespace identity, opens the expected
namespace once, enters that descriptor, and verifies it again before executing
a utility. Replacing the namespace path cannot redirect a checked operation.
The native parent retains the inherited manager lock until the utility exits,
so a replacement manager cannot overtake an unfinished firewall change.
`JobFirewall` derives bridge and chain identities from the installation/job IDs.
It checks existing chain contents and references before using an atomic restore
transaction. Retried setup/removal converges; an unexpected reference holds
without flushing the chain.
