"""Exercise the production preparer only inside the owned Ubuntu guest."""
import hashlib
import json
from pathlib import Path
import subprocess
import uuid


def run(*command):
    return subprocess.check_output(command, text=True)


assert run('cat', '/proc/1/comm').strip() == 'systemd'
deployment = json.loads(Path('/var/lib/crew/deployment.json').read_text())
base = Path('/opt/crew-owned-proof')
volume = Path('/srv/crew-data')
volume.mkdir(mode=0o755)
outer = base / 'data.img'
run('fallocate', '-l', str(1024**3), str(outer))
outer.chmod(0o600)
volume_id = str(uuid.uuid4())
run('mkfs.ext4', '-q', '-U', volume_id, '-E', 'nodiscard', str(outer))
run('modprobe', 'loop')
run('losetup', '/dev/loop7', str(outer))
run('mount', '-t', 'ext4', '/dev/loop7', str(volume))
configuration = {'version': 1, 'installationId': deployment['installationId'],
                 'volume': {'path': str(volume), 'uuid': volume_id},
                 'backing': {'path': str(volume / 'crew-workspaces.img'), 'uuid': str(uuid.uuid4()),
                             'bytes': 256 * 1024**2, 'loopDevice': '/dev/loop0'},
                 'poolPath': '/var/lib/crew/workspaces', 'reserveBytes': 64 * 1024**2,
                 'helper': {'path': deployment['runtime'] + '/job-workspace',
                            'sha256': deployment['tools']['job-workspace']}}
plan = Path('/etc/crew/public/workspace-filesystem.json')
plan.write_text(json.dumps(configuration))
plan.chmod(0o644)


def prepare(action='prepare'):
    return json.loads(run('python3', str(base / 'workspace-filesystem.py'), action,
                          '--plan', str(plan), '--apply'))


first = prepare()
private = Path(configuration['poolPath']) / 'uncommitted-private'
private.write_text(str(uuid.uuid4()))
private.chmod(0o600)
expected = (private.read_bytes(), private.stat().st_ino)
second = prepare()
for key in ['pool', 'backing', 'allocation']:
    assert first[key] == second[key]
run('umount', configuration['poolPath'])
run('losetup', '-d', '/dev/loop0')
prepare('mount')
assert (private.read_bytes(), private.stat().st_ino) == expected
prepare('inspect')
Path('/opt/crew-owned-proof/storage-evidence.json').write_text(json.dumps({
    'productionPrepareTwice': True, 'unmountReopenPreservedPrivateBytesAndInode': True,
    'privateSha256': hashlib.sha256(expected[0]).hexdigest(),
    'poolDevice': private.stat().st_dev, 'loopDevice': '/dev/loop0',
    'rootDevice': Path('/').stat().st_dev, 'dataDevice': volume.stat().st_dev}))
