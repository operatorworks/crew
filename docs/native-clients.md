# Native Apple clients

The native-client plan is being completed on `feat/native-apple-clients-finish`.
The service, coding runtime, Apple applications, remote-restore quarantine
reconciliation, rollback coordinator, and host verification are implemented.
Passing a bounded fixture does not establish every production boundary; see
exact validation receipts and remaining hardware-bound scope below.

## Implemented surface

The device gateway implements enrollment and revocation, model discovery, agent
creation/listing, job commands and history, AG-UI observation, recovery decisions,
artifacts, diffs, notification inbox/read markers, and APNs registration. See the
[OpenAPI contract](../packages/client/openapi.json),
[device gateway](../src/service/device-api.ts), and
[job routes](../src/service/job-api.ts). The public device surface uses device
bearers; the existing static-token administrative gateway remains separate.

PostgreSQL owns durable commands, receipts, episodes, authority, operation
results, publication decisions, watch findings and notification delivery state.
Temporal schedules coding and read-only PR watches. Interrupt, Pause, Resume
and Stop use distinct controls. Unknown effects require reconciliation rather
than automatic replay. See [coding service](coding-service.md).

The runtime uses dedicated service accounts, a workspace allocator, confined Pi
processes, rootless job containers, a credentialed GitHub broker, and restricted
egress. Publication qualifies an immutable candidate tree and uses fixed Git
and GitHub operations. PR watches read six feedback feeds without idle model
requests and retain bounded repair work. See [runtime](coding-runtime.md) and
[broker](coding-broker.md).

The shared Swift packages provide generated REST transport, command recovery,
AG-UI observation, Keychain enrollment storage, and SwiftUI scenes for macOS,
iPhone and iPad. Native actions include publication recovery and notification
navigation. See [Apple setup and verification](../apps/apple/README.md) and
[notification delivery](notifications.md).

## Validation environments

This Linux host runs disposable Gondolin/QEMU guests for confinement and
reference-installation checks. Rootless Docker runs inside those guests; a
rootless daemon or working unprivileged user namespaces on the host are not
implementation prerequisites. Image assembly and disposable database tests
also use the host's Docker installation. Do not run VM account/service
provisioning scripts directly against the host.

The owned runtime proofs exercise actual kernel/process boundaries, private
backend sockets, persistent journals, container resource controls, workspace
identity, publication and restart behavior. Controlled GitHub/model endpoints
remain fixtures, and do not establish live account entitlement or publication.
Use the exact source and result recorded by each proof when assessing coverage.

The reference-VM drill now authenticates a retained live capture, restores its
three databases, workspace and Native state onto a fresh kernel, refuses
ownership transfer while Source remains active, then independently disables
Source services/accounts before transferring the shared external authority.
It imports and binds the actual captured authority floors and original history
while keeping target consumers inhibited. It then provisions fresh credentials
and real images, opens the preserved allocator registry, starts the actual
backends, Temporal, gateway and owned worker, and resumes one reconciled Native
job while retaining owner Pause. An unpublished workspace edit keeps its bytes
and inode. The original kernel remains reachable with its old SQL active.
See [restore procedures](../deploy/vm/reference-restore.md) for the scope limits.

Pinned Mac/iPhone/iPad build and UI checks have passed in the
[Apple verification run](https://github.com/operatorworks/crew/actions/runs/47802343761).
Apple source is unchanged since that qualification. Real URLSession redirect,
cancellation and SSE cleanup checks, plus temporary-namespace Keychain checks,
remain in the Mac handoff `crew-h-vl4m`; simulator UI success does not establish
those boundaries or physical-device APNs delivery.

## Local checks

Use the repository-pinned Node version and fixture setup:

```sh
scripts/setup --mode fixture
export PATH="$PWD/.proof/bin:$PATH"
npm run build
npm test
npm run check:openapi
npm run test:client
scripts/test-native-foundations
scripts/generate-apple-client --check
scripts/test-apple-core
```

`npm test` is only one selection. Run the relevant service, recovery, runtime,
publication, watch and native suites for the changed boundary. Runtime proof
commands are declared in `package.json`; the reference Ubuntu build/drill
commands are documented in the [owned Ubuntu drill guide](../tests/proof/ubuntu-systemd/README.md).
A proof that never starts, skips, or fails does not pass.

On a Mac, follow the Apple guide and run `scripts/verify-apple macos` and
`scripts/verify-apple ios --destination <owned-simulator-uuid>`. Do not run the
Linux root package's `npm ci` on macOS. Use operator-local signing settings for
physical-device checks.

## Enrollment and deployment

Install credentials through private operator configuration, outside source,
images, Terraform state and cloud-init. The gateway does not load Go, GitHub or
APNs credentials. See [VM installation](../deploy/vm/README.md) for service
accounts, pinned tools, ingress, credential placement and encrypted backups.

Operator-only enrollment creates a sensitive invitation:

```sh
node src/service/device-cli.ts invite OWNER
```

Supply `BIRBCREW_DATABASE_URL` privately. Native clients generate and save their
bearer before pairing, and send only its digest in the dedicated redemption
request. Bearers are `crewd.<lowercase-uuid>.<base64url-32-byte-secret>` strings.
The client requires HTTPS; owned loopback fixtures must explicitly enable
insecure loopback transport. A lost invitation-creation reply cannot recover
the secret; do not retry that creation automatically.

The coding worker refreshes its allowed model catalog at startup and every five
minutes. For a one-off operator refresh, `node src/service/model-catalog-cli.ts`
uses `CREW_GO_ACCOUNT`, comma-separated `CREW_GO_MODELS`, and the private
`OPENCODE_GO_API_KEY_FILE`. A successful catalog read does not prove inference
entitlement. See the coding-service guide for normal worker configuration.

## Validation and remaining hardware-bound work

Explicit remote-restore GitHub reconciliation (`reviewRestoredGitHub` /
`recovery-cli.ts review-github`), durable `job_restore_quarantines`, owner
`retain_uncertainty_and_stop` resolution, unrelated-job resumption, fenced
Source watch claim/read retirement, acknowledged Source v2/v3/v4 readback
replay, schema-gated rollback (`deploy/vm/rollback.py` / `rollback.sh`), Caddy
`/v1/*` route allowlisting, and host verification (`deploy/vm/check-host.sh`)
are implemented and covered by SQL, Temporal, and end-to-end proofs:

- `npm run test:jobs:followup` (`tests/proof/job-followup.mts`) verifies the
  end-to-end PR watch and automatic follow-up repair lifecycle with real
  PostgreSQL, real Temporal `codingWatch` workflow timers driving subsequent
  polls, unchanged zero-inference polls, all five feedback feeds plus polled
  comment edits, self-comment/stale-head/pending-check exclusion, coalescing,
  idempotency, 3/24h budget wait and reset, Pause/Resume, and owner merge
  settling queued repair to `cancelled` + notifications.
- `npm run test:backup:restore` (`tests/proof/backup-restore.mts`) verifies
  controlled restore device/invitation invalidation, post-RPO GitHub quarantine
  review, unrelated-job execution slot acquisition while a quarantine remains
  unresolved, owner Stop resolution, and rollback schema-downgrade `check`
  refusal. (Workspace file byte/inode preservation across kernel reboots is
  covered by the Gondolin cold-workspace proof and Ubuntu VM drill.)
- `tests/service/vm-rollback.test.ts` verifies rollback `check`, offline
  `stage`, stubbed `execute` (maintenance hold, authoritative stop set
  including `user@2001.service`, AppArmor reload, orphan cleanup, active
  readiness wait, and hold release), secret preservation, and `check-host.sh`
  negative/positive validation.
- The `--remote-quarantine` Ubuntu drill variant (`tests/proof/ubuntu-systemd/README.md#post-backup-remote-quarantine-variant`)
  has been extended (implemented and typechecked, not yet re-run in a full
  3-VM QEMU qualification on this branch) to also exercise explicit
  `reviewRestoredGitHub`, durable `job_restore_quarantines` verification,
  activation with the implicated captured job quarantined and the unrelated
  paused job preserved, zero target remote writes, and unchanged Source refs/PRs.

The opt-in [Go coding proof](live-go-coding.md) uses the production SDK and relay
with actual confined tools in an owned VM. Its default skip, literal profile
parser, request budgets and redaction have local coverage. Synthetic runs
qualify this harness; they do not establish live subscription entitlement.
The explicitly authorized 2026-12-08 live run also passed with five model
requests and a confirmed local edit/test/diff result; its redacted receipt is
linked from the proof guide.

Authorized real-infrastructure validation receipts recorded on 2026-12-09 (redacted):
- Base-commit (`1a595fa`) live GitHub publication, six-feed watch collection,
  matched and post-RPO quarantined recovery inventory, and owner merge
  observation against a disposable private repository (archived after run;
  does not exercise this branch's operator `review-github` or target activation):
  [live-github-publication-2026-12-09.json](evidence/live-github-publication-2026-12-09.json).
- Commit `5652e44` live DigitalOcean two-Droplet deployment, repeat idempotent
  install, accounts/rootless Docker, public ACME HTTPS + Caddy `/v1/*`
  allowlist + device pairing, `check-host.sh --live`, encrypted `age`+Ed25519
  backup pack/authenticate/unpack, old-token rejection, and fresh owner
  re-pairing (all ephemeral cloud resources destroyed after run; does not
  exercise full `restore-target.py` history binding or post-`5652e44` script
  hardening):
  [live-digitalocean-deployment-2026-12-09.json](evidence/live-digitalocean-deployment-2026-12-09.json).

Physical Apple hardware checks — macOS `scripts/verify-apple macos`, iOS
simulator/device `scripts/verify-apple ios`, signed physical-device APNs
delivery, and phone HTTPS access — require physical Apple hardware and operator
signing credentials and remain outside Linux-host execution. Authentication and
permission changes also require human review before merge, as required by the
repository README.
