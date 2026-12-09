# Private restore primitives

`restore-files.py` stages an already authenticated raw generation into a new
Root-private directory. `restore-databases.py` imports its three PostgreSQL dumps
on a different, closed PostgreSQL cluster. These are building blocks for the
restore coordinator. They do not fence the original installation, publish service
state, transfer the external recovery fence or activate the target.

The caller must authenticate the encrypted backup and manifest before staging.
Pass the authenticated manifest digest to both helpers. Keep target dispatch,
background consumers and public access disabled throughout restoration.

## Private logical state

After staging, `restore-files.py --materialize-state --request REQUEST
--destination NEW_DIRECTORY` reconstructs logical state in another new,
Root-owned mode-0700 container. Its Root-owned mode-0600 request has these fields:

```json
{
  "version": 1,
  "stageDirectory": "/var/lib/crew/restore/11111111-1111-4111-8111-111111111111/staged",
  "manifestSha256": "<authenticated SHA-256>",
  "stateBytes": 1073741824,
  "stateFiles": 100000
}
```

Each captured state root appears under its ID, alongside a private `state.json`
receipt containing the original root mappings and entries. Files and empty
directories retain their numeric ownership, modes and nanosecond modification
times. Hardlink relationships, including links between state roots, and safe
relative symlinks are recreated. All files have new logical inodes; this operation
does not copy the raw workspace image. Use the workspace restore helper for that
image's physical identity requirements.

The enclosing private directory prevents service accounts from accessing the
trees before the coordinator publishes them. Existing destinations are refused.
Limits, corrupt staged files, traversal and escaping link graphs fail without
publishing a destination. The coordinator must still distinguish preserved
source history from fresh authority, validate target paths and publish each tree
with consumers stopped. Materialization does not write any service path.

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

## Prepare a stopped target

Run `python3 deploy/vm/restore-target.py --request REQUEST` as Root on the selected
fresh reference target. This coordinator authenticates and decrypts a signed
bundle, checks the installed application/lockfile pins and fresh PostgreSQL
identity, stages and materializes its files, imports the three databases,
publishes logical state, and restores the raw workspace on a new outer volume.
It never starts services or transfers external deployment ownership.

Its Root-owned mode-0600 request has these fields:

```json
{
  "version": 1,
  "operationId": "11111111-1111-4111-8111-111111111111",
  "bundleDirectory": "/var/lib/crew/downloaded-backup",
  "verificationKey": "/etc/crew/backup-verification.pem",
  "identity": "/etc/crew/restore-age-identity",
  "manifestSha256": "<manifest digest from the independent backup catalog>",
  "postgres": {
    "socketDirectory": "/run/postgresql",
    "port": 5432,
    "binaryDirectory": "/usr/lib/postgresql/16/bin",
    "systemIdentifier": "<fresh target cluster identifier>"
  },
  "owners": {"application": "crew_app", "temporal": "crew_temporal"},
  "workspacePlan": "/etc/crew/public/workspace-filesystem.json",
  "historyRoots": ["broker", "runtime"],
  "limits": {
    "applicationBytes": 1073741824,
    "temporalBytes": 1073741824,
    "nativeBytes": 4294967296,
    "workspaceBytes": 2147483648,
    "stateBytes": 1073741824,
    "stateFiles": 100000,
    "configurationBytes": 67108864,
    "sqlBytes": 2147483648,
    "reserveBytes": 1073741824
  }
}
```

Choose bounds from the actual layout; these example values are not measured
deployment sizes. Keep the request, downloaded bundle and key files outside the
operation directory `/var/lib/crew/restore/<operationId>`. The coordinator uses
the installed, hash-verified `age` binary and retains private immutable operation
records. Reusing an operation ID requires the identical request, target machine,
deployment record and workspace plan. A target reboot may resume the same run.

Provision the same installation identity and matching application release, service
accounts, SQL roles and separate credentials first. Stop all registered consumers
and execution before invoking the coordinator. The target workspace plan retains
the captured backing path, inner filesystem UUID, size and stable loop minor,
and selects an already mounted ext4 data volume with a different outer UUID.
The captured workspace plan must be present in the public configuration archive.
No existing workspace image is replaced or formatted.

State-root IDs listed in `historyRoots` move to the private operation's `history`
directory. Other roots return to their captured paths below `/var/lib/crew`.
Current destinations must be absent or contain only empty installation directories
with the expected ownership and mode 0700. Files, links, mounts or changed
directory identities are refused. Publication records bind each new directory
inode before its move, allowing a lost reply to be recovered without replacing
unrelated data. The raw image has an independent copy receipt before its storage
claim. Database replay retains the previously imported database OIDs.

A successful result is `status: held, prepared: true`. The exact restore inhibit
remains installed, and the operation retains `prepared.json`, the authenticated
raw generation, state receipts and private diagnostics. Preserved broker/runtime
history still needs its lookup integration and fresh authority import; preparation
does not make historical receipts permission to dispatch.

The `tests/proof/ubuntu-systemd/host.mts IMAGE QEMU --restore-target` drill adds a
fresh third guest after two independent capture guests. It transfers an owned
synthetic age identity and a newly authenticated encrypted capture, verifies
actual SQL/state/workspace restoration, exercises lost publication replies and
an interrupted image claim, and checks that all three guests are reaped. This
qualifies closed-target preparation. Source fencing, external ownership transfer,
complete job-history reconciliation and activation remain separate checks.

## Bind imported authority history while stopped

After authenticating and preparing the target, retain broker and runtime source
roots as history with `historyRoots: ["broker", "runtime"]`. Install separate
fresh current journals using the Root broker and execution-account authority
import entrypoints. Their import must match the accepted restore's SQL floors,
manifest, ownership epoch and new target policies. Set the protected broker
configuration's `history` selector to this restore operation and its two root IDs.
Point the broker database URL at the restored local application database.

Use a separately installed, Root-owned mode-0600 recovery operator module with
the trusted local database connection and the deployment's recovery fence. Never
load executable operator code from a backup. Invoke the installed helper:

```sh
python3 /opt/crew/releases/COMMIT/deploy/vm/restore-target.py \
  --request /absolute/private/restore-request.json \
  --bind-history --operator /etc/crew/restore-operator.mjs
```

The helper requires the original preparation request and restore inhibit. It
checks that consumers are stopped, acquires the capture, broker and runtime
singleton locks, and retains them through the SQL binding commit. The installed
CLI verifies the actual source files, current import journals, target policies,
local database identity and protected selector. The initial binding requires
exact closed authority floors without attempts or live resources. A successful
retry reads the persisted binding; it does not reimport or rewrite journals.

Additional consumers recorded in a reference capture must have their declared
accounts and stopped units provisioned separately on the target. Preparation
refuses missing or changed identities and any remaining processes. It installs
a persistent restore-inhibit condition for those units without replacing
foreign drop-ins.

Success binds history and retains the inhibit. It does not establish physical
Source fencing, authorize public access, revoke restored credentials, reconcile
remote GitHub work, or activate execution. Complete those restore steps before
opening the target.

## Owned live-source qualification

The [Ubuntu drill](../../tests/proof/ubuntu-systemd/README.md) accepts the
`LIVE_IMAGES --active --external-fence --restore-target` combination. It uses
an actual retained live Source capture, a fresh target kernel and a shared
external authority outside both guest images and the backup. Transfer must
fail while Source is active. Persistent Source service conditions, stopped
units, unavailable broker/runtime APIs and reaped dedicated-account processes
establish independent closure before transfer; the original kernel stays
reachable with its old SQL active. The target imports and binds the captured
authority floors and Native history without starting its consumers.

The restored-credential extension then exercises transactional SQL activation
while the restore inhibit remains installed and consumers stay stopped. A
device revoked on Source after the recovery point must be active in the old
capture yet unusable after target activation. Unused invitations and APNs
registrations are invalidated, pending and sending notifications are cancelled,
and a new owner device pairs through a real owned loopback gateway. In-app
unread history survives. An interrupted reconciliation callback must retain
the held state, and the restored application role must be able to read its
tables. The driver checks consumer closure again after the extension.

The subsequent owned stage uses fresh credentials and real images, then opens
the preserved allocator registry without rewriting its policy or identity. It
retains/releases the inhibit after the separate no-remote fixture reconciliation
and credential invalidation, then starts actual backend, Temporal, gateway and
worker units with maintenance held. Releasing that hold resumes the running
Native continuation once while preserving owner Pause and the unpublished
workspace bytes/inode. The
real gateway rejects the old bearer and accepts the newly paired owner. Public
edge and push-delivery services remain closed.

This fixture has no remote GitHub destination. It does not qualify remote
inventory/quarantine, public ingress or complete application recovery. Keep
those gates separate from this result; never remove a production inhibit on
this fixture's authority alone.

## Read remote recovery evidence

The trusted credential process can call `JobGitHub.recoveryInventory(repository)`
to read the complete `codex/crew-` branch prefix and every page of open and closed
PRs in that repository. It uses the existing fixed GitHub CLI/HTTPS transport,
refuses redirects, foreign pagination, duplicates and incomplete bounded scans,
and retains content digests instead of PR titles or bodies. The read recipes
follow GitHub's [matching-reference API](https://docs.github.com/en/rest/git/refs#list-matching-references)
and [all-state PR listing](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests).
The method is absent from model tools and broker IPC. Keep its results in the
private operator recovery area; they contain repository and job identities.

`reconcileRecoveryGitHub(captured, observed)` compares those observations with
authenticated captured job/commit/PR evidence. Unknown or changed branches and
PRs, including jobs entirely absent from restored SQL, produce a quarantined
review result. Missing previously captured objects also require review. A
matching result is observation only: it does not establish physical fencing,
reader retirement, command reconciliation or permission to activate a target.
Neither function writes, merges, deletes or replays remote work.

The owned HTTPS/real-CLI tests exercise later local Git refs and later PRs,
multi-page reads, a lost job, closed/merged PRs, private-content compaction and
refusal cases:

```sh
node --test tests/service/recovery-github.test.ts tests/service/job-github.test.ts
```

After history binding, use `InstallationRecovery.inventoryRestoredGitHub(plan,
inspect)` before calling `resume`. The plan contains authenticated captured
evidence for every retained repository binding; the inspection callback delegates
to the trusted credential process. Include separately configured approved
repositories with an empty jobs list to find jobs entirely lost after the RPO.
Do not derive that external repository catalog solely from restored SQL.

The private operator module may expose this callback as `inspectGitHub`. The
installed CLI then reads a Root-owned mode-0600 plan below protected Root-owned
directories and records only a summary on standard output:

```sh
/opt/crew/runtime/COMMIT/bin/node /opt/crew/releases/COMMIT/src/service/recovery-cli.ts \
  inventory-github /etc/crew/restore-operator.mjs \
  /etc/crew/remote-inventory-plan.json /etc/crew/remote-review.json
```

The plan is an array of `recoveryGitHubExpected` records: repository,
repositoryId, principalId, and jobs. Each job names its jobId, deterministic
branch, captured commit or null, and captured PR IDs/numbers, operation IDs and
compact-content digests. Preserve the authenticated capture evidence used to
construct these records. Never populate the expected state from newer remote
observations merely to obtain a match.

Receipts append to private operator recovery metadata and bind the accepted
target, complete current SQL binding set, expected evidence and observation
digests. An ordinary application SQL session cannot append a receipt. A lost
reply may repeat the read and append another receipt; it cannot erase earlier
quarantine. Resume refuses missing coverage or an unreviewed quarantined receipt
before activating the external fence or SQL timeline.

## Explicit quarantine review and owner resolution

When `inventory-github` reports `status: "quarantined"` (post-recovery-point
unknown branches/PRs or missing expected remote objects), standard output
remains a non-sensitive summary (`status`, `repositories`, `inventoryDigest`,
plus `reviewDraftWritten: true` when the optional output path is used).
Pass an optional private Root-owned output path as the final argument to
`inventory-github` to write the exact `requiredReview` draft atomically with
mode `0600` (no draft file is written when `status` is `"recorded"`):

```sh
/opt/crew/runtime/COMMIT/bin/node /opt/crew/releases/COMMIT/src/service/recovery-cli.ts \
  inventory-github /etc/crew/restore-operator.mjs \
  /etc/crew/remote-inventory-plan.json /etc/crew/remote-review.json
```

Inspect the current non-stale inventory receipt for this acceptance (using the
same staleness rules as `review-github` and `resume`: a receipt is stale after
a later invalidation marker or when current repository bindings differ from the
receipt's `bindingDigest`) via the operator CLI, writing the full receipt to a
Root-owned mode-0600 private path while printing only a non-sensitive summary
to standard output:

```sh
/opt/crew/runtime/COMMIT/bin/node /opt/crew/releases/COMMIT/src/service/recovery-cli.ts \
  inventory-github-status /etc/crew/restore-operator.mjs \
  /etc/crew/remote-inventory-current.json
```

When `status` is `"absent"` or `"stale"`, run a fresh complete `inventory-github`
before reviewing or submitting (stale pre-failure or binding-mismatched receipts
are refused by `review-github` and `resume`). When `status` is `"current"` and
`issueCount` is `0` (`inventory-github` reported `status: "recorded"` and wrote
no review draft), proceed directly to `resume` — `review-github` is only for
quarantined inventories and refuses clean inventories with zero issues. When
`status` is `"current"` and `issueCount` is greater than `0`,
`/etc/crew/remote-inventory-current.json` lists each repository's observed
`issues` (`kind`, `identity`, `reason`, and candidate `jobIds`, with `jobIds: []`
for unattributed objects — rather than listing clean matched branches/PRs).
Compare those observed repository issues against `/etc/crew/remote-review.json`
(if `/etc/crew/remote-review.json` is missing or stale — for example if an
earlier `inventory-github` run omitted the draft output path or failed while
writing it — rerun the complete `inventory-github` command with that output path
and re-inspect the new current receipt before submitting). The draft file
contains the exact `inventoryDigest`, `quarantinedJobs`, and
`acknowledgedUnmatchedIssues` computed by the service; for any unattributed
issue with `jobIds: []`, the service resolves affected jobs from
`birbcrew_ts.job_repository_bindings`, quarantining every captured job bound to
that repository in `quarantinedJobs` alongside acknowledging the unattributed
issue in `acknowledgedUnmatchedIssues`:

```json
{
  "inventoryDigest": "<64-hex digest from inventory-github requiredReview>",
  "quarantinedJobs": ["11111111-1111-4111-8111-111111111111"],
  "acknowledgedUnmatchedIssues": [
    {
      "repository": {"host": "github.com", "owner": "acme", "name": "widget"},
      "kind": "branch",
      "identity": "refs/heads/codex/crew-22222222-2222-4222-8222-222222222222",
      "reason": "unknown_or_changed",
      "jobIds": ["22222222-2222-4222-8222-222222222222"]
    },
    {
      "repository": {"host": "github.com", "owner": "acme", "name": "widget"},
      "kind": "pull",
      "identity": "42",
      "reason": "unknown_or_changed",
      "jobIds": []
    }
  ]
}
```

Submit the review with:

```sh
/opt/crew/runtime/COMMIT/bin/node /opt/crew/releases/COMMIT/src/service/recovery-cli.ts \
  review-github /etc/crew/restore-operator.mjs /etc/crew/remote-review.json
```

Only `rolsuper` may insert an immutable review row into
`birbcrew_ts.recovery_github_reviews`. After `inventory-github` validates the
plan and repository bindings, immediately before remote GitHub inspection, it
durably invalidates prior approval, so a quarantined re-inventory must be
reviewed and submitted again before `resume` even when the resulting inventory
digest is unchanged (a rejected invalid plan leaves prior approval in force).

When `resume` activates a reviewed quarantined restore:
- Each implicated captured job receives an immutable `job_restore_quarantines`
  record, active watches and watch cycles for that job stop, prior open recovery
  cards expire, the job moves to `work: "blocked"` with
  `execution: { kind: "recovery_required", operationId: quarantineId }`, and a
  versioned owner recovery card opens (`terminationProven: false`,
  `dispositions: ["retain_uncertainty_and_stop"]`).
- Execution slot acquisition (`JobExecutions`) and watch registration/eligibility
  (`JobWatch`) refuse quarantined jobs until the owner resolves the card with
  `retain_uncertainty_and_stop`, which transitions the job directly to
  `execution: { kind: "stopped" }` when no other unresolved execution or
  uncertain local operation remains. If the quarantine displaced an earlier
  local recovery card (or another unsettled local operation/model segment
  exists), resolving the quarantine reopens that local recovery card with its
  original `operationId` for a separate owner decision. If a captured execution
  row is still unreleased, the job moves to `execution: { kind: "stopping" }`
  until the controller releases that execution and `confirmStop` settles it to
  `stopped`.
- Unrelated captured jobs that were not implicated by the quarantine findings
  remain unaffected and may acquire execution slots normally after activation.

During `settleRestoredState`, pre-restore `reserved` watch reads are discarded,
unretired prior-instance watch read claims (`instance_id <> targetInstance`) are
fenced with deterministic `certificate_digest` values, and unretired pre-restore
watch reads are marked `restore_retired = true` with deterministic
`retirement_digest` values so the target can start fresh watch reads on its new
instance without re-admitting pre-restore reads.

Separately, after activation, already acknowledged Source semantic readbacks
(`effect_result_receipt` v2/v3/v4) finalize directly from SQL on the
job-operations reconciliation path (`JobOperations.complete` / `JobToolRelay`
readback finalization) without calling the target broker to retire Source's old
physical probe.

Real SQL, CLI, and end-to-end tests (`tests/service/recovery-github-store.test.ts`,
`tests/service/job-watch-controller.test.ts`, `tests/service/job-source-results.test.ts`,
`tests/proof/backup-restore.mts`) exercise explicit review, stale review
invalidation, `rolsuper` enforcement, quarantine immutability, owner Stop
resolution, unrelated job continuation, fenced watch retirement, and Source
readback replay.
