# Owned Ubuntu installation and recovery drill

Run these proofs from a clean, committed Linux checkout with Node 24.22.3,
Docker for image assembly, QEMU with KVM access, and enough storage for retained
images. The driver boots separate kernels; account creation, service changes,
loop devices and rootless job Docker are confined to those guests. It never
requires installing a rootless daemon on the host.

## Foundation coverage

This harness builds and runs two owned Ubuntu 24.04 systemd guests on the current
Linux/KVM host. Each guest uses its own writable disk and kernel. It exercises
the committed account, rootless Docker and workspace-filesystem preparers twice,
checks an actual container's process group, seccomp and resource limits, denies
the worker access to the Docker socket, and preserves private workspace bytes
through an unmount/reopen. Both quota pools must remain mounted concurrently on
the same loop minor in the two independent kernels. Every guest is reaped.
The storage journey also copies the closed raw pool onto a new outer filesystem
UUID and backing inode. It verifies explicit restore adoption, retained private
bytes/inodes, rejected mismatched receipts and sparse copies, and resumption of a
durable restoration intent without allowing ordinary preparation to format it.
The authority journey invokes the production import entrypoint through both
native launchers, under Root and UID 2001. It seeds a closed generation, repeats
the same task without a write, adopts its successor and refuses a stale task
without changing the newer bytes. These inputs are synthetic metadata; no SQL
authority or original execution result is inferred from this journey.

For a smaller foundation-only image, omit `--full-release` from the build and
run the driver without fixture images or restore flags. That two-VM mode keeps
job admission disabled; it does not qualify application restoration, reference
workload capacity or DigitalOcean volume behavior.

## Prepare inputs

Select a new private working directory. Download the checksum-pinned tools with
`deploy/vm/install-tools.py`, or use a previously verified tool prefix as described
in the [installer guide](../../../deploy/vm/README.md). Set `CREW_VM_TOOLS` to its
absolute path, `CREW_QEMU` to the absolute QEMU binary, and `CREW_GONDOLIN_ASSETS`
to the pinned Gondolin asset directory. The supported stock build IDs are
`54dcf475-f250-58af-9aec-79b62dab0ad1` for ARM64 and
`4f070f59-d228-53fd-bdcc-0ad0c8c9e7f9` for amd64. The builder verifies all three
asset checksums and their build ID.

```sh
crew_proof_root=$(mktemp -d /tmp/crew-ubuntu-proof-XXXXXXXX)
python3 tests/proof/vm-install.py \
  --tools "$CREW_VM_TOOLS" --keep "$crew_proof_root/installation"
python3 tests/proof/ubuntu-systemd/build.py --full-release \
  --installation "$crew_proof_root/installation" \
  --pinned-assets "$CREW_GONDOLIN_ASSETS" \
  --node "$PWD/.proof/bin/node" --output "$crew_proof_root/ubuntu"
```

The installation fixture archives HEAD and installs it twice. Its synthetic
credential sentinels must retain their bytes, mode and modification time. The
image includes that immutable release, not arbitrary uncommitted service files.
Do not rebuild generated clients while staging/running a proof; the driver also
checks its input hashes after execution.

## Run a closed metadata target

```sh
.proof/bin/node tests/proof/ubuntu-systemd/host.mts \
  "$crew_proof_root/ubuntu" "$CREW_QEMU" --restore-target
```

Two independent Source guests exercise private capture, raw workspace identity,
SQL import, filesystem state and lease ownership. A fresh third guest restores
an authenticated synthetic generation and binds imported authority history.
This mode uses a controlled local fence. It does not qualify physical Source
closure, external ownership transfer or activation.

## Run the live Source and restored-credential drill

Build the fixture tools and egress images from the current checkout:

```sh
python3 tests/proof/ubuntu-systemd/prepare-live-images.py \
  --node "$PWD/.proof/bin/node" --output "$crew_proof_root/live-images"
.proof/bin/node tests/proof/ubuntu-systemd/host.mts \
  "$crew_proof_root/ubuntu" "$CREW_QEMU" "$crew_proof_root/live-images" \
  --active --external-fence --restore-target
```

Image preparation creates only uniquely tagged images and archives in its new
output directory. It retains contexts, build logs, archive digests and source
input records, and verifies the proxy's schema package against the lockfile's
integrity. It does not load production credentials or execute jobs on the host.
The driver verifies those archives and their source hashes before using them.

The Source guests run actual installed allocator, broker, runtime and persistent
Temporal services. An offline Pi provider exercises Native inference, Pause,
Stop, maintenance capture/resume and interrupted-capture recovery. The driver
selects the original sealed live generation; it does not repack later state.
A fresh target restores the captured databases, workspace, Native journals and
owner intent. A later third Source job must be absent from the restored copy.
Before capture, each retained job executes a real rootless command and receives
its physical result acknowledgment. The command appends one marker to its own
workspace. The owned worker runs each job independently, so one deliberately
held model response cannot prevent another job from advancing.

The target must refuse authority transfer while Source is active. The host then
persistently disables Source service/account execution, checks both previously
responsive APIs are unavailable and dedicated-account processes are gone, and
keeps the Source kernel reachable with its old SQL active. Only afterward does
it select the captured generation in the shared external fence and transfer
ownership. Target Root and execution-account journals import the exact captured
floors and bind to the retained authenticated history.

The credential extension exercises SQL activation with consumers still
inhibited: reject captured authentication while held, retain the hold after an
interrupted reconciliation callback, invalidate captured devices/invitations and
push registrations, cancel pending/in-flight notification delivery, then re-pair
through a real owned loopback gateway. Unread in-app history remains available.
It also checks access under the restored application database role and verifies
that all target consumers remain closed at that boundary.

The next stage installs fresh database credentials and real job images, using
the preserved allocator policy and registry. After credential invalidation and
history binding, it retains the original inhibit as a private receipt and starts
the actual allocator, broker, runtime, persistent Temporal, gateway and owned
worker with global maintenance still held. Held admission must start no model
requests. Releasing maintenance resumes only the reconciled running job; owner
Pause remains in effect, and its unstarted proposed command is never replayed. A private
unpublished workspace edit must retain both its bytes and inode. The actual
gateway rejects the old bearer and accepts the newly paired owner.
Before and after resume, the target reads both acknowledged command results
through SQL and the selected Source-history API. Repeated reads must return the
same original receipts. Their workspace markers retain one append and their
original inodes, and the fresh current runtime contains no replayed attempts.
This covers completed, acknowledged commands. Lost acknowledgments and semantic
or watch-reader retirement require separate qualification.

Without `--remote-quarantine`, this fixture has no GitHub destination. The public edge and push delivery remain
closed. It does not qualify remote inventory/quarantine, complete application
recovery, cloud deployment or live APNs.

Omit `--restore-target` for the live Source-only drill. `--reboot` is a separate
Source proof and cannot be combined with `--external-fence`.

## Evidence and cleanup

Each driver invocation creates a new `qualification-*` directory under the
selected Ubuntu output. Read its `qualification.json`, per-stage logs and
`resources.json`; the final result records executed source hashes, installation
commit, scope and reaped QEMU identities. Retained private diagnostics must not
be published without inspection. A failed invocation has no passing final
qualification record; preserve its logs and diagnose the failed stage.

The driver closes and checks every owned guest on success and failure. Image
archives, filesystem images, build directories and uniquely tagged Docker images
remain for inspection. Remove only artifacts belonging to the selected run when
finished. Complete application restoration and production operator procedures
are described in the [restore guide](../../../deploy/vm/reference-restore.md).

## Post-backup remote quarantine variant

Add `--remote-quarantine` to the live three-VM command:

```sh
.proof/bin/node tests/proof/ubuntu-systemd/host.mts \
  "$crew_proof_root/ubuntu" "$CREW_QEMU" "$crew_proof_root/live-images" \
  --active --external-fence --restore-target --remote-quarantine
```

After the sealed recovery point, the original Source creates real local Git
commits and pushes deterministic Crew branches into an owned bare receiver.
Its non-root credential process uses the packaged GitHub CLI and production
transport to create two draft PRs against an owned loopback HTTPS receiver.
One belongs to a captured job; the other belongs to the later third job.
The remote producer is controlled fixture code, with a synthetic credential.
It does not establish broker SQL admission or a live GitHub publication.

The host retains the Source-produced refs and PR records outside the encrypted
backup and transfers those records separately to the fresh target's owned
read-only HTTPS fixture. Restored SQL has neither publication operation ID and
has no third job. The target inventories this approved repository through the
actual non-root CLI transport, persists four quarantine findings, and must refuse
Core and external-fence activation. Target publication attempts are forbidden.
The host verifies that Source's actual Git refs and original PR record remain
unchanged after target inspection.

This variant deliberately ends with the target held and its restore inhibit
installed. It covers unknown post-backup remote observations with a controlled
API; the positive credential-invalidation and Native-resumption path is covered
by the separate no-remote command. These commands do not exercise operator resolution, rollback, public TLS or a
release restore against an actual GitHub account. Use each run's exact source hashes, scope and
passing final record when reporting qualification.

### Explicit remote retention and resumption

Add `--remote-resolution` to the command with `--remote-quarantine` to continue
beyond the required activation refusal. The target records the explicit
`retain_remote_stop_jobs` decision against the reviewed inventory and repeats
fresh remote reads before activation. It stops the affected captured job and
reserves the missing third job's ID in the activation transaction. The original
remote refs and PR records must remain unchanged, with no target remote writes.

The affected captured job was owner-paused; this explicit operator decision
changes it to stopped. The unrelated running job must resume once after the
maintenance release. The real gateway must reject reuse of the lost job ID.
The drill also requires the ordinary credential invalidation, owner re-pairing,
original acknowledged-result/history reads and one-time workspace-write checks.
Evidence distinguishes the owner Pause preserved by capture from the later
explicit operator Stop. Public ingress and notification delivery stay closed.
This controlled fixture does not qualify compatible rollback or live GitHub,
public TLS or signed-device behavior.

## Image details

The guest explicitly mounts securityfs because the pinned Gondolin initramfs
does not provide Ubuntu’s normal boot setup.

Ubuntu's module loader needs decompressed copies of the pinned Alpine kernel's
gzip modules. The builder checks their ELF headers and indexes them inside the
image. Package ownership and modes, including user-mapping helper permissions,
are restored in the owned disk image. Host files receive no setuid permissions.
The resulting assets have a new content-derived build ID, an OCI image identity,
an installed-package inventory and source hashes. Keep the output directory and
its private logs for qualification evidence. The builder records its owned Docker
tag in `provenance.json`; it can be removed after the assets are no longer needed.
