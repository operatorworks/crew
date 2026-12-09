# Reference Source capture

`openReferenceCapture` supplies the Source operator for the installed reference
services. It owns the maintenance hold, writer drain, physical closure checks,
matching capture, Source resume, encryption and local publication. Its recovery
instance refuses direct capture, freeze, resume and target-restore calls outside
the prepared Source operation.

Install private configuration and `/etc/crew/backup-operator.mjs` separately from
the release. The installer stages the units and timers without activating them.
The private module must export `operator`, `run` and `status` from one factory
instance. Use absolute imports from the installed immutable release because
systemd loads the module through its credential directory:

```js
import pg from "/opt/crew/releases/FULL_SHA/node_modules/pg/lib/index.js";
import { openReferenceCapture } from "/opt/crew/releases/FULL_SHA/src/service/reference-capture.ts";
import { FileRecoveryFence } from "/opt/crew/releases/FULL_SHA/src/service/recovery-fence.ts";

const pool = new pg.Pool({
  host: "/run/postgresql", port: 5432, user: "root", database: "crew",
  application_name: `crew-reference-capture:${process.pid}`,
  max: 12, connectionTimeoutMillis: 5000, statement_timeout: 15000,
});
export const { operator, run, status } = await openReferenceCapture({
  pool,
  fence: new FileRecoveryFence("/var/lib/crew/source-recovery-fence"),
  configurationFile: "/etc/crew/backup-capture.json",
  pins: {
    applicationCommit: "FULL_SHA", lockfileSha256: "LOCKFILE_SHA256",
    temporal: { mode: "persistent", serverVersion: "1.32.2", persistenceFormat: "postgresql/v12" },
    logicalNativeRoot: "/var/lib/crew/worker/jobs",
  },
});
```

Replace the release and lockfile pins with the actual deployment record. The
Root database role must authenticate over the local PostgreSQL socket and have
the permissions needed by recovery and server-identity inspection. The unique
application name identifies this process's pool during the live client check.
Core's separate controller connection is admitted only while it actually holds
the recovery controller advisory lock inside a prepared operation.

Use the existing installation's Source recovery authority. Provision a new
authority once through `recovery initialize-fence`, before scheduled operations.
A local file authority supports this Source workflow; independent physical
Source fencing and target activation require their separately qualified restore
operator. The Source operator cannot accept a restored installation.

`/etc/crew/backup-capture.json` is a Root-owned mode-0600 regular file. Its schema
is `referenceCaptureConfiguration` in `src/service/reference-capture-host.ts`.
It contains these nonsecret settings:

| Field | Required value |
| --- | --- |
| `version`, `installationId` | `1` and the deployed installation UUID. |
| `codingConfiguration` | Absolute path to the protected coding configuration. Its `directory` is the logical Native root. |
| `workspacePlan` | Absolute path to the installed workspace filesystem plan. |
| `uploadConfiguration` | Absolute path to the private uploader configuration described in the deployment README. |
| `imageReference` | Explicit version or digest identifying the source VM image. |
| `postgres` | `socketDirectory`, `port`, `binaryDirectory`, `systemIdentifier`, and three distinct database names: `application`, `persistence`, `visibility`. |
| `temporal.address` | Explicit loopback address, such as `127.0.0.1:7233`. The server must report the pinned version. |
| `stateRoots` | Unique `{id, path, account}` entries for broker, runtime, allocator and coding state, plus each additional Native store. |
| `additionalConsumers` | Explicit `{unit, account}` entries for additional services that can write selected state. |
| `publicRoots`, `publicFiles` | Allowlisted public configuration and version files accepted by `capture-files.py`. |
| `limits` | Positive byte bounds `applicationBytes`, `temporalBytes`, `nativeBytes`, `configurationBytes`, `stateBytes`, and positive `stateFiles`. |
| `reserveBytes` | Free-space reserve after the worst-case capture and packing overlap. |
| `encryption` | Absolute `recipient`, `signingKey`, and `verificationKey` file paths. The decryption identity stays off the VM. |

Include the installed account and directory declarations and
`/usr/lib/tmpfiles.d/crew-broker-scopes.conf` in `publicFiles`.
Keep the canonical source of a nonsecret operator unit override under
`/etc/crew/public`, with its destination path and checksum recorded there.
Install a copy as the systemd drop-in. Private environment and credential files
cannot be added to the public export list; preflight rejects them before taking
the maintenance hold.

If capture is interrupted before quiescence, recovery verifies its own SQL hold
and deployment fence, then uses the cleanup worker's private hold environment to
start the saved storage and backend services. Normal application units remain
inhibited. The coordinator removes that backend startup permission before
stopping the services and requires its absence during physical closure.

The required reference state roots are `/var/lib/crew/broker` owned by Root,
`/var/lib/crew/runtime-state` owned by `crew-execution`,
`/var/lib/crew/workspace-state` owned by Root, and the configured coding directory
owned by `crew-worker`. Use account `root` for Root entries. The installed
`/var/lib/crew/worker/jobs` directory provides the coding root even before the
first job. Whole account homes and private configuration directories are refused
as state roots. Additional consumers need dedicated service accounts; unrelated
processes under a writer account prevent closure.

Set bounds from the actual storage layout. `nativeBytes` must cover the full
logical workspace image, `stateBytes`, per-file archive overhead and metadata.
The free-space preflight reserves three times the sum of the four artifact
bounds, additional archive overhead, and `reserveBytes`. Existing retained and
failed files already consume the reported available blocks. Compression does
not reduce the required preflight budget.

The capture directory and encrypted outbox must support atomic renames between
them. Preflight exercises that boundary before taking a maintenance hold. Separate
bind mounts can reject rename even when they report the same filesystem device.

Run the installed entrypoint as Root:

```sh
node src/service/reference-capture-cli.ts scheduled /etc/crew/backup-operator.mjs
node src/service/reference-capture-cli.ts recover /etc/crew/backup-operator.mjs
node src/service/reference-capture-cli.ts status /etc/crew/backup-operator.mjs
```

`scheduled` may start one new capture. `recover` advances only an existing owned
operation or pending encryption. Status reports the recovery and maintenance
phases, last sealed capture time, pending encryption and unfinished captures.
An unresolved hold, pending encryption or capture older than 26 hours produces
a failing status. Public output is bounded and excludes credentials and private
provider diagnostics.

The capture timer runs at 02:00 UTC with up to 15 minutes of jitter. The recovery
timer retries after boot and hourly; the status timer checks hourly. Failures
activate `crew-backup-alert.service`, which emits one local journal message.
The existing uploader timer handles private remote upload and remote retention
independently. No service sends email or chat messages.

The Source operation records its immutable request before taking a fresh hold.
It inhibits writer startup, drains existing work, stops application writers,
drains late acknowledgments, quiesces the registered physical scopes, stops the
remaining consumers and detaches the workspace image. It checks live processes,
cgroups, pending service jobs, mounts, loops, selected file references and
database clients before the Core recovery freeze and capture.

Once SQL records a completed generation and its matching raw manifest verifies,
the operator can resume the original Source under its own hold. It starts the
saved service baseline, waits for backend and Temporal readiness, and releases
that exact hold. Encryption failure retains the private raw capture and reports
pending encryption while the resumed Source remains available. An incomplete
capture retains its hold. A stale request cannot restart services after a later
hold, authority generation, machine or configuration change.

Encrypted publication uses Root:crew-backup directories with modes 0750/0640.
Local pruning holds both the Source lock and the uploader's receipt-directory
lock. It keeps the two newest existing, authenticated local bundles with exact
remote-readback receipts, plus all unuploaded, unsealed, ambiguous or unfinished
captures. It retains the catalog and upload receipts after local file removal.
Before deletion, an immutable retirement record binds the exact capture and
encrypted bundle. Both directories move into private cleanup storage before
either is deleted. A later invocation can finish partial deletion only after
verifying two other good local bundles and their upload receipts again.
The uploader separately enforces seven daily and four weekly remote captures.

The owned Ubuntu proof exercises physical host control, matching three-database
and raw-image capture, real age/Ed25519 operations, local retention, direct Core
API refusal and live database-session guards. Its local-retention upload receipts
are fixture inputs; the HTTPS/SigV4 uploader tests verify actual remote readback.
The full installed Source factory has also passed drain, capture, automatic
resume, interrupted-process recovery and actual reboot recovery on two independent
Ubuntu guests with an empty coding workload. Active Native jobs and watches,
and coordinated restoration to another installation, remain separate integration
qualifications.
