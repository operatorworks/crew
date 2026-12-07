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
Do not expose Temporal ports or add a public Temporal port proxy. Prepare the
`crew` namespace with seven-day retention before starting application workers.

Upgrade one minor release at a time, after reviewing Temporal release notes,
backing up the stopped databases and applying that release's schemas first.
Restart the matching server and verify it before the next upgrade. An older
binary is not a rollback strategy for a newer schema; restore a matched backup
into an isolated installation when compatibility has not been established.

## Local evidence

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
The runtime, broker and workspace control groups are separate from each
account's primary group. The runtime and coding worker share the control
API groups required by the service contracts.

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
renewal use its own data directory and normal public ACME. The proxy flushes
responses immediately and has no short SSE response deadline. Caddy listens
publicly; the gateway listens on loopback port 8080.

`tests/proof/vm-install.py --tools VERIFIED_TOOL_PREFIX` builds and stages the
actual committed application in an owned temporary root, runs installation
twice, and checks eight synthetic credential files retain their bytes, modes
and modification times. It executes the copied Node and Caddy binaries, checks
rendered immutable program paths and the actual adapted SSE proxy settings,
and checks generated public files contain none of the synthetic credentials.
It does not create accounts or start these service units. Actual VM service
activation, disk layout, rootless daemon setup, host qualification and recovery
remain deployment gates.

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
configuration. The envelope contains the backup UUID, capture-envelope time,
ciphertext length/hash and signing-key fingerprint, authenticated by Ed25519.
It exposes no source filenames or credential values. Both final files and the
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
