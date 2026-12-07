# Reference VM runtime tools

This directory supplies the reference VM's versioned tool installer and persistent
Temporal configuration. Infrastructure is in `infra/digitalocean/`. Cloud apply,
account creation, filesystem provisioning, service activation and credentials are
separate operator deployment steps; downloading tools does not activate services.

Run `install-tools.py --prefix /opt/crew/tools --cache /var/cache/crew/tools` on the
VM as the installation owner. The committed `pins.json` records exact HTTPS
archives and SHA-256 checksums for Linux amd64 and ARM64. It prints command paths
for the service installation to link into `/opt/crew/runtime/bin`. A repeat checks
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
