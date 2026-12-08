# Private restore primitives

`restore-files.py` stages an already authenticated raw generation into a new
Root-private directory. `restore-databases.py` imports its three PostgreSQL dumps
on a different, closed PostgreSQL cluster. These are building blocks for the
restore coordinator. They do not fence the original installation, publish service
state, transfer the external recovery fence or activate the target.

The caller must authenticate the encrypted backup and manifest before staging.
Pass the authenticated manifest digest to both helpers. Keep target dispatch,
background consumers and public access disabled throughout restoration.

## Database import request

The database helper accepts `--request /absolute/private/request.json`. The
request and staging files must be Root-owned, mode 0600, below protected private
directories. Give each restore operation its own private working directory.
Provision PostgreSQL roles and credentials separately; backups contain no role
passwords. Local peer authentication must map Root to the `root` database role.
Use the pinned PostgreSQL binaries with the captured major version.

```json
{
  "version": 1,
  "operationId": "11111111-1111-4111-8111-111111111111",
  "stageDirectory": "/var/lib/crew/restore/11111111-1111-4111-8111-111111111111/staged",
  "manifestSha256": "<authenticated SHA-256>",
  "postgres": {
    "socketDirectory": "/run/postgresql",
    "port": 5432,
    "binaryDirectory": "/usr/lib/postgresql/16/bin",
    "systemIdentifier": "<fresh target cluster identifier>"
  },
  "owners": {"application": "crew_app", "temporal": "crew_temporal"},
  "sqlBytes": 1073741824
}
```

`sqlBytes` bounds each decoded SQL script independently of compressed dump size.
The helper reserves that many filesystem bytes before decoding. Budget this
space alongside the restored databases and retained artifacts. Child tools have
bounded output, private diagnostics and a one-hour deadline.

Before invoking the helper, the trusted coordinator must durably create this
exact Root-owned mode-0600 `/var/lib/crew/backup-capture/inhibit` record:

```json
{
  "version": 1,
  "kind": "restore",
  "operationId": "<request operationId>",
  "installationId": "<captured installation UUID>",
  "generation": "<captured generation UUID>",
  "manifestSha256": "<authenticated SHA-256>",
  "targetSystemIdentifier": "<fresh target cluster identifier>"
}
```

The installed writer units and dedicated service accounts must have no running
processes. Public access and upload must also be stopped, with no Source cleanup
permission active. The helper rechecks closure and the inhibit before publishing
names, and retains the inhibit on both success and failure. An import success
never authorizes activation.

## Retry and publication

All database imports contend on one target lock. Decoder and SQL child processes
retain it if their coordinator dies. A dedicated non-login role binds the exact
operation request before any database is created. Initial database ownership is
therefore identifiable even after a lost creation reply. Unfinished databases
must remain empty; the helper refuses unrelated contents.

Each dump restores into a private operation database in one transaction with its
completion marker and final owner. Before publication, the helper reads back the
frozen Crew installation, generation, instance, schema versions and maintenance
hold, plus both captured Temporal schema-version records. It publishes all three
final database names and removes the operation role in one transaction.

A retry preserves completed imports and final database OIDs. A foreign existing
database, mismatched request, corrupt dump or original PostgreSQL cluster is
refused. The helper never drops or replaces a database. Preserve an unsuccessful
operation's files and databases for reconciliation; do not remove foreign holds
or infer that a similarly named database belongs to the operation.

The owned Ubuntu drill uses real captured Crew and official Temporal schemas on
a distinct cluster inside each independent guest. It exercises interruption,
replay, corruption, foreign targets, decoded-output bounds and transaction rollback.
This qualifies the database-import primitive. Complete installation restoration,
physical source fencing and activation require their own integration drill.
