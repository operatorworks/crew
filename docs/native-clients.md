# Native Apple clients

The service, coding runtime and Apple applications implement the Native Crew
workflow. This guide records the fixture and release checks for that workflow.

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
and inode. Two commands complete and receive physical result acknowledgments
before capture. The target reads their matching results through SQL and selected
Source history before and after resume, while their one-time workspace writes
retain their bytes and inodes. The original kernel remains reachable with its old SQL active.
See [restore procedures](../deploy/vm/reference-restore.md) for the scope limits.

Pinned Mac/iPhone/iPad build and UI checks have passed in the
[Apple verification run](https://github.com/operatorworks/crew/actions/runs/48201972177).
The Apple package has loopback checks for URLSession redirect refusal,
cancellation and SSE reconnect. The device-only Keychain check requires a
separate opt-in run on an entitled test host. See the
[Apple verification guide](../apps/apple/README.md#verification) for the commands.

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

Supply the operator database connection in `BIRBCREW_DATABASE_URL` privately.
Native clients generate and save their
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

## Remaining acceptance work

The historical three-VM [remote retention receipt](evidence/native-recovery-2026-12-08.json)
records its own application snapshot and the exact tree it exercised. Real local pushes and controlled CLI draft-PR writes occurred after
capture. The target found four unknown observations and refused activation.
An explicit operator decision then retained remote work, stopped the affected
captured job and permanently reserved the missing job's ID. Fresh remote reads
must match the reviewed inventory before activation. The real gateway rejected
ID reuse, while the unrelated running job resumed once. Original remote refs,
PR records, acknowledged results, selected Source history and unpublished
workspace bytes/inodes survived. All three guests were reaped.

Release `b3fe7a2` passed the reference-VM retain-and-stop drill again. The
source was physically fenced, the target refused activation until the
operator resolved quarantine, and the isolated target resumed the one
reconciled job. The target issued zero GitHub writes.

The affected job was owner-paused at capture; the explicit operator decision
changed it to stopped. Captured device and push credentials were invalidated,
and a fresh owner paired through the actual loopback gateway. Public ingress
and notification delivery stayed closed. See the
[resolution variant](../tests/proof/ubuntu-systemd/README.md#explicit-remote-retention-and-resumption)
for the reproducible command and scope.

The owned broker-watch drill also passed with password-authenticated
PostgreSQL, process interruption and private watch-reader retirement.
Compatible physical rollback, lost-acknowledgment recovery and semantic
rollback still need their dedicated release checks.

The controlled PR-repair fixture now admits failed CI, review and inline
feedback, qualifies a workspace edit, confirms one Git push, and observes
edited feedback. It checks that an unchanged poll requires no model request
and that an owner merge ends the watch with no further publication.

The opt-in [Go coding proof](live-go-coding.md) uses the production SDK and relay
with actual confined tools in an owned VM. Its default skip, literal profile
parser, request budgets and redaction have local coverage. Synthetic runs
qualify this harness; they do not establish live subscription entitlement.
The explicitly authorized 2026-12-08 live run also passed with five model
requests and a confirmed local edit/test/diff result; its redacted receipt is
linked from the proof guide.

The designated private GitHub fixture passed live issue read, exact-head draft
publication and readback, and refusal to publish the same draft twice. The
workspace edit, test and branch push for that check ran from the disposable
checkout. A subsequent live read quarantined an owned reply absent from the
capture evidence. The controlled repair journey exercises the automated
controller.

The DigitalOcean sandbox used two Ubuntu 24.04 Droplets with independent
volumes and public DNS names. Release `09936673` installed twice on each host.
An external HTTPS client validated both certificates, saw the HTTP-to-HTTPS
redirect, and received a 401 for an unauthenticated job request. Both gateways
listened only on loopback. The source paired two test identities and revoked
one while the other retained access. Both hosts verified rootless container
limits and denied worker access to the daemon socket. An application database
backup restored the device records onto the other host while both gateways
were stopped. Physical-device HTTPS, signed-device APNs and the complete
coordinated second-Droplet restore remain release checks.

Authentication and permission changes require human review before merge, as
documented in the repository README.
