# Broker process supervision

`native/job-broker-launch.c` provides the process boundary for the credential
broker. The broker retains a supervised handle, obtains an independent SQL
first-start grant, and opens that handle's gate once. The operation journal
commits the complete result before acknowledging the broker receipt.

The model can request `read_github_issue` and `fetch_repository`. Repository permission comes from an
applied authenticated owner message naming that exact repository, or an exact
owner approval card. Initial owner-text binding uses SSH; another transport and
a changed repository require an owner card. Approval
settles the original request as never executed; the model must make a fresh
request. Pause and Interrupt retain the card, Stop closes it, and the service
expires unanswered cards without an app connection. Checkout and publication writes still need their orchestration before they
become tools.

The launcher accepts a protected cgroup root, attempt UUID, credential UID/GID,
root-owned Node and worker files, a random gate nonce, and a trusted allocator
root/inode/project with an explicit mutation or read-only view mode. Every program ancestor
must belong to root and deny writes by other users. The cgroup root and every
ancestor's `cgroup.procs` must also remain under root control. Placement below a
delegated user cgroup is refused.

The launcher creates one deterministic cgroup and refuses an existing attempt.
Both its supervisor and worker enter that scope. The worker gets a new PID
namespace, a private `/proc`, and one read-only cgroup mount. It closes inherited
descriptors, clears supplementary groups and capabilities, changes UID/GID,
and sets `NoNewPrivileges`. These boundaries prevent it from moving itself out
or reaching another same-user process's writable cgroup view through `/proc`.

Only then does the supervisor report a bounded ready receipt with the real
outer PIDs, nonce, and cgroup inode. The worker waits for the exact nonce before
executing Node or accepting its operation input. EOF, an incorrect nonce, or
the gate deadline ends the launch. Its environment is rebuilt before Node runs.
The broker must persist and verify the handle and committed SQL authority
before supplying that gate. `JobBroker` and `JobPhysicalStarts` implement this
sequence; a repeated SQL grant is evidence that the gate was spent, rather than
permission to open it again.

Termination must use the full cgroup and verify both an empty `cgroup.procs` and
`populated 0`. A parent PID or process-group exit alone cannot establish that
detached descendants stopped. Scope directories and receipts must remain
available until the journal commits and acknowledges the result.

## Current-host qualification

On Linux with Node 24.22.3, KVM, native QEMU, `qemu-img`, and a C compiler with
static libc, run:

```sh
CREW_GONDOLIN_QEMU_PATH="$(scripts/prepare-local-qemu)" npm run test:runtime:broker-scope
```

The check creates an owned pinned VM with network access disabled. It changes
cgroup permissions only inside that guest, guarded by an owned-session token
and refusal to reuse an existing cgroup mount. It proves an outside same-user
process can migrate, then verifies that the protected worker cannot use that
mount or reach the outside process through `/proc`. It also checks refusal of a
writable ancestor and duplicate attempt, no worker execution before the gate,
environment clearing, capability removal, and termination of a real detached
double-forked heartbeat process. A separate same-user process survives the
termination. All owned processes, cgroups, mounts, and QEMU are removed before
the check reports success.

The report records actual KVM observation and source/binary hashes. It qualifies
the launch gate, full process scope, fixed resource limits, and private quota
views. It does not qualify SQL first-start authorization, Git/GitHub
reconciliation, production credential loading, or the combined production
systemd/Docker deployment.

## Offline object import

`job-broker-git.ts` owns a separate private bare repository. Its local import
and commit methods accept manifest data and retained byte streams without
using network credentials. Repository binding, SQL permission and the selected
credentials for network methods remain the caller's responsibility. No method
accepts an arbitrary command, remote URL or container Git directory.

Git runs with a new environment and an empty private home. Its exact config and
unborn HEAD are checked before commands. Shared permissions are explicitly
private, independent of the caller's umask. The module refuses configuration
changes, alternates, grafts, common-directory redirection, replacement refs,
symbolic object directories, and substituted object files. Git receives no
container index, config, hooks, or object directory.

Retained bytes stream into private temporary files, with exact byte counts,
SHA-256, and Git object hashes checked before import. Git's stored objects are
read back and checked, and the object files and containing directories are
synced before returning. Commits use the exact prepared raw object bytes,
including author, committer, parent, timestamp, and unchanged message endings.
Readback can verify an expected commit after a missing result. Missing or
incomplete object graphs remain unproven and never cause automatic recreation.

The disposable-Git tests cover SHA-1 and SHA-256, binary content, Unicode names,
executable modes, safe links, exact commit metadata, interrupted or changed
streams, hostile metadata, inherited object-directory overrides, and missing
source objects. They qualify local Git mechanics; publication authorization
and supervised broker integration remain separate work.

## Credential-free history bundles

The same object store exports a full version 3 bundle for one prepared commit
and bundle ID. It streams Git's output into an exclusive private file under a
byte limit. Its header must advertise only the pinned tip and object format,
with no prerequisites or other capabilities. Exported bundles contain Git
objects and a controlled reference; they contain no repository configuration,
hooks, credential helper, or authenticated remote.

Validation unpacks the bundle into a new empty private repository and checks
the expected commit and complete graph with Git. Checking the bundle header
alone would miss a corrupt pack or missing history already present in the
broker. The file becomes read-only only after validation, file sync and directory
sync. Readback verifies those retained bytes without exporting again. Partial
files remain incomplete, and an existing bundle ID cannot be overwritten.

Tests import both SHA-1 and SHA-256 bundles into independent repositories and
compare both history entries, tree modes, links and blob bytes. They also cover
corrupt packs, a checksum-valid pack missing its advertised tip, extra refs,
prerequisites, alternate capabilities, ref-directory redirection, and the byte
limit. Runtime checkout still needs integration. The byte limit bounds the packed file; operating-system
quotas and resource limits must also bound unpacked storage and Git's memory.

The fixed recipes follow Git's [bundle format](https://git-scm.com/docs/bundle-format)
and [bundle commands](https://git-scm.com/docs/git-bundle).

The private broker artifact endpoint streams the retained bundle or source
manifest by the original fetch operation UUID. It requires the current active
job generation and adoption, plus the exact full completion retained by Root.
After acknowledgment, the retained completion digest still proves that same
producer. A later generation may read that completed producer under its own
active fence; this never grants another fetch or imports an unknown result.

Read-only allocator inspection refuses missing or incomplete broker workspaces
without allocation or repair. Root opens only derived files through pinned
directory descriptors, checks ownership, device, modes, link count and exact
length, and hashes bounded chunks while streaming with backpressure. Before
the terminal response, it rechecks the file and authority and closes every
descriptor. The client independently verifies identity, selection, length,
digest and the final verification trailer. Failure leaves the transfer
unqualified; a consumer must stage bytes until that verification succeeds.
Cancellation, Stop, adoption and shutdown cover pending opens and blocked
readers. Cleanup coverage includes every open read and retains cleanup failures.

The owned KVM proof reads a real multichunk SSH fetch bundle after SQL completion
and acknowledgment. It checks source identity, rejects linked, changed and
truncated files and malformed responses, and verifies that Stop closes actual
file descriptors before quiescence. Runtime orchestration, checkout installation
and replacement reconciliation remain separate work.

## Independent checkout import

`job-checkout-import.ts` builds a fresh local repository inside the supervised,
unprivileged checkout helper. It accepts typed bundle/source receipts and fixed
input filenames in a trusted private stage. It refuses a nonempty stage and
never erases or repairs one after failure. The helper validates input ownership,
read-only modes, length and SHA-256, the exact bundle header and object-count
limit, and the complete Git graph in a new repository. It independently compares
that graph's tree and blob identities with the source manifest.

Tracked files are copied from raw verified blobs, with executable modes and safe
symlink targets preserved. Repository attributes cannot change those bytes.
The local index and HEAD retain history; controlled configuration disables
hooks, filters, global configuration and network protocols. The helper reads
back stored files, checks the complete directory listing, and syncs source and
Git metadata before returning an import receipt. Directory traversal keeps a
bounded number of descriptors open. The fixed recipes follow Git's
[batch object format](https://git-scm.com/docs/git-cat-file),
[index import](https://git-scm.com/docs/git-read-tree), and
[attribute precedence](https://git-scm.com/docs/gitattributes).

Disposable Git tests cover both object formats, binary and decomposed Unicode
bytes, links, executable modes, inherited hook injection, conflicting manifests,
corrupt or incomplete history, extra refs, path aliases and a 64-descriptor limit.
The owned KVM proof imports an actual SQL-authorized SSH fetch as UID 65534 under
the quota guard, with read-only inputs and no access to a protected root canary.
This qualifies the import primitive. The runtime still needs its own journaled
checkout operation, private stage/installation marker, Docker integration and
atomic installation into a verified empty workspace.

## Journaled branch fetching

`fetch_repository` takes an exact repository, branch and SSH/HTTPS transport.
It uses the same operation journal, owner binding, scoped approval lifecycle,
workspace preparation and independent SQL first-start protocol as issue reads.
The service chooses its operation UUID and prepares the fixed recipe without
contacting Git. SQL independently checks the repository, transport, branch,
operation identity and actual workspace receipt. Changing the transport away
from the initial SSH default requires an owner card even when owner text names
the repository. Approval never executes the original cancelled request.

Inside the gated worker, a fixed `ls-remote` request resolves the requested
branch, and the existing pinned fetch must return that exact commit. Movement
between those reads refuses the result. The worker also records the derived
job branch's observed tip or absence; a failed read never becomes absence.
These are observations, and later publication must obtain fresh readback.
The model cannot choose a remote URL, process arguments, credential source or
output path. Branch selection currently supports GitHub SHA-1 repositories;
the separate internal pinned recipes also qualify SHA-256.

An authorized fetch retains one validated credential-free history bundle and a
verified source manifest under its operation UUID. Its full completion reaches
SQL and the Native tool result before the physical receipt is acknowledged.
Replayed preparation, dispatch and completion preserve one operation and start.
The owned PostgreSQL/KVM proof performs both an actual issue read and an SSH
branch fetch, using generated credentials and an owned Git server. Its Native
proposals are controlled fixture data. No live GitHub publication or paid model
request is part of that proof. Runtime checkout is the next separate operation.

## Verified source inventories

A fetched parent tree has its own retained manifest. `BrokerGitRepository`
reads the exact commit and its recursive NUL-delimited tree, then hashes blob
bytes through one `cat-file --batch` process. Large ordinary files stream through
the hashes; only safe symlink targets are retained as content. The normalized
entries must reconstruct the commit's actual Git tree. Submodules, unsafe link
graphs, malformed names, missing objects and exceeded content limits refuse the
inventory. Both SHA-1 and SHA-256 are explicit formats.

The canonical manifest records paths, normalized modes, content hashes, Git blob
identities, the commit and reconstructed tree. It is bounded to 32768 entries and
16 MiB of metadata, with content bounded by the broker's configured byte budget.
The broker syncs a read-only private manifest and its directory before returning
a compact receipt under its operation-scoped source UUID. Repeating that
identity verifies the same file; a partial, changed or substituted file is held
instead of repaired or overwritten. A new explicit fetch gets a separate source
identity, so it cannot overwrite or borrow its predecessor's partial artifact.

New native fetch workers retain that receipt alongside the validated bundle.
Historical fetch facts still decode without an invented source inventory. When
present, the source receipt and bundle must name the same fetched commit. The
complete inventory remains a private file rather than expanding the bounded
worker-result facts. Runtime bundle delivery, atomic checkout, and admission of
the model's checkout tool remain separate integration work.

Disposable real Git tests compare exact binary bytes, executable modes, Unicode
names and links with both object formats. They also exercise malformed trees,
changed or partial retained manifests, wrong object types, interrupted batch
output and actual content-budget refusal. The owned native SSH fetch proof
checks the retained parent manifest and its digest after real gated workers.
The fixed recipes follow Git's [tree listing](https://git-scm.com/docs/git-ls-tree)
and [object streaming](https://git-scm.com/docs/git-cat-file) contracts.

## Fixed GitHub requests

`JobGitHub` provides authenticated identity, repository, issue and PR reads,
draft creation, and PR conversation replies. Its methods construct fixed
routes and bodies. No generic endpoint, merge, ready-for-review, administration
or authenticated shell interface exists. Only the gated broker worker and
explicit fixtures can import credentialed GitHub or Git mechanics; the import
check rejects those dependencies in controllers and relays.

The trusted worker must supply its selected credential after durable launch
authorization. This module does not load operator credentials. Each request
runs the actual `gh api` command with a private config, an empty private home,
and a new environment. Tokens use the child environment; bodies use standard
input. Neither appears in command arguments or error output.

Update checks and telemetry are disabled explicitly. GitHub CLI 2.106.0 can
spawn a detached telemetry sender after the request command exits; that sender
can recreate its deleted private config directory. CI exposed this behavior,
and the same release reproduced it locally. Cleanup cannot rely on the command
process exiting while such a sender remains enabled.

GitHub CLI's private Unix-socket transport connects to a local adapter that
forwards one exact method, path, and body to `api.github.com` over validated
HTTPS. The adapter refuses redirects before GitHub CLI can follow them, and
caps response size and request duration. Pagination validates the next URL
against the same route, filters and next page. A failed page or the 64-page
limit blocks reconciliation instead of reporting absence. API requests pin
version `2026-03-10`.

Prepared publication facts include numeric repository and authenticated user
IDs. Readback checks those identities, branch/base, target commit, exact marked
content and draft status. A copied marker, changed author or content, advanced
head, or multiple candidates is a conflict. Conversation replies use the issue
comment feed and verify the PR identity. An absent result is a fact only; it
never authorizes another write.

The local TLS fixtures exercise the actual GitHub CLI with synthetic tokens,
certificate validation, all-page reads, failed pages, redirects, oversized
responses, exact body bytes, and lost PR/comment replies followed by readback.
They contact only owned loopback endpoints and remove the temporary sockets
and config. They do not qualify the pending SQL first-start gate, retained
physical receipts, operator credential loader, or production broker wiring.

The response contracts follow GitHub's [pull request API](https://docs.github.com/en/rest/pulls/pulls?apiVersion=2026-03-10),
[issue comment API](https://docs.github.com/en/rest/issues/comments?apiVersion=2026-03-10),
[pagination rules](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api),
and [API versions](https://docs.github.com/en/rest/about-the-rest-api/api-versions).

## Durable first-start claims

Migration 079 adds a once-only physical-start claim to `job_operations`.
The logical operation remains the only journal. Existing operations receive no
invented claim, and their saved JSON, result and acknowledgment formats remain
unchanged. A claim is permission to open a retained launch gate; it does not
prove that a process started or stopped.

Reservation fixes the launch protocol before dispatch. Existing operations and
ordinary runtime callers use `legacy_runtime`; they cannot acquire a nonce or
change their protocol later. A reservation for `sql_nonce_v1` requires that same
explicit protocol at logical dispatch, so the ordinary runtime path refuses it.
The protocol is private service metadata, outside model tool arguments.

`JobPhysicalStarts` uses a separate database connection. SQL checks the exact
owner, job, operation, attempt, generation, backend, input digest and prepared
digest. It also checks the compiled catalog digest, installation and recovery
instance, active authority, owner desired state, pending owner commands and
active model segments. Claiming locks the same job row as owner control and
logical dispatch. An uncommitted dispatch cannot pass that check.

The helper returns `claimed` only after its own transaction commits. Every
later call returns `spent`, including a call with a different nonce. Inspection
returns facts only. Claimed metadata cannot be cleared or replaced, and the
existing journal deletion/truncation guards preserve it. This durable guard
will permit physical receipt cleanup without granting another first start.

The claim and inspection functions deny public execution by default. A physical
service login needs explicit execution grants; it does not need table reads or
updates. The disposable PostgreSQL tests use a real restricted login, compete
for the same claim, roll back an uncommitted dispatch, and force a deferred
commit failure. Backup/restore retains two nonempty claims and the restricted
function privileges while restored execution stays held.

These checks qualify SQL permission using the current runtime catalog. They
launch no process. The broker registry must still retain its actual supervised
handle before claiming, release the gate only for a fresh committed claim,
and preserve unknown outcomes after crashes. Production runtime and broker
dispatch do not use this helper yet.

## Remote branch preconditions

`native/job-git-push-guard.c` is a broker-owned pre-push policy hook. It compares
Git's actual remote advertisement with the prepared remote, job branch, old
object ID and target object ID. It accepts one exact update from a literal
object ID to `refs/heads/codex/crew-<jobId>`. Deletion, extra updates, another
source or destination, changed remote arguments and malformed input fail.
An empty update list is allowed only when the prepared old and target IDs
already agree.

An earlier `ls-remote` check would leave a gap before the push connection.
The pre-push check sees that connection's advertisement. Git's normal server
comparison then rejects a change during transfer. This permits normal
fast-forward pushes with an exact old-ref precondition, without force or lease
flags. Repository-provided hooks stay outside the selected policy directory.

Actual disposable-Git tests cover SHA-1 and SHA-256, creation, fast-forward and
unchanged tips, a rewind that would otherwise allow fast-forward, rejected
non-fast-forward updates, wrong refs, extra tags, hostile repository hooks,
and deletion of the remote ref after advertisement. This helper starts no
subprocess and accepts no command. The broker's push recipe must still select
and verify its protected hook directory; credential handling, durable result
retention and SQL reconciliation remain pending integration.

The policy uses Git's documented [pre-push hook contract](https://git-scm.com/docs/githooks#_pre_push).

## Scoped HTTPS credentials

`native/job-git-credential.c` implements Git's credential-helper protocol for
one prepared GitHub repository. It receives a selected token from the trusted
broker environment after launch authorization. It does not discover or load
operator credentials. A get request must identify HTTPS, `github.com`, the
exact repository path and the fixed token username. Missing paths, duplicate
scope fields, another host or repository, injected values and malformed input
return no credential. Advisory authentication headers do not expand the scope.

Store and erase notifications create no cache. The helper starts no process,
accesses no files, and sends credentials only through its pipe to Git. The
future HTTPS recipe must clear inherited helpers, enable `credential.useHttpPath`,
disable prompting and redirects, and select this protected helper explicitly.

Tests exercise the compiled helper and the actual Git credential machinery
with synthetic tokens and an empty private home. They prove scope checks and
cache behavior. Production dispatch and the broker credential loader still
need integration; no operator login files are read by these tests.

The helper follows Git's [credential protocol](https://git-scm.com/docs/git-credential)
and [helper configuration](https://git-scm.com/docs/gitcredentials).

## Fixed Git transfers

`BrokerGitRepository` owns local object storage and fixed fetch, push and
readback methods. `job-git-network.ts` constructs normalized GitHub remotes and
the selected transport settings. Credentials and helper paths are trusted
worker context; methods accept no arbitrary remote URL, argv or shell body.

Fetch writes one unique operation ref, compares its actual commit with the
prepared source identity, checks the complete object graph, and syncs packs,
the ref and containing directories. An existing operation ref cannot be
overwritten. Readback verifies the original ref and graph without fetching
again. Packed refs, grafts, alternates, replacements and configuration changes
cannot redirect this private store.

Push checks ancestry and uses one literal target object and the derived job
branch. It selects the broker policy hook and uses normal push flags. Remote
readback distinguishes matching target, unchanged old value, other movement
and absence. A failed read throws instead of becoming absence; none of these
read methods sends a write.

HTTPS clears inherited credential helpers and headers, verifies TLS, and
disables redirects, cookie persistence, prompting and connection reuse. The actual Git
fixture exposed libcurl replaying an update after a lost reply on a reused
connection. HTTP/1.1 with `Connection: close` removes that replay in the
qualification: one authenticated update changes the real remote ref, its
reply is dropped, and readback observes the expected target without another
update request.

The owned HTTPS fixture uses real Git and `git-http-backend`, a loopback
CONNECT proxy, synthetic credentials and an owned certificate for `github.com`.
It covers fetch, commit, normal push, exact remote-old checks, missing replies,
changed source refs, redirects, unavailable reads and untrusted TLS. Effective
SSH settings are also checked without a connection: no user config,
interactive prompts, forwarding, shared sessions or host-key updates. This
does not qualify authenticated SSH transfer. The protected worker views,
credential loader and complete broker lifecycle still need
integration before Native publication tools are enabled.

## Durable broker receipts

`BrokerState` retains the exact prepared recipe, original input digest and
prepared digest under a kernel directory lock. Provisioning is explicit and
requires an empty directory. Opening existing state requires its retained
instance marker and the configured installation, instance and policy identity.
A missing, replaced or rolled-back registry puts a running manager on hold.
Writes use the held directory descriptor, exclusive temporary files, file sync,
atomic rename and directory sync. Inodes are compared as integers without
losing precision.

Receipt transitions retain a gated handle, then the committed SQL start claim,
then completion and whole-scope death evidence. Spending the gate is once-only:
its receipt must match the target, both digests, nonce and installation identity.
It is persisted before a caller can write gate bytes. A termination seal blocks
a delayed gate. Reopening state seals every active generation and retains each
interrupted launch as uncertain; neither status nor reservation replay grants
another start. Completed results survive replacement until ACK. ACK retains a
tombstone; it does not delete history or make an attempt UUID reusable.

The Root service launcher checks program, configuration and state paths and
all their ancestors before executing the service. It holds the actual state
lock across execution, removes inherited descriptors, clears the environment
and supplementary groups, and uses a private working environment. The scope
launcher shares the same protected-program path policy.

The ordinary-user tests exercise the storage mechanics with real locks and
killed managers. Their process-receipt values are synthetic transition inputs.
`npm run test:runtime:broker-state` separately exercises the unchanged storage
module through the actual Root launcher in an owned KVM guest on this host. It
proves Root file ownership, concurrent-manager refusal, killed-manager recovery,
sealed replay, protected ancestors, and inherited environment/descriptor
cleanup. That proof uses no synthetic process receipts and performs no SQL
start claim or credentialed operation. The separate broker-scope proof covers
actual gated processes and whole-cgroup termination.

The production broker service now joins this registry with independent SQL
admission and backend cleanup. ACK-authorized receipt garbage collection remains
required before indefinite publication watching. The current registry retains at most
4096 physical receipts and holds at its bound; indefinite watch must have safe
receipt collection before using it.

## Independent process observation

`BrokerProcesses` reads actual boot identity, process birth times, UIDs,
parentage and cgroup membership before returning a gated handle. It checks the
retained cgroup inode and protected ancestors independently of the launcher's
JSON. A live process, wrong inode, unrelated same-UID process or different
boot cannot establish death. Termination writes only the retained scope's
`cgroup.kill`; the resulting receipt requires two empty, unpopulated scope
observations and all recorded process identities gone. Receipts retain the
identities actually checked, including their birth times.

A manager can crash before retaining Ready. Recovery discovers the original
deterministic scope and records that narrower fact. It can terminate the scope
and prove physical cleanup without inventing a supervisor handle or claiming
that the operation did not run. The registry keeps its outcome uncertain and
blocks fresh adoption until logical recovery resolves it.

The current-host scope proof runs this module against the actual native
launcher. It exercises gated handles, withheld input, rejected live/wrong-scope
proofs, a lost-Ready scope, and a running worker with detached double-forked
children. Scope termination stops their real heartbeat while an unrelated
same-UID process survives. The fixture removes every owned scope and reaps its
processes and VM. SQL admission and credentialed execution remain separate
integration work.

## Completion evidence compatibility

`operationCompletion` reads the historical `{kind, result, exit}` body exactly
and a version 2 body with an immutable operation target and backend evidence.
The new target binds the job, owner, generation, operation, attempt, backend,
original input digest and prepared digest. Broker evidence retains the actual
handle, committed start receipt, exit, output digest and whole-scope death.
Allocator evidence retains the candidate receipt and settled I/O proof; it
makes no claim that the shared allocator daemon died.

Result projection and timestamps use the saved evidence variant. Container
ACK code explicitly requires container evidence. Migration 080 permits its
existing ACK body against versioned runtime evidence and requires every new
completion target to match its journal row. Linked outcome artifacts must
match the complete saved outcome. Historical completion, ACK, Native message
and artifact bodies are not rewritten.

The PostgreSQL tests cover versioned runtime completion, exact Native output
and timestamp, retry, ACK, changed input/preparation/attempt refusal, and legacy
hash preservation. The real archive fixture now retains both historical and
versioned results, including an ACK and exact Unicode/null output. Broker and
allocator schema tests use explicitly synthetic receipts; actual process and
allocator qualification remain the separate current-host proofs. The enabled
catalog includes six workspace tools and `read_github_issue`. The issue read
uses production dispatch and backend cleanup; the remaining publication tools
still require their own trusted preparation and recovery integration. Versioned retirement and source facts are described below.


## Fixed broker scope resources

The native launcher applies the `publication_v1` profile before attaching any
process or publishing Ready: 512 MiB of memory, no swap, one CPU, and 128 tasks
including threads and descendants. It enables whole-group OOM termination and
clears inherited OOM exemptions before forking. Missing controllers or failed
limit writes refuse launch before input or credentials can be read.

`BrokerProcesses.observeReady` independently checks the actual kernel values
and both processes' OOM policy. The retained handle binds the policy digest.
A matching label alone cannot qualify a differently configured scope.

The current-host KVM proof uses actual process exhaustion, CPU throttling
counters and whole-group memory OOM. It starts each resource scope from an
OOM-exempt parent and verifies the exemption is cleared. The process probe
uses native forks and synchronous reporting: creating a reporting thread at
an exhausted task limit can itself crash Node before it writes its witness.
Kernel event counters, real scope death and cleanup are retained independently.
These are enforcement tests, not throughput measurements.

The native supervisor also enforces the fixed lifetime described below.


## Protecting quota metadata

The owned EXT4 test exposed a quota escape: an unprivileged directory owner
with no capabilities could clear project inheritance, change the project ID
to zero, and create an unaccounted file. Hitting `EDQUOT` during ordinary writes
alone did not prove that the job could not undo its accounting.

The shared native quota guard denies the file-attribute and file-flag mutation
ioctls before repository code starts. It preserves the container's existing
seccomp policy and follows every fork and exec. Inspection remains allowed.
The broker installs it after dropping identity and capabilities, before Ready
or gate input. The command image installs it before its fixed Node entrypoint;
container adoption also checks that entrypoint and rejects extra arguments.

The current-host EXT4 proof retains both the successful unprotected escape and
the denied guarded attempt, using the same directory and unprivileged actor.
Its Root parent restores all probe metadata and deletes the owned probe file.
The actual command-entrypoint proof executes an independent syscall probe in
a shell descendant: all three mutation requests return `EPERM`, while an
inspection of an invalid descriptor still returns `EBADF`. The guarded image
is also built without network access and tested with its actual entrypoint.
The local Docker check uses an owned rootful fixture with explicit `runc`;
full production rootless/systemd qualification remains separate.

The source header is shared by the image and broker launchers. The image build,
current-host VM proofs and rootless CI record the sources used. Commands that
exit or exhaust resources still require independent scope cleanup; the guard
never turns an unknown operation into a successful result.


## Broker storage leases

Allocator policy version 2 explicitly configures a credential UID and GID
separate from execution. Its digest includes that policy. Version 1 keeps its
existing digest and does not provision broker views.

The allocator creates private per-job broker roots beneath its protected pool.
Their `work`, `home`, `tmp` and `output` directories belong to the configured
credential identity. All share the existing job project ID, byte limit and
inode limit with its workspace and retained candidates. Broker storage does
not reserve a second budget. Root-owned parents prevent execution and command
accounts from traversing the private roots directly.

The reservation records broker intent before creating directories and records
readiness after syncing them. A repeated allocation verifies the retained
root inode, ownership, project and limits. A missing ready view is refused;
it is never initialized again. Request bodies cannot choose paths or UIDs.

The current-host allocator proof runs both policy versions through the actual
private Unix service on EXT4. It verifies shared accounting, exact directory
ownership, duplicate allocation, malformed input and missing-view refusal.
An actual UID 2000 writer reaches `EDQUOT` under the same job budget. Both
journeys also repeat the retained-candidate, daemon-loss and registry-loss
checks. All owned mounts, daemons, loops and VM are removed. The separate
broker-scope proof mounts the retained views into its private namespace.


## Private worker filesystem views

The native launcher requires a retained broker lease root, inode and project.
It verifies protected Root ancestors, EXT4 project accounting and the existing
hard limits. It reuses the job's work directory and creates fresh attempt-UUID
subdirectories for home, temporary files and output. Reusing an attempt view
is refused. All four views retain the same job quota; another attempt cannot
read the selected credentials or temporary output through these private mounts.

After entering its private mount namespace, the launcher reopens the source
directories in that namespace and checks their pinned device and inode. It
masks `/home`, `/root` and `/run`, makes the complete mount tree read-only,
and binds only the quota views at `/run/crew-worker/{work,home,tmp,output}`.
Read-only operations receive a read-only work mount. Both `/tmp` and `/var/tmp`
refer to the attempt's quota-bound temporary directory. Host shared memory and
other host paths remain read-only. All privileged source descriptors close
before the worker drops identity and receives input. Node's SIGUSR1 inspector
activation is disabled.

`BrokerProcesses.observeReady` requires the trusted allocator lease and expected
view mode separately from Ready. It checks the worker's actual mounts, mask
contents, device/inodes, ownership, groups, capabilities and resource policy.
The retained handle includes the lease digest and independently observed view
identities. Changed quotas, substituted views or a mutation mount requested as
read-only cannot supply a verified handle.

When `/etc/resolv.conf` resolves into `/run`, the native launcher preserves only
that public regular file by binding its retained inode read-only into the masked
runtime tree. The source and its ancestors must belong to system identities
below UID 1000, remain publicly accessible and refuse group/other writes. This
supports static system resolver services while excluding every job identity.
Independent process observation verifies the source inode, mount policy and exact
visible directory contents before the SQL claim or credential read. The rest of
`/run` stays masked. Owned-VM checks cover Root and system-service sources,
read-only enforcement, hidden sibling files, and rejection of job ownership,
private/writable ancestors, writable sources, hard links and oversized files.

The immutable prepared recipe also retains the allocator lease digest. The
registry accepts a handle only when its verified lease matches that saved
digest. Issue, pull-request and comment reads require read-only views; other
fixed recipes require mutation views. The recipe determines this mode, so an
observation cannot be upgraded by supplying a different Ready receipt.

The owned current-host proof uses the actual native allocator helper and EXT4
quota pool. It sends synthetic credential bytes only after the gate, checks
host and cross-job denial, hits actual `EDQUOT` in the mounted private view,
and verifies that concurrent read-only observation cannot mutate work or read
the first attempt's home. Resource exhaustion and whole-cgroup termination
remain part of the same proof. The separate SQL-authorized issue-read proof
below exercises the production dispatcher and credential loader together.


## Native lifetime bound

Each native scope has a 150-second lifetime, including its 30-second input gate.
The Root supervisor arms a one-shot absolute `CLOCK_MONOTONIC` timerfd and polls
it both while awaiting Ready and while awaiting worker exit. When it expires,
the supervisor sends `SIGKILL` through the child's pidfd. The handle refers to
the original task even if a numeric PID is later reused. Killing namespace init
also kills its detached descendants. The supervisor returns 124 after reaping
the child; a journal result still requires independent whole-scope death proof.

The Ready receipt identifies the timer descriptor and absolute expiration.
Root observation independently checks the actual timerfd, clock, one-shot
configuration, remaining time and matching expiration before retaining the
handle. A fabricated descriptor or later deadline is refused. Service crashes
and stalled operation pipes cannot reset or extend this native timer.

The owned scope proof leaves a gated worker and detached heartbeat running
without sending a service termination request. It waits for the unchanged
150-second production timer, requires timeout exit 124 and actual whole-cgroup
death, verifies that the heartbeat stopped, and confirms the outside same-UID
peer survived. The proof does not use a shorter compiled test deadline.

The launcher also binds its lifetime to the creating Root service. Its trusted
argument identifies that service PID; the launcher arms `PDEATHSIG` and checks
the parent before opening workspace or program paths. The namespace child arms
the same death signal and checks a retained supervisor pidfd before and after
dropping identity, because changing UID clears the signal. That descriptor
closes before Ready or worker execution. Ready observation requires the
supervisor's actual parent to be the observing service.

The owned proof kills the service after Ready and synthetic input, then requires
independent whole-cgroup death, a stopped heartbeat and a surviving unrelated
peer. A wrong expected parent is refused before scope creation. These signals
do not replace death evidence or prove that a missing pre-Ready launch never ran;
an unresolved launch remains held for recovery.

## Registry and process supervision

`JobBroker` joins the locked retained registry with the configured cgroup
inventory. Unknown scopes and changed cgroup identities hold adoption. A new
generation also requires retired prior attempts and fresh independent death
checks. Replaying an adoption for a sealed generation cannot report it active.

Termination seals the generation and records unfinished attempts as uncertain
before touching processes. It attempts each retained handle even when another
fails. A known intent whose Ready was lost can retain its populated deterministic
scope before terminating it; that narrower record does not invent a worker
handle or an effect result. A missing or empty pre-Ready scope remains unresolved:
the launcher could still be outside it before attachment. Cleanup reports
failure after attempting the other scopes, and refuses quiescence while any
required death or scope identity is unproven.

Physical quiescence can retain an unknown operation with real death evidence.
It does not retire that operation or authorize another generation. Repeated
cleanup verifies death again while preserving the original retained evidence.
Graceful shutdown stops admission and finishes each job's cleanup before changing
the next job's registry entry. This preserves the complete-inventory identity
check during shutdown. A failed job remains a failure while shutdown attempts
the remaining jobs. Shutdown failures emit a bounded `crew.broker.shutdown_refused`
event without provider output or credentials.
The owned current-host proof combines the actual locked Root registry and
native scopes, including a lost Ready, one deliberately wrong retained inode,
an unresolved intent, an orphan scope and an unrelated surviving process.
The separate SQL-authorized issue-read proof exercises production dispatch,
the private service and selected synthetic credential loading together.


## Selected credential files

The private Root credential loader reads only the source selected by the fixed
recipe. Local commit and bundle recipes read neither source. GitHub and HTTPS
Git use the configured account in a file-backed `gh` hosts file; SSH Git uses
the configured identity and known-hosts files. It does not scan accounts,
profiles or SSH agents, switch accounts, or fall back to another source.

Both legacy and current `gh` file formats require the configured active account.
Conflicting active tokens, missing selected tokens, YAML aliases, duplicate keys,
unsupported tags and oversized input are refused. File reads are bounded and
check ownership, permissions, link count, ancestors and unchanged metadata.
Private credential files require the configured operator owner; public known
hosts may also belong to Root. The broker credential UID must differ from the
source owner. Returned material belongs only in the freshly gated worker pipe,
with no credential fields in prepared plans, state or result receipts.

The owned Root VM proof uses synthetic files and checks both accepted formats,
twelve rejected GitHub sources, source selection, local-only work and SSH file
material. It reads no operator credentials and makes no authenticated network
request. Keyring-only logins and existing operator SSH agents are not supported
as sources by this loader.
Dispatch integration must enforce the SQL claim and durable gate spend before
calling it; this file-reading proof does not qualify that integration or an
authenticated SSH transfer.

## Fixed private worker

Before new model work, the controller prepares the broker workspace through
`JobEffects`. The private request names the exact job generation and adoption.
The broker checks active authority before and after allocation. Its receipt
contains the lease digest and service identity, with no paths or credentials.
SQL retains that receipt immutably on the execution claim. Repeated observation
of the same lease preserves the original saved receipt.

Pending preparations appear in broker coverage. Stop seals the generation
before waiting for its allocation, and an interrupted preparation cannot return
an active receipt. A request arriving after seal cannot allocate storage. This
resource preparation neither launches a worker nor grants physical first-start
permission. Publication tools still require their trusted prepared operation
and the independent SQL start decision.

The worker accepts one bounded JSON header followed by the frozen manifest's
ordered blob bytes. Commit preparation retains the exact candidate receipt and
checks its job, generation, binding revision and Git tree. The worker checks the
complete manifest digest and imports each blob by its content and Git hashes
before committing. Missing, extra or corrupted bytes cannot produce a commit
receipt. Fetch also exports a complete bundle under its stable operation UUID.

Private prepared values include the SQL header: backend, logical kind and
descriptor digest. Their digest covers that complete value, including the
recipe and candidate receipt. Each logical kind must match its fixed recipe.
SQL additionally checks the committed descriptor, exact repository authority
and saved workspace receipt before dispatch. The issue-read and repository-fetch
recipes are exposed through the model's publication tool catalog.

Fixed recipes cover commit, bundle, fetch, ordinary push, draft creation,
conversation reply and bounded reads. A push requires its remote readback.
Read-only failures return an explicit error result; an unproven mutation leaves
no success receipt. Typed results bind the complete target and recipe digest.
The parent must prove whole-scope death before accepting the private output.

SSH loads the selected key into a fresh foreground agent over stdin. Only its
public identity and validated public known-hosts text become files. The worker
selects that agent explicitly and disables inherited SSH configuration,
forwarding and connection sharing. GitHub recipes require the qualified
`gh` version 2.106.0 with telemetry and update checks disabled. The Node worker
uses `--use-system-ca` to honor the host's protected system trust store. Its
launcher clears inherited environment variables; neither model input nor a
request can provide a CA path or disable TLS verification.

The current-host proof runs fourteen actual gated workers with SHA-1 and
SHA-256 repositories. It verifies binary bytes, executable and symlink modes,
raw commit bytes, corrupted-input refusal, bundle bytes, authenticated SSH
fetch/push/readback and stale-push refusal. SSH uses generated fixture keys and
an owned loopback receiver, with independent cgroup death after every worker.
The offline VM receives hash-recorded copies of the host's system tools and
their declared ELF dependencies; host instrumentation preloads are excluded.
Its development-image system tree is provisioned with Root ownership. These
tests use controlled candidate metadata and do not qualify SQL start-gate or
production GitHub-network integration.

## Result retirement and continuation sources

Version-2 retirement binds the complete journal target, result digest and
completion digest to a typed physical receipt. Runtime retirement preserves
its exact container exit. Broker retirement must match its saved handle,
committed start, death and complete physical-evidence digest. Allocator
retirement matches the captured candidate receipt and settled copy; it does
not assert that the allocator daemon died.

Migration 081 adds an immutable `effect_result_receipt` alongside the historical
`runtime_result_receipt`. Each operation retains one representation. Replaying
an acknowledgment through the other API verifies the same runtime receipt and
preserves the stored form. The journal validates the exact completion and result
hashes before recording retirement; SQL additionally binds its target and
backend-specific facts to the saved row. A complete broker plan can exceed the
old runtime receipt bound when JSON escapes its text, so new receipts have a
separate 1 MiB bound.

Readiness, model admission, queued controls and episode capture recognize both
receipt forms. New continuation sources use version 3 and record backend,
prepared digest, evidence version/digest and acknowledgment digest for each
completed operation. Existing version-2 sources retain their original fields,
bytes and hashes, and remain valid for summary and activation. These facts
remain reference data and cannot supply owner provenance or publication grants.

Actual PostgreSQL tests cover immutable retirement, incompatible evidence,
legacy/versioned retries, rollover admission and source capture. A retained
version-2 source is summarized and activated without rewriting it. The real
archive/restore proof preserves both legacy and new acknowledgment columns,
occupied slots, original first-start claims and exact Unicode/NUL results.
Broker and allocator receipt-binding contract tests use controlled values.
The separate physical reports identify which process, kernel and SQL paths
actually ran. Contract tests alone do not qualify a production deployment.


## Complete worker evidence and authorized read proof

The worker retains typed facts separately from its bounded display text. The
broker accepts those facts only after the exact process scope is dead, binds
their digest to the prepared recipe, and retains them across manager restart.
New broker completions and recovery readbacks commit the complete facts to the
sole SQL operation journal before acknowledgment. Older saved observations keep
their original missing fields. The broker reserves space for the full bounded
facts, encoded display and process evidence before starting another worker.

`npm run test:runtime:broker-dispatch` uses an owned PostgreSQL database and
pinned KVM guest. Its refused-start cases must leave the original runtime row
unchanged and never read the selected synthetic credential. Its authorized
read and fetch use separate jobs, an actual Root workspace receipt, and the production
journal's preparation and first dispatch. The Root service claims SQL authority
through a separate connection before running the unmodified GitHub CLI.

The fixed GitHub endpoint maps to an owned HTTPS receiver with a temporary CA
installed only inside that guest. The receiver accepts exactly the principal,
repository and issue GETs and rejects writes or other paths. The coordinator
commits the real worker's complete facts and Native result before the broker
retires its receipt. Repeated preparation, completion and acknowledgment must
preserve one SQL operation, one physical start and one Native result per job.
An owned SSH receiver supplies the fetch branch; its user is separate from the
private control-socket group. The Native
proposal in this broker-specific proof is controlled data; it does not qualify
an actual model request. The proof uses generated credentials and contacts no
live GitHub API. It does not qualify the combined systemd/Docker deployment.
