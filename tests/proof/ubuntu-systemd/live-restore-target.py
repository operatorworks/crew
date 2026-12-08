"""Restore an actual live Source generation on a genuinely fresh, held target."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import uuid

base = Path('/opt/crew-owned-proof')
source = json.loads((base / 'restore-transfer.json').read_text()); assert source['kind'] == 'live'
deployment = json.loads(Path('/var/lib/crew/deployment.json').read_text())
spec = importlib.util.spec_from_file_location('owned_live_target', Path(deployment['release']) / 'deploy/vm/restore-target.py')
restore = importlib.util.module_from_spec(spec); spec.loader.exec_module(restore)
assert os.getuid() == os.geteuid() == 0
assert Path('/proc/sys/kernel/random/boot_id').read_text().strip() != source['bootId']
assert Path('/etc/machine-id').read_text().strip() != source['machineId']
for path in [base / 'identity', base / 'restore-transfer.json']: path.chmod(0o600)
log = base / 'live-restore-target.private.log'


def command(*args):
    with log.open('ab') as output:
        result = subprocess.run(args, stdout=output, stderr=output, timeout=180)
    assert result.returncode == 0, 'Inspect owned live target diagnostic'


def sql(database, statement):
    return subprocess.check_output(['/usr/lib/postgresql/16/bin/psql', '-X', '-At', '--set=ON_ERROR_STOP=1',
        '--dbname=' + database, '--command=' + statement]).decode().strip()


command('/usr/bin/python3', deployment['release'] + '/deploy/vm/accounts.py', '--root', '/', '--apply')
command('pg_dropcluster', '--stop', '16', 'main'); command('pg_createcluster', '16', 'main')
with Path('/etc/postgresql/16/main/postgresql.conf').open('a') as output:
    output.write("\nlisten_addresses = ''\n"); output.flush(); os.fsync(output.fileno())
command('pg_ctlcluster', '16', 'main', 'start')
command('runuser', '--user', 'postgres', '--', '/usr/lib/postgresql/16/bin/psql', '-X', '--set=ON_ERROR_STOP=1',
    '--command=CREATE ROLE root SUPERUSER LOGIN; CREATE ROLE crew_live_app LOGIN; CREATE ROLE crew_temporal LOGIN;')
identity = sql('postgres', 'SELECT system_identifier FROM pg_control_system()')
assert identity != source['postgres']['systemIdentifier']
volume = Path('/srv/crew-data'); volume.mkdir(mode=0o755)
outer = base / 'live-target-data.img'; volume_uuid = str(uuid.uuid4())
command('fallocate', '-l', str(1024**3), str(outer)); outer.chmod(0o600)
command('mkfs.ext4', '-q', '-U', volume_uuid, '-E', 'nodiscard', str(outer))
command('modprobe', 'loop'); command('losetup', '/dev/loop7', str(outer)); command('mount', '-t', 'ext4', '/dev/loop7', str(volume))
plan = json.loads((base / 'source-workspace-plan.json').read_text()); assert plan['volume']['uuid'] != volume_uuid
plan['volume']['uuid'] = volume_uuid
plan_path = Path('/etc/crew/public/workspace-filesystem.json'); plan_path.write_text(json.dumps(plan)); plan_path.chmod(0o644)
request = {'version': 1, 'operationId': str(uuid.uuid4()), 'bundleDirectory': str(base / 'restore-bundle'),
    'verificationKey': str(base / 'verification.pem'), 'identity': str(base / 'identity'), 'manifestSha256': source['manifestSha256'],
    'postgres': {**{key: source['postgres'][key] for key in ('socketDirectory', 'port', 'binaryDirectory')}, 'systemIdentifier': identity},
    'owners': {'application': 'crew_live_app', 'temporal': 'crew_temporal'}, 'workspacePlan': str(plan_path), 'historyRoots': ['broker', 'runtime'],
    'limits': {**source['limits'], 'workspaceBytes': source['workspace']['bytes'], 'sqlBytes': 64 * 1024**2, 'reserveBytes': 64 * 1024**2}}
request_path = base / 'restore-request.json'; request_path.write_text(json.dumps(request)); request_path.chmod(0o600)
result = restore.prepare(request_path)
assert result == {'status': 'held', 'operationId': request['operationId'], 'generation': source['generation'], 'prepared': True}
operation = Path('/var/lib/crew/restore') / request['operationId']
manifest = json.loads((operation / 'raw/manifest.json').read_text()); assert manifest['inventory'] == source['expectedInventory']
assert sql(source['postgres']['application'], 'SELECT phase FROM birbcrew_ts.recovery_control') == 'frozen'
assert sql(source['postgres']['application'], 'SELECT phase FROM birbcrew_ts.installation_maintenance') == 'held'
jobs = json.loads(sql(source['postgres']['application'], "SELECT json_agg(json_build_object('jobId',job_id,'desired',state->>'desired') ORDER BY job_id) FROM birbcrew_ts.coding_jobs"))
expected = sorted([{'jobId': item['jobId'], 'desired': 'paused' if item['kind'] == 'paused' else 'running'} for item in source['jobs']], key=lambda item: item['jobId'])
assert jobs == expected, 'Restore must retain captured owner state, not current Source Stop state'
floors = json.loads(sql(source['postgres']['application'], 'SELECT birbcrew_ts.recovery_sql_authority_floors()'))
assert sorted(item['jobId'] for item in floors) == sorted(item['jobId'] for item in source['jobs'])
for item in source['jobs']:
    directory = Path(manifest['logicalNativeRoot']) / item['jobId']
    assert directory.is_dir() and list(directory.glob('*.json')), 'Actual captured Native journal missing'
    assert directory.stat().st_uid == 2002
restore.databases.closed_target(deployment['installationId'])
assert json.loads(Path('/var/lib/crew/backup-capture/inhibit').read_text())['operationId'] == request['operationId']
(base / 'live-target-prepared.json').write_text(json.dumps({'operationId': request['operationId'], 'generation': source['generation'],
    'actualLiveSourceCapture': True, 'actualCapturedNativeJournals': True, 'capturedOwnerStatePreserved': True,
    'postRpoSourceJobAbsent': True, 'authorityFloors': floors, 'held': True}))
print(json.dumps({'liveTargetPrepared': True, 'operationId': request['operationId'], 'held': True}))
