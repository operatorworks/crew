#!/usr/bin/env python3
"""Actual storage lifecycle, restricted to an owned ephemeral CI VM."""
import hashlib
import importlib.util
import json
import os
import platform
from pathlib import Path
import shutil
import subprocess
import uuid

# Host-safety guard. Accept only an owned, ephemeral Ubuntu 24.04 CI host: a
# GitHub-hosted runner, or a self-hosted runner whose image marks it disposable
# (CREW_EPHEMERAL_RUNNER=1). Anything else, including a developer machine, is refused.
runner_environment = os.environ.get('RUNNER_ENVIRONMENT')
owned_ephemeral_host = runner_environment == 'github-hosted' or (
    runner_environment == 'self-hosted' and os.environ.get('CREW_EPHEMERAL_RUNNER') == '1')
if not (os.getuid() == 0 and os.environ.get('CREW_EPHEMERAL_VM_INSTALL') == '1'
        and os.environ.get('GITHUB_ACTIONS') == 'true' and owned_ephemeral_host
        and os.environ.get('ImageOS') == 'ubuntu24'):
    raise SystemExit(
        'Workspace storage fixture requires an owned ephemeral Ubuntu 24.04 CI host: a GitHub-hosted '
        'runner, or a self-hosted runner with CREW_EPHEMERAL_RUNNER=1 (got RUNNER_ENVIRONMENT={}, '
        'CREW_EPHEMERAL_RUNNER={}, ImageOS={})'.format(
            runner_environment or 'unset', os.environ.get('CREW_EPHEMERAL_RUNNER') or 'unset',
            os.environ.get('ImageOS') or 'unset'))
assert platform.freedesktop_os_release()['ID'] == 'ubuntu' and platform.freedesktop_os_release()['VERSION_ID'] == '24.04'
runner = Path(os.environ['RUNNER_TEMP'])
fixture = runner / 'crew-install-fixture'
assert runner.is_dir() and not runner.is_symlink() and fixture.is_dir()
base, volume, pool = Path('/var/lib/crew-storage-proof'), Path('/srv/crew-data'), Path('/var/lib/crew/workspaces')
assert not base.exists() and not volume.exists() and not pool.exists()
spec = importlib.util.spec_from_file_location('workspace_filesystem', 'deploy/vm/workspace-filesystem.py')
storage = importlib.util.module_from_spec(spec); spec.loader.exec_module(storage)
command = storage.command
manifest = json.loads((fixture / 'var/lib/crew/deployment.json').read_text())
helper_source = fixture / manifest['runtime'].lstrip('/') / 'job-workspace'
assert hashlib.sha256(helper_source.read_bytes()).hexdigest() == manifest['tools']['job-workspace']
base.mkdir(mode=0o700); volume.mkdir(mode=0o755)
helper = base / 'job-workspace'; shutil.copyfile(helper_source, helper); helper.chmod(0o555)
outer = base / 'volume.img'
outer_loop = inner_loop = None
plan_file = base / 'plan.json'
script = str(Path('deploy/vm/workspace-filesystem.py').absolute())


def invoke(action='prepare', plan=None, success=True):
    plan_file.write_text(json.dumps(plan or configuration)); plan_file.chmod(0o600)
    result = subprocess.run(['/usr/bin/python3', script, action, '--plan', str(plan_file),
        *([] if action == 'inspect' else ['--apply'])], capture_output=True, text=True, timeout=150,
        env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'})
    if success:
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)
    assert result.returncode != 0 and result.stdout == ''
    assert result.stderr == 'Workspace storage refused; keep writers stopped and inspect the private installation state.\n'


def image_attached(loop, image):
    entries = json.loads(command('/usr/sbin/losetup', '--json', '--list', '--output', 'NAME,BACK-FILE').stdout)['loopdevices']
    return any(item['name'] == loop and item['back-file'] == str(image) for item in entries)


try:
    command('/usr/bin/fallocate', '-l', str(1024**3), str(outer)); outer.chmod(0o600)
    volume_uuid = str(uuid.uuid4())
    command('/usr/sbin/mkfs.ext4', '-q', '-U', volume_uuid, '-E', 'nodiscard', str(outer))
    outer_loop = command('/usr/sbin/losetup', '--find', '--show', str(outer)).stdout.strip()
    command('/bin/mount', '-t', 'ext4', outer_loop, str(volume))
    inner_loop = command('/usr/sbin/losetup', '--find').stdout.strip()
    configuration = {'version': 1, 'installationId': manifest['installationId'],
        'volume': {'path': str(volume), 'uuid': volume_uuid},
        'backing': {'path': str(volume / 'crew-workspaces.img'), 'uuid': str(uuid.uuid4()),
            'bytes': 256 * 1024**2, 'loopDevice': inner_loop},
        'poolPath': str(pool), 'helper': {'path': str(helper), 'sha256': manifest['tools']['job-workspace']},
        'reserveBytes': 64 * 1024**2}
    backing = Path(configuration['backing']['path'])
    oversized = {**configuration, 'backing': {**configuration['backing'], 'bytes': 2 * 1024**3}}
    invoke(plan=oversized, success=False); assert not backing.exists()
    backing.write_bytes(b'Unrecorded bytes must survive'); backing.chmod(0o600)
    invoke(success=False); assert backing.read_bytes() == b'Unrecorded bytes must survive'; backing.unlink()
    first = invoke(); private = pool / 'private-uncommitted'
    private.write_bytes(b'Private uncommitted work survives storage reopen\n'); private.chmod(0o600)
    retained = (private.read_bytes(), private.stat().st_ino, backing.stat().st_ino)
    second = invoke()
    for key in ['pool', 'backing', 'allocation']:
        assert first[key] == second[key]
    assert (private.read_bytes(), private.stat().st_ino, backing.stat().st_ino) == retained
    invoke('inspect')
    replacement = base / 'job-workspace-replacement'
    shutil.copyfile(helper, replacement); replacement.chmod(0o555)
    updated_program = {**configuration, 'helper': {**configuration['helper'], 'path': str(replacement)}}
    invoke(plan=updated_program)
    assert (private.read_bytes(), private.stat().st_ino, backing.stat().st_ino) == retained
    wrong_volume = {**configuration, 'volume': {**configuration['volume'], 'uuid': str(uuid.uuid4())}}
    invoke(plan=wrong_volume, success=False)
    changed_helper = {**configuration, 'helper': {**configuration['helper'], 'sha256': '0' * 64}}
    invoke(plan=changed_helper, success=False)
    alias = base / 'mount-alias'; alias.mkdir()
    command('/bin/mount', '--bind', str(pool), str(alias))
    try:
        invoke('unmount', success=False)
        assert storage.mount_record(pool) and storage.mount_record(alias)
    finally:
        command('/bin/umount', str(alias)); alias.rmdir()
    closed = invoke('unmount')
    assert closed['workspaceFilesystem'] == 'unmounted'
    assert not storage.mount_record(pool) and not image_attached(inner_loop, backing)
    assert invoke('unmount') == closed
    occupied = base / 'occupied.img'; command('/usr/bin/fallocate', '-l', str(64 * 1024**2), str(occupied))
    command('/usr/sbin/losetup', inner_loop, str(occupied))
    try:
        invoke('mount', success=False); invoke('unmount', success=False); assert image_attached(inner_loop, occupied)
    finally:
        command('/usr/sbin/losetup', '-d', inner_loop)
    reopened = invoke('mount')
    for key in ['pool', 'backing', 'allocation']:
        assert reopened[key] == first[key]
    assert (private.read_bytes(), private.stat().st_ino, backing.stat().st_ino) == retained
    # A real transient service demonstrates refusal while a writer is active.
    assert command('/usr/bin/systemctl', 'show', 'crew-coding.service', '--property=LoadState').stdout.strip() == 'LoadState=not-found'
    command('/usr/bin/systemd-run', '--unit=crew-coding.service', '--property=Type=exec', '/bin/sleep', '120')
    try:
        invoke(success=False); invoke('unmount', success=False); invoke('inspect')
    finally:
        command('/usr/bin/systemctl', 'stop', 'crew-coding.service')
    assert (private.read_bytes(), private.stat().st_ino, backing.stat().st_ino) == retained
    command('/bin/sync')
    # Reopening must detect a sparse backing rather than silently repairing it.
    command('/usr/bin/fallocate', '--punch-hole', '--keep-size', '--offset', str(128 * 1024**2), '--length', '4096', str(backing))
    sparse_blocks = backing.stat().st_blocks
    invoke('inspect', success=False); invoke(success=False); invoke('unmount', success=False)
    assert storage.mount_record(pool) and image_attached(inner_loop, backing)
    assert backing.stat().st_blocks == sparse_blocks and private.read_bytes() == retained[0]
    evidence = {'actualWorkspacePreparationTwice': True, 'actualUnmountAndReopen': True,
        'productionUnmountTwice': True, 'unexpectedMountAliasPreserved': True,
        'sameFilesystemDeviceAndPrivateBytes': True, 'kernelQuotaAndFullAllocationReadback': True,
        'insufficientCapacityCreatedNothing': True, 'unrecordedImagePreserved': True,
        'occupiedLoopPreserved': True, 'changedVolumeAndHelperRefused': True,
        'reviewedHelperPathUpdatePreservesWorkspace': True,
        'activeWriterRefused': True, 'sparseBackingRefusedWithoutRepair': True,
        'jobAdmission': 'not_enabled', 'completeVmRestore': 'not_exercised'}
finally:
    mounted = storage.mount_record(pool)
    if mounted:
        assert mounted['source'] == inner_loop
        command('/bin/umount', str(pool))
    if inner_loop and image_attached(inner_loop, volume / 'crew-workspaces.img'):
        command('/usr/sbin/losetup', '-d', inner_loop)
    mounted = storage.mount_record(volume)
    if mounted:
        assert mounted['source'] == outer_loop
        command('/bin/umount', str(volume))
    if outer_loop and image_attached(outer_loop, outer):
        command('/usr/sbin/losetup', '-d', outer_loop)
    outer.unlink(missing_ok=True)
    if pool.exists(): pool.rmdir()
    volume.rmdir()
evidence['ownedMountsAndLoopsReaped'] = True
(runner / 'crew-workspace-storage.json').write_text(json.dumps(evidence, sort_keys=True) + '\n')
print(json.dumps(evidence, sort_keys=True))
