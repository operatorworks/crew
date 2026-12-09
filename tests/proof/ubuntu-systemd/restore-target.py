"""A genuinely new target kernel: authenticated backup to held SQL/files/workspace."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import uuid

base = Path('/opt/crew-owned-proof')
program = base / 'authority-programs/deploy/vm/restore-target.py'
spec = importlib.util.spec_from_file_location('owned_restore_target', program)
restore = importlib.util.module_from_spec(spec); spec.loader.exec_module(restore)
source = json.loads((base / 'restore-transfer.json').read_text())
deployment = json.loads(Path('/var/lib/crew/deployment.json').read_text())
assert Path('/proc/1/comm').read_text().strip() == 'systemd'
assert Path('/proc/sys/kernel/random/boot_id').read_text().strip() != source['bootId']
assert Path('/etc/machine-id').read_text().strip() != source['machineId']
log = base / 'restore-target.private.log'
for path in [base / 'identity', base / 'restore-transfer.json']:
    path.chmod(0o600)


def run(*command):
    with log.open('ab') as output:
        result = subprocess.run(command, stdout=output, stderr=output, timeout=120)
    assert result.returncode == 0, 'Inspect owned target private diagnostic'


def sql(database, statement):
    value = subprocess.check_output(['/usr/lib/postgresql/16/bin/psql', '-X', '-At',
        '--set=ON_ERROR_STOP=1', '--dbname=' + database, '--command=' + statement])
    return value.decode().strip()


run('/usr/bin/python3', str(base / 'authority-programs/deploy/vm/accounts.py'), '--root', '/', '--apply')
run('pg_dropcluster', '--stop', '16', 'main')
run('pg_createcluster', '16', 'main')
with Path('/etc/postgresql/16/main/postgresql.conf').open('a') as configuration:
    configuration.write("\nlisten_addresses = ''\n"); configuration.flush(); os.fsync(configuration.fileno())
run('pg_ctlcluster', '16', 'main', 'start')
run('runuser', '--user', 'postgres', '--', '/usr/lib/postgresql/16/bin/psql', '-X', '--set=ON_ERROR_STOP=1',
    '--command=CREATE ROLE root SUPERUSER LOGIN; CREATE ROLE crew_temporal LOGIN;')
identity = sql('postgres', 'SELECT system_identifier FROM pg_control_system()')
assert identity != source['postgres']['systemIdentifier']
volume = Path('/srv/crew-data'); volume.mkdir(mode=0o755)
outer = base / 'fresh-target-data.img'; target_uuid = str(uuid.uuid4())
run('fallocate', '-l', str(1024**3), str(outer)); outer.chmod(0o600)
run('mkfs.ext4', '-q', '-U', target_uuid, '-E', 'nodiscard', str(outer))
run('modprobe', 'loop'); run('losetup', '/dev/loop7', str(outer)); run('mount', '-t', 'ext4', '/dev/loop7', str(volume))
plan = json.loads((base / 'source-workspace-plan.json').read_text())
assert target_uuid != plan['volume']['uuid']; plan['volume']['uuid'] = target_uuid
plan_path = Path('/etc/crew/public/workspace-filesystem.json'); plan_path.write_text(json.dumps(plan)); plan_path.chmod(0o644)
assert not Path(plan['backing']['path']).exists()
limits = {**source['limits'], 'workspaceBytes': source['workspace']['bytes'], 'sqlBytes': 64 * 1024**2, 'reserveBytes': 64 * 1024**2}
request = {'version': 1, 'operationId': str(uuid.uuid4()), 'bundleDirectory': str(base / 'restore-bundle'),
    'verificationKey': str(base / 'verification.pem'), 'identity': str(base / 'identity'),
    'manifestSha256': source['manifestSha256'], 'postgres': {**{key: source['postgres'][key] for key in ('socketDirectory', 'port', 'binaryDirectory')}, 'systemIdentifier': identity},
    'owners': {'application': 'root', 'temporal': 'crew_temporal'}, 'workspacePlan': str(plan_path), 'historyRoots': ['broker', 'runtime'], 'limits': limits}
request_path = base / 'restore-request.json'
# Provision the captured additional service separately from the backup. Its
# startup condition must be installed by the authenticated restore coordinator.
captured_unit = 'crew-owned-member.service'
captured_unit_path = Path('/etc/systemd/system') / captured_unit
captured_unit_path.write_text('[Service]\nUser=crew-worker\nExecStart=/bin/sleep 600\nKillMode=control-group\n'); captured_unit_path.chmod(0o644)
run('/usr/bin/systemctl', 'daemon-reload')


def save(value):
    request_path.write_text(json.dumps(value)); request_path.chmod(0o600)


def refused():
    try: restore.prepare(request_path)
    except ValueError: return
    raise AssertionError('Invalid target restore was not refused')


save({**request, 'operationId': str(uuid.uuid4()), 'manifestSha256': '0' * 64}); refused()
inhibit = Path('/var/lib/crew/backup-capture/inhibit')
assert not inhibit.exists() and not Path(plan['backing']['path']).exists()
save(request)
sdk = Path('/var/lib/crew/worker/jobs'); sentinel = sdk / 'owned-foreign-sentinel'
sentinel.write_bytes(b'preserve foreign target data'); sentinel.chmod(0o600)
refused()
assert sentinel.read_bytes() == b'preserve foreign target data' and not Path(plan['backing']['path']).exists()
assert sql(source['postgres']['application'], 'SELECT phase FROM birbcrew_ts.recovery_control') == 'frozen'
assert json.loads(inhibit.read_text())['operationId'] == request['operationId']
sentinel.unlink()  # Only the exact owned sentinel created above.
# Lose the successful SDK directory-move reply, then the completed raw image
# copy before the storage helper claims it. Both retries use real readback.
original_publish = restore.staging.publish_new
moved = False


def lose_move(source_path, destination):
    global moved
    original_publish(source_path, destination)
    if destination == sdk:
        moved = True
        raise ConnectionError('Owned lost state-publication reply')


restore.staging.publish_new = lose_move
try:
    try: restore.prepare(request_path)
    except ConnectionError: assert moved
    else: raise AssertionError('SDK publication reply was not dropped')
finally:
    restore.staging.publish_new = original_publish
sdk_inode = sdk.stat().st_ino
assert (sdk / 'receipt.json').read_text() == '{"inode":12345,"birthNs":"998877","opaque":"keep"}\n'
original_record = restore.immutable
interrupted_inode = None


def lose_copy_receipt(path, value):
    global interrupted_inode
    if path.name == 'workspace-copy.json':
        temporary = Path(value['temporary'])
        interrupted_inode = temporary.stat().st_ino
        raise ConnectionError('Owned interruption before durable copy receipt')
    original_record(path, value)


restore.immutable = lose_copy_receipt
try:
    try: restore.prepare(request_path)
    except ConnectionError: assert interrupted_inode is not None
    else: raise AssertionError('Workspace copy receipt was not interrupted')
finally:
    restore.immutable = original_record

original_operate = restore.workspace.operate
copied = False


def lose_claim(plan_value, action, restoration=None):
    global copied
    assert action == 'restore'
    copied = True
    raise ConnectionError('Owned interruption after raw image publication')


restore.workspace.operate = lose_claim
try:
    try: restore.prepare(request_path)
    except ConnectionError: assert copied
    else: raise AssertionError('Raw image claim was not interrupted')
finally:
    restore.workspace.operate = original_operate
backing = Path(plan['backing']['path']); backing_inode = backing.stat().st_ino
assert backing_inode == interrupted_inode, 'The retry must adopt the verified copy without allocating another image'
assert backing.stat().st_blocks * 512 >= backing.stat().st_size
assert not (volume / '.crew-workspace-storage.json').exists()
assert sdk.stat().st_ino == sdk_inode
result = restore.prepare(request_path)
assert result == {'status': 'held', 'operationId': request['operationId'], 'generation': source['generation'], 'prepared': True}
operation = Path('/var/lib/crew/restore') / request['operationId']
prepared = json.loads((operation / 'prepared.json').read_text())
assert prepared['targetSystemIdentifier'] == identity and Path(prepared['rawDirectory']).is_dir()
manifest = json.loads((operation / 'raw/manifest.json').read_text())
consumer_artifacts = [entry for entry in manifest['artifacts'] if entry['kind'] == 'consumer-state']
assert len(consumer_artifacts) == 1
consumers = json.loads((operation / 'raw' / consumer_artifacts[0]['file']).read_text())
assert consumers['configuration']['additionalConsumers'] == [{'unit': captured_unit, 'account': 'crew-worker'}]
captured_condition = Path('/etc/systemd/system') / (captured_unit + '.d') / 'crew-restore-inhibit.conf'
assert captured_condition.read_bytes() == b'[Unit]\nConditionPathExists=!/var/lib/crew/backup-capture/inhibit\n'
run('/usr/bin/systemctl', 'start', captured_unit)
assert not restore.databases.host.assert_unit_closed(captured_unit)['active']
assert sql(source['postgres']['application'], 'SELECT member_id FROM birbcrew_ts.members') == source['memberId']
assert sql(source['postgres']['application'], 'SELECT phase FROM birbcrew_ts.installation_maintenance') == 'held'
private = Path(plan['poolPath']) / 'uncommitted-private'
assert private.stat().st_ino == source['workspacePrivate']['inode']
assert hashlib.sha256(private.read_bytes()).hexdigest() == source['workspacePrivate']['sha256']
assert (sdk / 'receipt.json').stat().st_uid == 2002 and (sdk / 'receipt.json').stat().st_nlink == 2
assert sdk.stat().st_ino == sdk_inode and backing.stat().st_ino == backing_inode
pg = restore.databases.TargetPostgres(request['postgres'], os.open(inhibit.parent, os.O_RDONLY | os.O_DIRECTORY), operation)
try:
    names = [source['postgres'][key] for key in ('application', 'persistence', 'visibility')]
    before = pg.databases(names)
    assert restore.prepare(request_path) == result and pg.databases(names) == before
    assert (operation / 'prepared.json').read_text() == json.dumps(prepared, sort_keys=True, ensure_ascii=True, separators=(',', ':')) + '\n'
finally:
    os.close(pg.descriptor)
# Use the actual service UID to reopen the restored SQLite/WAL after all exact
# replay comparisons; SQLite may create its own new shared-memory file.
run('runuser', '--user', 'crew-worker', '--', '/usr/bin/python3', '-c',
    'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); assert c.execute("SELECT value FROM sessions").fetchone()[0]==b"private\\x00session"; c.close()', str(sdk / 'session.sqlite'))
# Independently exercise the additional-consumer closure primitive against a
# real owned PID1 unit. These local records make no backup-authentication claim.
unit = 'crew-owned-target-consumer.service'
unit_path = Path('/etc/systemd/system') / unit
unit_path.write_text('[Service]\nUser=crew-worker\nExecStart=/bin/sleep 600\nKillMode=control-group\n'); unit_path.chmod(0o644)
run('/usr/bin/systemctl', 'daemon-reload')
guard_root = Path('/var/lib/crew/owned-consumer-guard'); guard_root.mkdir(mode=0o700)
manifest = json.loads((operation / 'raw/manifest.json').read_text())
record = {'version': 1, 'generation': manifest['generation'], 'sourceInstance': manifest['sourceInstance'],
    'configuration': {'additionalConsumers': [{'unit': unit, 'account': 'crew-worker'}]},
    'host': {'baseline': [{**restore.databases.host.unit_observation(unit), 'role': 'additional'}]}}
record_path = guard_root / 'consumers.json'; record_path.write_text(json.dumps(record)); record_path.chmod(0o600)
guard_manifest = {**manifest, 'artifacts': [{'kind': 'consumer-state', 'file': record_path.name}]}

def guard_refused():
    try: restore.source_consumers_closed(guard_root, guard_manifest, True)
    except ValueError: return
    raise AssertionError('Additional consumer guard accepted a live or foreign target')

run('/usr/bin/systemctl', 'start', unit)
try: guard_refused()
finally: run('/usr/bin/systemctl', 'stop', unit)
dropin = Path('/etc/systemd/system') / (unit + '.d'); dropin.mkdir(mode=0o755)
condition = dropin / 'crew-restore-inhibit.conf'
condition.write_bytes(b'[Unit]\nDescription=Preserve owned foreign sentinel\n'); condition.chmod(0o644)
guard_refused(); assert condition.read_bytes() == b'[Unit]\nDescription=Preserve owned foreign sentinel\n'
condition.unlink()  # Only this fixture's exact sentinel.
restore.source_consumers_closed(guard_root, guard_manifest, True)
condition_before = (condition.read_bytes(), condition.stat().st_ino)
restore.source_consumers_closed(guard_root, guard_manifest, True)
assert (condition.read_bytes(), condition.stat().st_ino) == condition_before
run('/usr/bin/systemctl', 'start', unit)
assert not restore.databases.host.assert_unit_closed(unit)['active']
run(deployment['runtime'] + '/node', deployment['release'] + '/tests/proof/ubuntu-systemd/restore-history.mts', request['operationId'])
history = json.loads((base / 'restore-history-evidence.json').read_text())
restore.databases.closed_target(deployment['installationId'])
assert json.loads(inhibit.read_text())['operationId'] == request['operationId']
(base / 'restore-target-evidence.json').write_text(json.dumps({'newTargetKernelAndMachine': True,
    'freshPostgresIdentityAndOuterVolume': True, 'actualAuthenticatedDecryptionAndMatchingDatabases': True,
    'actualCapturedStatePublishedAndWalOpenedByServiceUid': True, 'actualWorkspacePrivateBytesAndInnerInodePreserved': True,
    'wrongManifestAndForeignStatePreserved': True, 'lostStateMoveReplyAndInterruptedImageClaimRecovered': True,
    'completedRetryPreservedDirectoriesImageAndDatabaseOids': True, 'startupInhibitRetainedAndConsumersClosed': True,
    'sourceInstance': source['sourceInstance'], 'scope': 'closed_target_preparation', 'historyBinding': history,
    'authenticatedAdditionalConsumerState': True, 'additionalConsumerGuard': 'owned_unit_primitive', 'physicalSourceFencingAndActivation': 'not_exercised'}))
print(json.dumps({'prepared': True, 'scope': 'closed_target_preparation'}))
