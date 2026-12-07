"""Raw filesystem adoption primitive, without SQL import or source fencing."""
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import uuid


def run(*command):
    return subprocess.check_output(command, text=True)


base = Path('/opt/crew-owned-proof')
plan_path = Path('/etc/crew/public/workspace-filesystem.json')
plan = json.loads(plan_path.read_text())
backing = Path(plan['backing']['path'])
volume = Path(plan['volume']['path'])
pool = Path(plan['poolPath'])
private = pool / 'uncommitted-private'
expected = (private.read_bytes(), private.stat().st_ino)
source_backing_inode = backing.stat().st_ino
closed = json.loads(run('python3', str(base / 'workspace-filesystem.py'), 'unmount', '--plan', str(plan_path), '--apply'))
assert closed['workspaceFilesystem'] == 'unmounted'
saved_image = base / 'saved-workspaces.img'
run('cp', '--reflink=never', '--sparse=never', str(backing), str(saved_image))
with saved_image.open('rb') as image:
    image_digest = hashlib.file_digest(image, 'sha256').hexdigest()
run('umount', str(volume))
run('losetup', '-d', '/dev/loop7')
outer = base / 'restored-data.img'
run('fallocate', '-l', str(1024**3), str(outer))
outer.chmod(0o600)
target_uuid = str(uuid.uuid4())
assert target_uuid != plan['volume']['uuid']
run('mkfs.ext4', '-q', '-U', target_uuid, '-E', 'nodiscard', str(outer))
run('losetup', '/dev/loop7', str(outer))
run('mount', '-t', 'ext4', '/dev/loop7', str(volume))
# Force a different backing inode even if both fresh outer filesystems happen
# to allocate their first ordinary file at the same inode number.
(volume / '.owned-restore-target').write_text('owned fixture')
run('cp', '--reflink=never', '--sparse=never', str(saved_image), str(backing))
backing.chmod(0o600)
assert backing.stat().st_ino != source_backing_inode
plan['volume']['uuid'] = target_uuid
plan_path.write_text(json.dumps(plan))
receipt = {'version': 1, 'installationId': plan['installationId'], 'generation': str(uuid.uuid4()),
           'imageSha256': image_digest, 'bytes': plan['backing']['bytes'], 'filesystemUuid': plan['backing']['uuid']}
receipt_path = base / 'restore-receipt.json'
marker = volume / '.crew-workspace-storage.json'


def invoke(value, success):
    receipt_path.write_text(json.dumps(value))
    receipt_path.chmod(0o600)
    result = subprocess.run(['python3', str(base / 'workspace-filesystem.py'), 'restore',
                             '--plan', str(plan_path), '--restore-receipt', str(receipt_path), '--apply'],
                            capture_output=True, text=True)
    if success:
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)
    assert result.returncode != 0 and not result.stdout


for invalid in [{**receipt, 'installationId': str(uuid.uuid4())},
                {**receipt, 'filesystemUuid': str(uuid.uuid4())}, {**receipt, 'imageSha256': '0' * 64}]:
    invoke(invalid, False)
    assert not marker.exists()
    with backing.open('rb') as image:
        assert hashlib.file_digest(image, 'sha256').hexdigest() == image_digest
# A logical copy with intact zero bytes can still lack the reserved capacity.
# Refuse it without repairing the hole or claiming the image.
offset = None
with backing.open('rb') as image:
    for candidate in range(192 * 1024**2, 240 * 1024**2, 4096):
        image.seek(candidate)
        if image.read(4096) == bytes(4096):
            offset = candidate
            break
assert offset is not None
run('fallocate', '--punch-hole', '--keep-size', '--offset', str(offset), '--length', '4096', str(backing))
with backing.open('rb') as image:
    assert hashlib.file_digest(image, 'sha256').hexdigest() == image_digest
invoke(receipt, False)
assert not marker.exists()
assert backing.stat().st_blocks * 512 < backing.stat().st_size
run('cp', '--reflink=never', '--sparse=never', str(saved_image), str(backing))
# Interrupt after the durable restoration intent, before attaching the loop.
# Ordinary preparation and a different receipt must not take over that intent.
receipt_path.write_text(json.dumps(receipt))
spec = importlib.util.spec_from_file_location('owned_workspace_restore', base / 'workspace-filesystem.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
original_command = module.command


def interrupted(*arguments, **options):
    if arguments[:2] == ('/usr/sbin/losetup', plan['backing']['loopDevice']):
        raise RuntimeError('owned interruption before loop attachment')
    return original_command(*arguments, **options)


module.command = interrupted
try:
    module.operate(plan, 'restore', module.restore_receipt(receipt_path, plan))
    raise AssertionError('Owned interruption did not occur')
except RuntimeError as error:
    assert str(error) == 'owned interruption before loop attachment'
assert json.loads(marker.read_text())['phase'] == 'restoring'
invoke({**receipt, 'generation': str(uuid.uuid4())}, False)
refused_prepare = subprocess.run(['python3', str(base / 'workspace-filesystem.py'), 'prepare',
                                  '--plan', str(plan_path), '--apply'], capture_output=True)
assert refused_prepare.returncode != 0
first = invoke(receipt, True)
assert (private.read_bytes(), private.stat().st_ino) == expected
assert json.loads(marker.read_text())['restoredFrom']['imageSha256'] == image_digest
second = invoke(receipt, True)
for key in ['pool', 'backing', 'allocation']:
    assert first[key] == second[key]
invoke({**receipt, 'generation': str(uuid.uuid4())}, False)
assert (private.read_bytes(), private.stat().st_ino) == expected
# Normal startup can reopen the explicitly adopted image without its receipt.
run('python3', str(base / 'workspace-filesystem.py'), 'inspect', '--plan', str(plan_path))
evidence_path = base / 'storage-evidence.json'
evidence = json.loads(evidence_path.read_text())
evidence.update(rawRestoreOnDifferentVolumeUuid=True, restoredBackingInodeChanged=True,
                restoredPrivateBytesAndInodePreserved=True, invalidReceiptsPreservedUnclaimedBytes=True,
                sparseRestoredImageRefusedWithoutRepair=True, interruptedRestorationResumed=True,
                ordinaryPreparationRefusedDuringRestore=True, sameReceiptReplay=True, changedGenerationRefused=True)
evidence_path.write_text(json.dumps(evidence))
