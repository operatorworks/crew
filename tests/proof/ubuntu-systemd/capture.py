"""Actual three-database/custom-dump and full raw-image capture primitive."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tarfile
import uuid

base = Path('/opt/crew-owned-proof')
deployment = json.loads(Path('/var/lib/crew/deployment.json').read_text())
runtime = Path(deployment['runtime'])
program = base / 'authority-programs/tests/proof/ubuntu-systemd/capture.mts'
log = base / 'capture-private.log'


def run(*command, env=None):
    result = subprocess.run(command, capture_output=True, env=env)
    if result.returncode:
        with log.open('ab') as output:
            output.write(result.stdout + result.stderr)
            diagnostics = Path('/var/lib/crew/backup-capture/owned/diagnostics')
            if diagnostics.is_dir():
                for path in sorted(diagnostics.glob('*.log'))[:16]:
                    if path.is_file() and path.stat().st_size <= 65536:
                        output.write(path.read_bytes())
        log.chmod(0o600)
        raise RuntimeError('Owned capture qualification failed; inspect private guest log')
    return result.stdout.decode().strip()


def sql(database, command):
    return run('runuser', '--user', 'postgres', '--', '/usr/lib/postgresql/16/bin/psql',
               '-X', '--set=ON_ERROR_STOP=1', '-At', '--dbname=' + database, '--command=' + command)


assert run('cat', '/proc/1/comm') == 'systemd'
# Initialize separately inside each guest, never clone a PostgreSQL identity.
run('pg_dropcluster', '--stop', '16', 'main')
run('ip', 'link', 'set', 'lo', 'up')
run('pg_createcluster', '16', 'main')
# PostgreSQL-common's option renderer misclassifies an IPv4 literal as a
# numeric value. Write the exact PostgreSQL string instead of using --pgoption.
with Path('/etc/postgresql/16/main/postgresql.conf').open('a') as configuration:
    configuration.write("\nlisten_addresses = '127.0.0.1'\n")
    configuration.flush(); os.fsync(configuration.fileno())
run('pg_ctlcluster', '16', 'main', 'start')
assert sql('postgres', 'SHOW listen_addresses') == '127.0.0.1'
sql('postgres', 'CREATE ROLE root SUPERUSER LOGIN; CREATE ROLE crew_temporal LOGIN;')
password = uuid.uuid4().hex
sql('postgres', "ALTER ROLE crew_temporal PASSWORD '" + password + "'")
for name, owner in [('crew_source', 'root'), ('temporal_source', 'crew_temporal'), ('visibility_source', 'crew_temporal')]:
    sql('postgres', 'CREATE DATABASE ' + name + ' OWNER ' + owner)
credentials = base / 'temporal-owned.json'
credentials.write_text(json.dumps({'version': 1, 'port': 5432, 'user': 'crew_temporal',
    'password': password, 'persistenceDatabase': 'temporal_source', 'visibilityDatabase': 'visibility_source'}))
credentials.chmod(0o600)
run('/usr/bin/python3', str(base / 'temporal.py'), 'schema', '--credentials', str(credentials), '--tools', str(runtime))
run(str(runtime / 'node'), str(program), 'prepare')
frozen = json.loads((base / 'capture-sql.json').read_text())
for backend in ['broker', 'runtime']:
    task = base / ('source-' + backend + '-initialize.json')
    task.write_text(json.dumps({'backend': backend, 'floor': frozen['floor']})); os.chown(task, 0, 2101); task.chmod(0o640)
    directory = Path('/var/lib/crew') / ('broker' if backend == 'broker' else 'runtime-state')
    launcher = runtime / ('job-broker-service-launch' if backend == 'broker' else 'job-runtime-launch')
    command = [str(launcher), str(directory), str(runtime / 'node'),
               str(base / 'authority-programs/tests/proof/ubuntu-systemd/authority-initialize.mts'), str(task)]
    if backend == 'runtime': command = ['runuser', '--user', 'crew-execution', '--', *command]
    initialized = json.loads(run(*command)); assert initialized == {'initialized': True, 'backend': backend, 'generation': 1}
plan_path = Path('/etc/crew/public/workspace-filesystem.json')
plan = json.loads(plan_path.read_text())
private = Path(plan['poolPath']) / 'uncommitted-private'
private_before = (private.read_bytes(), private.stat().st_ino)
run('/usr/bin/python3', str(base / 'workspace-filesystem.py'), 'unmount', '--plan', str(plan_path), '--apply')
# Real committed WAL with no live connection, in an explicit SDK subtree.
sdk = Path('/var/lib/crew/worker/jobs'); sdk.mkdir(mode=0o700, exist_ok=True)
os.chown(sdk, 2002, 2002)
run('runuser', '--user', 'crew-worker', '--', '/usr/bin/python3', '-c',
    'import os,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("PRAGMA journal_mode=WAL"); '
    'c.execute("CREATE TABLE sessions(value BLOB)"); c.execute("INSERT INTO sessions VALUES(?)",(b"private\\x00session",)); '
    'c.commit(); os._exit(0)', str(sdk / 'session.sqlite'))
assert (sdk / 'session.sqlite-wal').is_file()
receipt = sdk / 'receipt.json'
receipt.write_text('{"inode":12345,"birthNs":"998877","opaque":"keep"}\n'); receipt.chmod(0o600)
os.chown(receipt, 2002, 2002)
empty = sdk / 'empty'; empty.mkdir(mode=0o750); os.chown(empty, 2002, 2002)
os.link(receipt, sdk / 'receipt.json.alias')
os.symlink('session.sqlite', sdk / 'current-session'); os.lchown(sdk / 'current-session', 2002, 2002)
for path in (receipt, empty, sdk / 'current-session'):
    os.utime(path, ns=(1700000000123456789, 1700000000123456789), follow_symlinks=False)
owner_root = Path('/var/lib/crew/backup-capture/owned'); owner_root.mkdir(mode=0o700)
generation = owner_root / 'generation'; generation.mkdir(mode=0o700)
diagnostics = owner_root / 'diagnostics'; diagnostics.mkdir(mode=0o700)
request = {'version': 1, 'installationId': deployment['installationId'], 'sourceInstance': sql('crew_source',
    'SELECT instance_id FROM birbcrew_ts.recovery_control'), 'generation': frozen['generation'],
    'bootId': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
    'deploymentFile': '/var/lib/crew/deployment.json', 'imageReference': 'owned-ubuntu-24.04',
    'postgres': {'socketDirectory': '/run/postgresql', 'port': 5432, 'binaryDirectory': '/usr/lib/postgresql/16/bin',
        'systemIdentifier': sql('postgres', 'SELECT system_identifier FROM pg_control_system()'),
        'application': 'crew_source', 'persistence': 'temporal_source', 'visibility': 'visibility_source'},
    'workspace': {'path': plan['backing']['path'], 'uuid': plan['backing']['uuid'], 'bytes': plan['backing']['bytes']},
    'stateRoots': [{'id': 'sdk', 'path': str(sdk), 'uid': 2002, 'gid': 2002},
                   {'id': 'broker', 'path': '/var/lib/crew/broker', 'uid': 0, 'gid': 0},
                   {'id': 'runtime', 'path': '/var/lib/crew/runtime-state', 'uid': 2001, 'gid': 2001}],
    'publicRoots': ['/etc/crew/public'], 'publicFiles': ['/usr/lib/sysusers.d/crew.conf', '/usr/lib/tmpfiles.d/crew.conf'],
    'diagnosticsDirectory': str(diagnostics),
    'limits': {'applicationBytes': 64 * 1024**2, 'temporalBytes': 128 * 1024**2, 'nativeBytes': 384 * 1024**2,
               'configurationBytes': 16 * 1024**2, 'stateBytes': 16 * 1024**2, 'stateFiles': 10000}}
request_path = base / 'capture-request.json'; request_path.write_text(json.dumps(request)); request_path.chmod(0o600)
run(str(runtime / 'node'), str(program), 'capture')
manifest_bytes = (generation / 'manifest.json').read_bytes()
manifest = json.loads(manifest_bytes)
manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
assert manifest_sha == (generation / 'manifest.sha256').read_text().strip()
assert sql('crew_source', "SELECT manifest_sha256 FROM birbcrew_ts.recovery_runs WHERE generation='" + frozen['generation'] + "' AND completed_at IS NOT NULL") == manifest_sha
assert manifest['createdAt'] == sql('crew_source', "SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') FROM birbcrew_ts.recovery_runs WHERE generation='" + frozen['generation'] + "'")
for artifact in manifest['artifacts']:
    path = generation / artifact['file']
    assert path.stat().st_size == artifact['bytes']
    with path.open('rb') as source:
        assert hashlib.file_digest(source, 'sha256').hexdigest() == artifact['sha256']
restored = owner_root / 'restored'; restored.mkdir(mode=0o700)
for filename in ['temporal.tar.gz', 'native.tar.gz', 'configuration.tar.gz']:
    target = restored / filename; target.mkdir(mode=0o700)
    with tarfile.open(generation / filename) as archive:
        assert all(not entry.name.startswith('/') and '..' not in Path(entry.name).parts for entry in archive)
        archive.extractall(target, filter='fully_trusted')
for target, source in [('crew_restored', generation / 'application.pgdump'),
                       ('temporal_restored', restored / 'temporal.tar.gz/databases/persistence.pgdump'),
                       ('visibility_restored', restored / 'temporal.tar.gz/databases/visibility.pgdump')]:
    sql('postgres', 'CREATE DATABASE ' + target)
    # Root owns the private artifacts and authenticates as the explicit Root DB role.
    run('/usr/lib/postgresql/16/bin/pg_restore', '--host=/run/postgresql', '--username=root', '--exit-on-error', '--dbname=' + target, str(source))
assert sql('crew_restored', 'SELECT member_id FROM birbcrew_ts.members') == frozen['memberId']
assert sql('crew_restored', 'SELECT phase FROM birbcrew_ts.recovery_control') == 'frozen'
assert sql('crew_restored', 'SELECT phase FROM birbcrew_ts.installation_maintenance') == 'held'
assert json.loads(sql('crew_restored', 'SELECT json_agg(version ORDER BY version) FROM birbcrew_ts.schema_versions')) == manifest['schemaVersions']
for original, copy in [('temporal_source', 'temporal_restored'), ('visibility_source', 'visibility_restored')]:
    assert sql(original, 'SELECT row_to_json(s) FROM public.schema_version s') == sql(copy, 'SELECT row_to_json(s) FROM public.schema_version s')
    assert sql(original, "SELECT count(*) FROM pg_tables WHERE schemaname='public'") == sql(copy, "SELECT count(*) FROM pg_tables WHERE schemaname='public'")
restored_sdk = restored / 'native.tar.gz/state/sdk'
assert (restored_sdk / 'receipt.json').read_bytes() == receipt.read_bytes()
with sqlite3.connect(restored_sdk / 'session.sqlite') as database:
    assert database.execute('SELECT value FROM sessions').fetchone()[0] == b'private\x00session'
image = restored / 'native.tar.gz/workspace/image.ext4'
metadata = json.loads((restored / 'native.tar.gz/metadata.json').read_text())
assert image.stat().st_size == plan['backing']['bytes']
with image.open('rb') as source:
    assert hashlib.file_digest(source, 'sha256').hexdigest() == metadata['workspace']['sha256']
mount = owner_root / 'image-view'; mount.mkdir(mode=0o700)
run('losetup', '--read-only', '/dev/loop5', str(image))
try:
    run('mount', '-t', 'ext4', '-o', 'ro,noload', '/dev/loop5', str(mount))
    try:
        restored_private = mount / 'uncommitted-private'
        assert (restored_private.read_bytes(), restored_private.stat().st_ino) == private_before
    finally:
        run('umount', str(mount))
finally:
    run('losetup', '-d', '/dev/loop5')
# This test leaves the source frozen; remount only storage for the enclosing proof.
run('/usr/bin/python3', str(base / 'workspace-filesystem.py'), 'mount', '--plan', str(plan_path), '--apply')
(base / 'capture-evidence.json').write_text(json.dumps({'actualThreeDatabaseRestore': True,
    'officialTemporalSchemas': True, 'rawImageBytesAndInnerInodePreserved': True,
    'closedSdkWalRestored': True, 'frozenTimestampPreserved': True,
    'generation': frozen['generation'], 'postgresSystemIdentifier': request['postgres']['systemIdentifier'],
    'manifestSha256': manifest_sha, 'sourceRemainsFrozen': True}))
