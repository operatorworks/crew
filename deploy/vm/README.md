# Reference VM runtime tools

This directory supplies the reference VM's versioned tool installer and persistent
Temporal configuration. Infrastructure is in `infra/digitalocean/`. Cloud apply,
account creation, filesystem provisioning, service activation and credentials are
separate operator deployment steps; downloading tools does not activate services.

Run `install-tools.py --prefix /opt/crew/tools --cache /var/cache/crew/tools` on the
VM as the installation owner. The committed `pins.json` records exact HTTPS
archives and SHA-256 checksums for Linux amd64 and ARM64. It prints command paths
for the service installation to copy into its versioned runtime directory. A repeat checks
the entire version directory, including file bytes, permissions and symlinks.
Changed installed content or a corrupt cached archive stops installation without
replacing the existing version. No credential files are read or rewritten.

The pins were obtained from the official [Node checksums](https://nodejs.org/dist/v24.22.3/SHASUMS256.txt)
and release asset digests for [Temporal 1.32.2](https://github.com/temporalio/temporal/releases/tag/v1.32.2),
[Caddy 2.11.9](https://github.com/caddyserver/caddy/releases/tag/v2.11.9) and
[age 1.4.0](https://github.com/FiloSottile/age/releases/tag/v1.4.0).
Docker Engine and its matching rootless extras are pinned to **29.10.1** from
the official [static binary archives](https://download.docker.com/linux/static/stable/).
The rootless archive supplies RootlessKit **3.3.0**. Installing these files does
not start a daemon, allocate subordinate IDs, enable a user service, or qualify
container isolation. Static binaries require explicit security updates: review
new releases, update both archive pins together, and rerun host qualification
before admitting jobs with the replacement runtime.

GitHub CLI **2.106.0** uses the same checksum-pinned release archives as the
broker proofs. The installer copies it into the versioned runtime and owns the
broker's fixed `/usr/bin/gh` path. Repeated installs verify its bytes; an unrelated
existing CLI or symlink at that path is refused without replacement. Install it
on the selected reference VM, not a shared workstation.

The reference Ubuntu 24.04 image and cloud-init use the exact Git and OpenSSH
client package versions in `pins.json` under `systemPackages`. These are separate
from the job tool image: the credential process needs Git/SSH for fixed broker
recipes, and the GitHub CLI for API recipes. The owned VM gate checks installed
package versions, executable behavior and the GitHub CLI's recorded hash before
qualifying services. Refresh these public package pins explicitly for security
updates, and rerun the broker and VM proofs.

## Persistent Temporal

The reference uses Temporal Server **1.32.2**, its matching official embedded
PostgreSQL schemas, one local PostgreSQL server, and distinct persistence and
visibility databases owned by a dedicated Temporal database role. It follows
Temporal's [small-deployment guidance](https://docs.temporal.io/self-hosted-guide/small-deployment):
one process runs all four services, **512 history shards** are fixed at first
boot, every listener binds to loopback, and namespace retention is seven days.
This setup pauses while the single server or database is unavailable.

The operator installs an owner-only `/etc/crew/temporal-postgres.json` separately:

```json
{
  "version": 1,
  "port": 5432,
  "user": "crew_temporal",
  "password": "<separately generated private password>",
  "persistenceDatabase": "crew_temporal",
  "visibilityDatabase": "crew_temporal_visibility"
}
```

Create the two databases and role before preparing schemas. With all Temporal
processes stopped, run `temporal.py schema --credentials PRIVATE_FILE --tools
VERIFIED_TEMPORAL_DIRECTORY`. It uses `setup-schema --version 0.0` and
`update-schema --schema-name postgresql/v12/{temporal,visibility}` from that exact
release. Repeating preparation preserves existing schema versions and data. It
never drops databases or uses `--overwrite`. A migration failure prevents startup.
Schema tools receive the password through their private environment; command
arguments and shared install output contain no password or raw database errors.

`crew-temporal.service` receives its private configuration through systemd
credentials and writes a mode-0600 runtime config. Only the dedicated Temporal
account receives those credentials. The explicit `--allow-no-auth` applies to the
loopback-only frontend; public access is through the authenticated Crew gateway.
The reader accepts ordinary owner-only input files and systemd's sealed
Root-owned credential copy. For that copy it verifies the read-only mount and
exact named-user ACL on both the credential directory and file. Writable copies,
extra ACL principals and ordinary group/world-readable files are refused.
Do not expose Temporal ports or add a public Temporal port proxy. Prepare the
`crew` namespace with seven-day retention before starting application workers.

Upgrade one minor release at a time, after reviewing Temporal release notes,
backing up the stopped databases and applying that release's schemas first.
Restart the matching server and verify it before the next upgrade. An older
binary is not a rollback strategy for a newer schema; restore a matched backup
into an isolated installation when compatibility has not been established.

## Local evidence

For reproducible image assembly and the current-host capture/restore journeys,
see the [owned Ubuntu drill guide](../../tests/proof/ubuntu-systemd/README.md).
Its rootless execution and account/service changes run inside disposable VMs.


`verify-tools.py --cache DIRECTORY` runs the actual Caddy binary, installs it
twice and rejects altered executable bytes and a corrupt archive. The persistent
proof uses fresh PostgreSQL databases and role, prepares both schemas twice,
starts the pinned server, schedules a real Temporal workflow timer, stops its
worker and server, and starts replacements. It requires the same execution ID
and a timer firing after the replacement server starts:

```sh
BIRBCREW_TEST_DATABASE_URL=PRIVATE_OWNED_POSTGRES_URL \
BIRBCREW_TEMPORAL_SERVER_TOOLS=VERIFIED_TEMPORAL_DIRECTORY \
node tests/proof/persistent-temporal.mts
```

It creates no model or GitHub requests. It drops its databases/role and stops
owned processes on completion; failed fixture diagnostics remain in a private
temporary directory. This restart proof does not establish a complete VM restore,
two-job capacity, public TLS, or signed Apple push delivery.

## Stage the application and service units

`bash deploy/vm/install.sh --root ROOT --source CHECKOUT --commit FULL_SHA
--tools VERIFIED_TOOL_PREFIX --installation-id UUID --hostname crew.example.com`
archives exactly the reviewed Git commit, installs locked dependencies with
package scripts disabled, builds the shared client and native launchers, and
runs the repository's build/type checks. It writes an immutable release at
`/opt/crew/releases/FULL_SHA`, separate regular runtime binaries under
`/opt/crew/runtime/FULL_SHA/bin`, and service units that name those real paths.
The Root launchers reject symlinked program paths. Existing version directories
must match their recorded bytes and modes before reuse.

The build uses a fresh home and a fixed environment without inherited provider
credentials. Its log is private at
`/var/lib/crew/install-logs/FULL_SHA-ATTEMPT.log`. The public deployment record binds the
commit, lockfile, runtime binaries and generated units. It records that services
have not been activated and the runtime has not been qualified. Changing the
installation UUID or hostname through an update is rejected. Installation never
runs account creation, formats disks, reloads systemd or starts services.

The sysusers and tmpfiles definitions reserve distinct accounts for execution,
the coding worker, gateway, Temporal, notification delivery, encrypted backup
upload, bounded Git commands, the GitHub credential source and Caddy. Check the
specified IDs for conflicts before applying those definitions on an authorized
VM. The broker and workspace allocator use the existing Root supervisors; their
credential-bearing command children use the separate Git command identity.

`accounts.py --root STAGING_ROOT` checks the declarations against existing
account/group records without changing them. It refuses occupied UID/GID values,
changed account homes/shells, unrelated supplementary privileges and unexpected
members of service groups. On the explicitly authorized Ubuntu 24.04 VM,
`accounts.py --root / --apply` runs the staged sysusers/tmpfiles definitions and
verifies the resulting account IDs and complete group memberships. It starts no
services and installs no credentials. Repeat application preserves existing
private files. The owned CI account fixture exercises actual account creation
twice and checks private bytes, permissions, owners and modification times.
The runtime, broker and workspace control groups are separate from each
account's primary group. The runtime and coding worker share the control
API groups required by the service contracts.
The installed `crew-broker-scopes.conf` tmpfiles policy recreates the private
`/sys/fs/cgroup/crew-broker` command root and its CPU, memory and process-limit
controllers at boot. Set the broker's `dispatch.cgroupRoot` to that path. After
installing on a running VM, apply this nonsecret kernel configuration before
initializing the broker:

```sh
systemd-tmpfiles --create /usr/lib/tmpfiles.d/crew-broker-scopes.conf
```

The broker unit grants write access to this command root; its command scopes
remain separate from the supervisor's own service cgroup.
The Root allocator journals live in `/var/lib/crew/workspace-state`; execution
runtime journals live in `/var/lib/crew/runtime-state`. The allocator's writable
service paths never grant it a shared journal directory owned by execution.
The reference daemon explicitly selects the classic image store with
`containerd-snapshotter: false`. The runtime pins the image configuration ID and
requires the same ID in container observations. The owned Docker 29 guest probe
confirmed that the default containerd store exposes manifest IDs instead.

The private servers additionally check the connecting UID with Linux
`SO_PEERCRED`. Set `clientUids: [2002]` in the runtime and broker configurations
for the installed coding-worker account. The broker also permits its configured
execution UID; the allocator permits its configured execution UID and Root.
Membership in the socket group alone grants no request authority. These checks
use the pinned Node version and the compiled `job-peer-credentials` helper.
The runtime's `checkout` contains only its broker identity; database connection
settings belong to the Root allocator and are rejected in runtime configuration.

Install private configuration separately. The gateway, coding worker and
notification units read their distinct root-only `.env` files for database and
Temporal settings. Systemd delivers their JSON configuration through credentials.
The coding config's Go credential path must name an owner-only file owned by
`crew-worker`, for example `/etc/crew/worker/go.json`; an absent Go key disables
model readiness without preventing controls or reconciliation. The APNs config
names `/run/credentials/crew-notifications.service/apns.p8`. Root broker and
allocator configs remain root-only; the runtime config must be root-owned,
group `crew-execution`, mode 0640, as required by its existing loader. Private
credentials are not packaged in the release or generated deployment record.

Caddy receives public hostname/proxy configuration. Its admin API is disabled;
configuration changes use a planned service restart. Certificate issuance and
renewal use its own data directory and normal public ACME. Only `/v1/*` routes
proxy to `127.0.0.1:8080`; all other paths return `404`. The proxy flushes
responses immediately (`flush_interval -1`) and has no short SSE response
deadline. Caddy listens publicly; the gateway listens on loopback port 8080.

## Host verification, rollback, and operator wrappers

- `deploy/vm/check-host.sh [--live|--staged]` performs non-destructive
  verification of `/var/lib/crew/deployment.json`, kernel Landlock/cgroup v2/AppArmor
  support, Caddy `/v1/*` allowlist and SSE flushing, pinned `/usr/bin/gh` hash,
  dedicated accounts (`accounts.py`), rootless Docker under UID 2001 with worker
  socket denial under UID 2002, loopback-only internal ports (`5432`, `7233`,
  `8080`), private `/etc/crew` file modes, and `user@2001.service` cgroup
  delegation.
- `deploy/vm/rollback.sh` (wrapper around `deploy/vm/rollback.py`) supports
  `check`, `attest-runtime` (verifying a pre-branch markerless runtime against
  its `.release.json`-verified helpers and `.pin.json`-verified tool trees before
  writing `.runtime.json`), offline `stage` (refuses `--root /` and active
  rollback markers), and live `execute` (requires
  `--root /` and queries live applied schemas directly through `--operator-module`;
  refuses `--applied-schemas`) for rolling back to an existing immutable release
  under `/opt/crew/releases/<commit>`. It verifies `.release.json` and the full
  pinned runtime + native helper binary inventory, checks live applied
  `birbcrew_ts.schema_versions` against the target release's
  `src/service/sql/*.sql` migrations and Temporal pin compatibility, and refuses
  rollback with exit code `2` (`incompatible_schema_versions`, directing an
  isolated matched backup restore instead) whenever a newer irreversible schema
  migration has been applied. Run `execute` with an explicit pre-recorded
  `--rollback-id <uuid>` (for example,
  `deploy/vm/rollback.sh execute --root / --target-commit <sha> --rollback-id <uuid> --operator-module /etc/crew/restore-operator.mjs`).
  Live `execute` requires a trusted host-side cluster binding: when protected
  `/etc/crew/backup-capture.json` is absent or omits `postgres.systemIdentifier`,
  pass `--expected-system-identifier <id>` or `--expected-instance-id <uuid>`
  explicitly. If `/etc/crew/backup-capture.json` is present with a stale
  `postgres.systemIdentifier`, fix that configuration or override it with
  `--expected-system-identifier <id>` (`--expected-instance-id` alone does not
  override a configured `systemIdentifier`).
  `execute` records active non-maintenance services and timers in
  `/var/lib/crew/rollback/<rollback-id>/manifest.json`, renders managed units to
  memory and preflights managed paths before stopping any writer, then acquires
  a `rollback` maintenance hold, stops the authoritative writer set from
  `service-inventory.json` (including `user@2001.service`, `crew-caddy.service`,
  and timers), and re-verifies live schemas on the same operator database
  (exiting `2` with `held_refused_after_stop`, `rollbackId`, and
  `maintenanceHoldId` if a late migration landed — recover a `prepared` record
  from that refusal by running
  `deploy/vm/rollback.sh abort --root / --rollback-id <uuid> --operator-module /etc/crew/restore-operator.mjs`
  to clear the inhibit, restart the source units, and release the hold). It then
  writes the staged units and removes verified orphans, reloads AppArmor,
  restarts previously active non-maintenance target services and timers — plus
  any restartable target-only service absent from the source release when source
  services were active, and any previously active explicit `--units` extra units
  not retired during cutover — and waits for active readiness, then releases the
  hold. If `execute` is interrupted mid-cutover
  or during post-cutover activation, inspect `rollbackId` from the failure JSON
  stderr or `/var/lib/crew/rollback/<id>/manifest.json` and re-run `execute` with
  that exact `--rollback-id` to resume safely and release the original hold.
  `check`, `stage`, `execute`, and `abort` are covered by
  `tests/service/vm-rollback.test.ts`.
- `deploy/vm/backup.sh` and `deploy/vm/restore.sh` provide operator wrappers
  around `reference-capture-cli.ts`, `restore-target.py`, and `recovery-cli.ts`.

`tests/proof/vm-install.py --tools VERIFIED_TOOL_PREFIX` builds and stages the
actual committed application in an owned temporary root, runs installation
twice, and checks eight synthetic credential files retain their bytes, modes
and modification times. It executes the copied Node and Caddy binaries, checks
rendered immutable program paths and the actual adapted SSE proxy settings,
and checks generated public files contain none of the synthetic credentials.
It does not create accounts or start these service units. Actual VM service
activation, disk layout, rootless daemon setup, host qualification and recovery
remain deployment gates.

## Prepare the execution daemon

The installer stages `crew-docker.service` as a **user** service. It names the
immutable rootless scripts, disables host-loopback access through RootlessKit,
binds Docker only to `/run/user/2001/docker.sock`, and keeps Docker data under the
execution account's private home. Only that account's user manager receives
CPU, memory, PID, cpuset and I/O delegation. The AppArmor exception names the
exact Root-owned RootlessKit executable. No global user-namespace or AppArmor
setting is disabled. This follows Docker's
[rootless service and cgroup guidance](https://docs.docker.com/engine/security/rootless/tips/).

On the explicitly selected Ubuntu 24.04 VM, install `uidmap`,
`dbus-user-session`, `iptables`, `slirp4netns` and `apparmor` through the reviewed
OS package procedure. Apply the declared accounts first. Reserve one unused
interval of 65,536 UIDs and one of 65,536 GIDs, then run:

```sh
python3 deploy/vm/rootless.py --subuid-start UNUSED_UID_START --subgid-start UNUSED_GID_START
python3 deploy/vm/rootless.py --subuid-start UNUSED_UID_START --subgid-start UNUSED_GID_START --apply
```

The first command checks without changing files or starting services. The apply
command requires stopped coding/runtime services. It preserves unrelated
subordinate-ID records, refuses overlaps or changed existing Crew mappings,
checks the installed public configuration and runtime hashes, loads the scoped
AppArmor profile, enables the dedicated account's user manager at boot, and
starts only its Docker service. Repeating it preserves the same mapping and
daemon. It checks the actual rootless/cgroup driver, socket owner and service
process owner. It refuses execution-account access to a rootful Docker socket.
A setup failure does not enable jobs; these commands never enable job admission.

`tests/proof/vm-rootless-host.sh` exercises this procedure twice on an owned
ephemeral CI VM. A real container reads back configured memory/PID/CPU limits,
and the worker is denied access to the daemon socket. This check does not replace
the adversarial memory, process, network and termination qualification or the
combined two-job capacity gate.

The runtime and allocator handle service-stop signals by closing admission and
joining asynchronous requests, including work whose caller disconnected. Runtime
shutdown then uses the existing per-scope termination and quiescence protocol;
it does not infer container death from its own process exiting. Unknown or
changed container identities, leftover networks, unproved copies or failed
resource closure produce a failed stop. Their journals remain for reconciliation.
Stopping these processes does not establish a coordinated database/filesystem
capture; backup maintenance must also drain application writers and Temporal.

## Hold new work before draining writers

The private recovery operator supports `maintenance-begin OPERATOR_MODULE UUID
backup` (or `rollback`), `maintenance-status OPERATOR_MODULE`, and
`maintenance-release OPERATOR_MODULE UUID`. A hold has a fresh durable identity.
Repeating the same active hold is idempotent. Another hold, a release naming a
different identity, or reuse of any previously released identity is refused.

Maintenance blocks new jobs, execution claims, model reservation/first start,
physical first-start nonces and watch reservation/first start. SQL enforces the
admission boundary even if a caller races the hold. New native lifetime leases
are refused; existing leases can drain. Watch polling workflows wait, and job/watch
wake outboxes preserve their rows. Existing model results, stream prefixes and
cleanup can still commit. Owner Pause/Stop intent is not changed by beginning or
releasing the hold; explicit owner controls remain available.

This hold is separate from the recovery write freeze and external deployment
fence. It proves neither process death nor backup consistency. The capture
procedure must still drain active work, reconcile interrupted commands, stop all
writers and Temporal, and then establish the existing recovery freeze before
capturing matching databases/files. Releasing maintenance is an explicit operator
decision for this admission primitive. The [reference Source operator](reference-capture.md)
constructs the coordinated capture and resume workflow around it.
While held, the watch controller uses only the status endpoint for an existing
reserved read, commits a completed observation, and retries its physical
retirement. It creates no additional read or repair cycle. A reservation with
no Root attempt stays pending for explicit maintenance interruption; the status
check does not turn it into a launch.

The coding controller parks between inference requests during maintenance.
An existing Native response and already dispatched tools can finish; remaining
unstarted Native proposals receive an explicit maintenance cancellation and an
honest tool result. The owner desired state is preserved. Each cancellation is
bound to the active hold in immutable SQL history; deferred constraints prevent
committing either half without the matching record. Releasing the hold permits
a model to reconcile those results before proposing more work. Existing uncertain
effects still require their normal recovery decision. This behavior does not
by itself provide a complete capture. The reference operator adds the private
drainer and physical capture lifecycle.

The private `drainMaintenanceWatches` step handles reservations with no spent
claim. It binds the exact saved target to the current hold, discards that read,
cancels any unclaimed preparation, and retains the Root cleanup acknowledgment.
The watch remains open and owner desired state is preserved. Claimed readers
continue through their existing deadline and observation/retirement path.
The drain API has no dispatch capability. If the hold is released during cleanup,
it can finish only its saved targets and refuses to report a completed held
drain; it never reserves another read. The hold attribution is immutable, and a
released identity cannot cancel a later reservation. The reference operator
combines this step with SQL drain and live all-writer closure checks.

## Prepare the workspace filesystem

The reference storage helper uses an **already mounted, writable ext4 data
volume**, separate from the root filesystem. Mount the selected protected volume
at `/srv/crew-data` by its verified filesystem UUID through an operator-managed
mount unit or fstab entry. The helper never formats an attached block volume.
An absent mount, different UUID, writable parent, or substituted helper stops it.
Mounting a volume over existing service files is not an installation step.

Install a Root-owned public `/etc/crew/public/workspace-filesystem.json` with:

```json
{
  "version": 1,
  "installationId": "<staged installation UUID>",
  "volume": {"path": "/srv/crew-data", "uuid": "<verified ext4 volume UUID>"},
  "backing": {
    "path": "/srv/crew-data/crew-workspaces.img",
    "uuid": "<new workspace filesystem UUID>",
    "bytes": 17179869184,
    "loopDevice": "/dev/loop16"
  },
  "poolPath": "/var/lib/crew/workspaces",
  "helper": {"path": "<versioned runtime>/job-workspace", "sha256": "<deployment tools.job-workspace digest>"},
  "reserveBytes": 8589934592
}
```

The 16 GiB image and 8 GiB remaining-volume reserve are example sizing inputs,
not measured capacity. Select the image size and allocator limits together;
two-job resource qualification and worst-case backup overlap require separate
checks. This reserve only checks currently available space on the data volume.

Select an existing free loop device after loading the loop module; the helper
never substitutes another minor number when the selected device is occupied.
With every Crew writer and the execution user manager stopped, run the
versioned `workspace-filesystem.py prepare --plan PUBLIC_PLAN --apply` as Root
on the selected VM. It creates only a new, private, fully reserved regular file,
formats it with project quotas and discard disabled, attaches the explicitly
selected loop device, and mounts `/var/lib/crew/workspaces` with `nodev,nosuid`
and project quotas. The deployment record binds the installation and native
helper bytes. A private preparation record prevents adopting an unrecorded
image or silently changing storage identity. A release may move the helper to a
new immutable path after its bytes match the current deployment record, without
invalidating the retained filesystem. Interrupted preparation retains its image;
an ambiguous orphan requires operator inspection rather than deletion.

Repeat preparation and `mount --plan PUBLIC_PLAN --apply` preserve existing
filesystem UUIDs and file bytes. They reject a used loop device, another image
attachment, an occupied mount directory, insufficient reserve, or sparse backing
instead of reallocating or reformatting existing work. `inspect --plan
PUBLIC_PLAN` performs read-only native quota and backing-allocation checks and
may run while services are active. These commands never enable job admission.

For a replacement data volume, the recovery operator can explicitly adopt the
raw workspace image from an authenticated, decrypted generation. Copy it as a
private, fully reserved file to the planned backing path. Use the new outer
volume UUID in the public plan, while preserving the captured inner filesystem
UUID and loop minor. Run `workspace-filesystem.py restore --plan PUBLIC_PLAN
--restore-receipt PRIVATE_RECEIPT --apply` with all writers and the execution
user manager stopped. The Root-owned receipt has these exact fields:

```json
{
  "version": 1,
  "installationId": "<captured installation UUID>",
  "generation": "<authenticated backup generation UUID>",
  "imageSha256": "<SHA-256 of the closed raw image before restoring it>",
  "bytes": 17179869184,
  "filesystemUuid": "<captured inner filesystem UUID>"
}
```

Restore verifies the selected bytes and filesystem before recording its intent;
it never formats or fills holes in that image. Native backing checks still
require fully reserved storage. An interrupted restore retains its original
receipt and image identity; ordinary preparation and another generation cannot
take it over. Repeating the same receipt finishes or verifies that restoration.
Normal mounting can then reopen it. The receipt is an operator-selected binding,
not backup authentication or source-fencing evidence; the recovery operator
must establish those separately before enabling the restored installation.

The installed `crew-workspace-filesystem.service` reopens the prepared image
before the execution account and Crew writers. Reference installation drop-ins
make allocator, runtime, broker and coding startup require that service. Failure
leaves those services stopped; the gateway can still expose health and controls.
Copy its reported pool device/UUID and backing fields into the separately
installed allocator configuration. Do not reconstruct retained authority by
editing a workspace registry or its pool identity.

The owned hosted fixture actually prepares twice, unmounts/detaches and reopens,
reads retained private bytes with unchanged filesystem identity, and rejects
capacity, active-writer, occupied-device, changed-helper and sparse-image cases.
It removes only its own mounts and loop attachments. The current-host cold proof
below additionally tests a new kernel boot; neither is a coordinated VM restore.

## Verify retained workspace identity after a cold boot

`npm run test:runtime:workspace-cold` uses the pinned Gondolin image and KVM on
the current Linux host. It runs the real allocator/quota checks, stops the
allocator, unmounts its workspace pool, and reaps the source VM before booting a
new VM. It copies the Root journal directory and raw workspace backing file to
new inodes, reserves the copied file's blocks, and attaches that image to the
same loop-device number. The actual allocator must reopen the exact workspace
and broker leases and read the original uncommitted bytes. Attaching the image
under a different device identity must be refused. Both VMs and their mounts are
reaped; the proof records its executed input hashes.

This qualifies the filesystem/lease primitive. It does not restore PostgreSQL or
Temporal, import a new broker/runtime generation, validate historical broker
receipts, or establish independent source fencing. Those checks belong to the
coordinated restore drill. A raw workspace image is not a complete VM backup.

The owned VM payload builder follows relative runtime imports in service and
test modules and includes their runtime packages and declared dependencies.
Allocator-only and dispatch modes use the same dependency discovery. The local
client package contributes only its manifest and built distribution; operator
configuration and credentials are not payload dependencies.

## Encrypt and authenticate a captured generation

`backup-crypto.py` packages an already captured, quiesced generation from
`InstallationRecovery`. It checks the manifest checksum, every declared artifact
size/hash, the four required artifact kinds and the private source directory.
It includes the manifest and declared artifacts; it does not recursively copy
credentials or unrelated files from the capture directory.

```sh
python3 deploy/vm/backup-crypto.py pack \
  --generation PRIVATE_CAPTURE_DIRECTORY --outbox PRIVATE_OUTBOX \
  --recipient PUBLIC_AGE_RECIPIENT_FILE --signing-key PRIVATE_ED25519_PEM \
  --age VERIFIED_AGE_BINARY
```

Each successful capture produces a fresh UUID directory containing
`archive.age` and `envelope.json`. The encrypted archive contains the recovery
manifest, PostgreSQL/Temporal artifacts, native/workspace archives and public
configuration. The envelope contains the backup UUID, original snapshot time,
ciphertext length/hash and signing-key fingerprint, authenticated by Ed25519.
Later encryption or upload cannot make an old snapshot appear fresh. Unpack
also requires the signed time to match the inner manifest. The envelope exposes
no source filenames or credential values. Both final files and the
outbox directory are synchronized before success. Interrupted encryption leaves
no published backup directory.

Keep the age decryption identity with the operator, outside the VM. The VM needs
only the public recipient and its private backup signing key. Provision the
trusted Ed25519 verification public key separately on a restore host; a key
found inside a downloaded bundle cannot establish its provenance. Public age
recipients let anyone encrypt, which is why age encryption alone does not
authenticate the producing installation.

```sh
python3 deploy/vm/backup-crypto.py authenticate \
  --bundle DOWNLOADED_BUNDLE --verification-key TRUSTED_PUBLIC_ED25519_PEM
python3 deploy/vm/backup-crypto.py unpack \
  --bundle DOWNLOADED_BUNDLE --verification-key TRUSTED_PUBLIC_ED25519_PEM \
  --identity PRIVATE_OPERATOR_AGE_IDENTITY --destination NEW_PRIVATE_STAGING \
  --age VERIFIED_AGE_BINARY
```

Unpack authenticates the envelope and ciphertext before invoking decryption.
It stages only a bounded set of ordinary, flat artifact files, rejects links,
duplicate members and path traversal, and verifies the inner manifest and
artifact hashes before publishing the new private staging directory. It never
overwrites an existing destination or applies databases, files, credentials or
recovery authority. The recovery core must still validate the full manifest and
compatibility pins before an operator accepts a restore.

`tests/proof/backup-crypto.py --age-directory VERIFIED_AGE_DIRECTORY` exercises
the actual age and OpenSSL tools with generated keys. It verifies round-trip
artifact bytes and private modes, ciphertext and metadata tampering, a wrong
decryption identity, destination preservation, unsafe signing-key permissions,
and authenticated malicious archives containing traversal or a symlink. This
checks the encryption/staging boundary; it is not a complete installation
backup/restore or off-host upload drill.

## Upload the encrypted outbox

`npm run backup:upload -- PRIVATE_CONFIGURATION` uses the pinned AWS S3 SDK and
DigitalOcean's [documented Spaces endpoint and credentials](https://docs.digitalocean.com/products/spaces/reference/aws-sdks/).
It accepts a region and bucket, constructs the HTTPS regional endpoint itself,
and reads an explicit private Spaces credential file. It does not use ambient
AWS credentials, custom endpoints, public URLs or a storage CDN. Give this
account object read/write/delete permission for the private versioned backup
bucket; it needs no DigitalOcean provisioning token or bucket administration.

The separately installed root-only `/etc/crew/backup-upload.json` has this shape:

```json
{
  "version": 1,
  "installationId": "<installation UUID>",
  "region": "nyc3",
  "bucket": "<private versioned backup bucket>",
  "credentialsFile": "/run/credentials/crew-backup-upload.service/spaces.json",
  "verificationKeyFile": "/etc/crew/public/backup-signing.pem",
  "cryptoHelper": "/opt/crew/releases/FULL_SHA/deploy/vm/backup-crypto.py",
  "lockHelper": "/opt/crew/runtime/FULL_SHA/bin/job-worker-lock",
  "outbox": "/var/lib/crew/backup-outbox",
  "receipts": "/var/lib/crew/backup/receipts"
}
```

`/etc/crew/spaces.json` contains only `accessKeyId` and `secretAccessKey`, installed
privately outside Terraform and the application release. Systemd delivers it
only to `crew-backup`. The capture process must publish encrypted directories as
root:crew-backup mode 0750 and the two encrypted/signed files as mode 0640;
plaintext capture directories and the signing key remain root-only. The upload
account receives neither plaintext captures nor the decryption identity.

Before any upload, the worker runs the actual envelope authenticator with the
separately provisioned verification key. Objects use the installation UUID and
backup UUID, with fixed `archive.age` and `envelope.json` names. Upload uses
8 MiB multipart parts and at most two concurrent parts. After each write, the
worker reads the exact object version back and checks its full length and SHA-256.
This downloads each uploaded ciphertext once; account for that bandwidth and
duration when qualifying backup size. A multipart ETag or object metadata is
not accepted as proof of stored bytes.

A repeat verifies existing remote versions before recording success. A changed
remote object, missing version ID, failed upload or failed read-back leaves the
local capture available and prevents retention from running. Verification
receipts are synchronized in the private upload-account directory. The existing
kernel worker-lock helper serializes uploaders and releases ownership when the
process dies; there is no stale lock file to delete by age.

After every pending upload verifies, retention keeps the newest verified
generation from each of seven UTC days and four Monday-based UTC weeks.
Overlapping daily/weekly generations share one stored bundle. Retiring a bundle
inventories and deletes all of its object versions and delete markers, including
versions left by ambiguous write replies. It never deletes keys outside those
two fixed names under that backup UUID. A retirement intent is synchronized
before deletion starts. Interrupted deletion resumes from that intent, and a
later retry cannot upload the old local generation again. Local encrypted
captures remain available; coordinated capture/local cleanup is a separate
operator procedure. Failed or interrupted multipart requests are aborted by
the SDK while the process remains alive; cleanup of multipart uploads left by a
host crash must also be qualified before release.

The `crew-backup-upload` service and hourly retry timer are staged without being
enabled. This timer uploads captured generations; it does not create a nightly
capture or establish the reference recovery-point objective. Upload has a
30-minute deadline. Failures produce a bounded message without provider errors
or credential values; the operator must connect service failures to alerting.

`tests/service/backup-upload.test.ts` uses an owned HTTPS S3 fixture that verifies
the SDK's real SigV4 signatures. It exercises multipart success and abort,
remote-byte corruption, idempotent retries, concurrent uploader exclusion,
versioned/paginated retention and interrupted retirement, using actual age/Ed25519
envelopes for twelve captured generations. It makes no cloud requests. Run with
`BIRBCREW_TEST_AGE` set to the verified age executable.

### Rotate the provider wrapping key

Use the migration owner's private database connection for rotation. Keep the
versioned key files in the installation credential directory. Provision the
new version under a fresh filename with 32 random bytes, owned by root and
mode 0600. Preserve previous files until all current envelopes verify.

With provider writers stopped, run the following from the installed release,
using its Node runtime. Supply BIRBCREW_DATABASE_URL through the operator's
protected service configuration. The only argument is the new version number.

```sh
CREDENTIALS_DIRECTORY=/etc/crew-provider-credentials node src/service/provider-rotation.ts 2
```

The transaction locks the secret table, authenticates each old envelope,
rewrites it, reads it back, and verifies the plaintext before commit. Repeating
the same version verifies the stored envelopes. Failure rolls back the entire
rotation. The database rejects a subsequent write under a retired version.

Configure the gateway and controller systemd drop-ins to reset LoadCredential, repeat the
gateway.json mapping, and load crew-provider-key-v2 from its protected path.
Set CREW_PROVIDER_KEY_VERSION=2 in gateway.env and provider-controller.env, reload systemd, and restart the
gateway. Verify a disposable slot save with the new version before retiring the
old file. Use the corresponding version number for later rotations.

### Prepare the paired gateway database

Before starting or upgrading the paired gateway, run
`node src/service/migrate.ts` from the release with BIRBCREW_DATABASE_URL
supplied by the migration-owner credential. The paired gateway checks the
installed schema at startup. Use separate unprivileged login roles for the
gateway writer and controller resolver. Neither runtime login should own the
database, schema or provider tables, or inherit the migration-owner role.

Apply `deploy/vm/provider-roles.sql` with psql connected as the migration
owner, passing the existing login names with `-v writer=...`,
`-v resolver=...` and `-v supervisor=...`. The gateway and worker receive
application DML grants. The controller receives the provider resolver grants. The writer can insert and discard
encrypted slots. The resolver can read their envelopes and consume validation
launches. Keep the migration-owner connection out of both services.
