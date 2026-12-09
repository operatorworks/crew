#!/usr/bin/env python3
"""Prepare or reopen a reserved workspace image on an existing data volume."""
import argparse
import fcntl
from functools import partial
import hashlib
import json
import os
import platform
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import traceback
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from service_inventory import installed_inventory, stopped_units


def command(*args, allowed=(0,), pass_fds=()):
    result = subprocess.run(args, capture_output=True, text=True, timeout=120, pass_fds=pass_fds,
        env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'})
    if result.returncode not in allowed:
        raise ValueError('Workspace filesystem command failed; retain private diagnostics')
    return result


def protected(path, directory=False):
    if not path.is_absolute() or path.resolve() != path:
        raise ValueError('Workspace storage requires real absolute paths')
    for parent in [*reversed(path.parents), path]:
        info = parent.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
            raise ValueError('Workspace storage requires protected Root ownership')
    info = path.stat()
    if directory and not stat.S_ISDIR(info.st_mode):
        raise ValueError('Workspace storage directory unavailable')
    if not directory and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
        raise ValueError('Workspace storage file must be regular and unlinked')
    return info


def read_plan(path):
    if protected(path).st_size > 16384:
        raise ValueError('Workspace filesystem plan too large')
    plan = json.loads(path.read_text())
    if set(plan) != {'version', 'installationId', 'volume', 'backing', 'poolPath', 'helper', 'reserveBytes'} or plan['version'] != 1:
        raise ValueError('Invalid workspace filesystem plan')
    if str(uuid.UUID(plan['installationId'])) != plan['installationId']:
        raise ValueError('Installation UUID must be canonical')
    deployment_path = Path('/var/lib/crew/deployment.json')
    protected(deployment_path)
    deployment = json.loads(deployment_path.read_text())
    if deployment.get('version') != 1 or deployment.get('installationId') != plan['installationId']:
        raise ValueError('Workspace storage must belong to the staged installation')
    if set(plan['volume']) != {'path', 'uuid'} or set(plan['backing']) != {'path', 'uuid', 'bytes', 'loopDevice'} or set(plan['helper']) != {'path', 'sha256'}:
        raise ValueError('Invalid workspace storage fields')
    for value in [plan['volume']['uuid'], plan['backing']['uuid']]:
        if str(uuid.UUID(value)) != value:
            raise ValueError('Storage UUID must be canonical')
    volume = Path(plan['volume']['path'])
    if not volume.is_absolute() or volume == Path('/') or volume.resolve() != volume:
        raise ValueError('Select an existing dedicated volume mount')
    if plan['backing']['path'] != str(volume / 'crew-workspaces.img') or plan['poolPath'] != '/var/lib/crew/workspaces':
        raise ValueError('Unexpected workspace image or mount path')
    if not re.fullmatch(r'/dev/loop(?:0|[1-9][0-9]{0,3})', plan['backing']['loopDevice']):
        raise ValueError('An explicit stable loop device is required')
    size, reserve = plan['backing']['bytes'], plan['reserveBytes']
    if type(size) is not int or size % 4096 or not 256 * 1024**2 <= size <= 1024**4 or type(reserve) is not int or reserve < 64 * 1024**2:
        raise ValueError('Invalid workspace or reserve capacity')
    helper = Path(plan['helper']['path'])
    info = protected(helper)
    if not info.st_mode & 0o111 or deployment.get('tools', {}).get('job-workspace') != plan['helper']['sha256'] or hashlib.sha256(helper.read_bytes()).hexdigest() != plan['helper']['sha256']:
        raise ValueError('Workspace helper differs from reviewed bytes')
    return plan


def mount_record(path):
    result = command('/usr/bin/findmnt', '--json', '--mountpoint', str(path),
        '--output', 'TARGET,SOURCE,FSTYPE,UUID,OPTIONS', allowed=(0, 1))
    if result.returncode == 1:
        return None
    entries = json.loads(result.stdout)['filesystems']
    if len(entries) != 1 or entries[0]['target'] != str(path):
        raise ValueError('Ambiguous workspace storage mount')
    return entries[0]


def write_record(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write((json.dumps(value, sort_keys=True) + '\n').encode())
            output.flush(); os.fsync(output.fileno()); temporary.chmod(0o600)
            temporary.replace(path)
            descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try: os.fsync(descriptor)
            finally: os.close(descriptor)
        finally:
            temporary.unlink(missing_ok=True)


def restore_receipt(path, plan):
    """Root-selected metadata from the authenticated, decrypted backup bundle.

    This binds restored bytes, never permission to activate an installation.
    Source fencing and backup authentication belong to the recovery operator.
    """
    if protected(path).st_size > 16384:
        raise ValueError('Workspace restore receipt too large')
    receipt = json.loads(path.read_text())
    if set(receipt) != {'version', 'installationId', 'generation', 'imageSha256', 'bytes', 'filesystemUuid'}:
        raise ValueError('Invalid workspace restore receipt')
    if (type(receipt['version']) is not int or receipt['version'] != 1 or receipt['installationId'] != plan['installationId']
            or str(uuid.UUID(receipt['generation'])) != receipt['generation']
            or receipt['filesystemUuid'] != plan['backing']['uuid']
            or type(receipt['bytes']) is not int or receipt['bytes'] != plan['backing']['bytes']
            or not isinstance(receipt['imageSha256'], str) or not re.fullmatch('[a-f0-9]{64}', receipt['imageSha256'])):
        raise ValueError('Workspace restore identity differs from the selected installation')
    return {'generation': receipt['generation'], 'imageSha256': receipt['imageSha256'],
            'receiptSha256': hashlib.sha256(json.dumps(receipt, sort_keys=True).encode()).hexdigest()}


def operate(plan, action, restoration=None):
    volume, backing, pool = Path(plan['volume']['path']), Path(plan['backing']['path']), Path(plan['poolPath'])
    protected(volume, True)
    descriptor = os.open(volume, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    # Mutation children retain the volume lock if this operator dies.
    run = partial(command, pass_fds=(descriptor,))
    pool_descriptor = None
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        mounted = mount_record(volume)
        if not mounted or mounted['fstype'] != 'ext4' or mounted['uuid'] != plan['volume']['uuid'] or 'rw' not in mounted['options'].split(','):
            raise ValueError('The selected writable ext4 data volume is not mounted')
        if os.stat(volume).st_dev == os.stat('/').st_dev:
            raise ValueError('Workspace backing must use the separate data volume')
        if action != 'inspect':
            run('/usr/sbin/modprobe', 'loop')
        if action != 'inspect':
            inventory = installed_inventory(json.loads(Path('/var/lib/crew/deployment.json').read_bytes()))
            for unit in stopped_units(inventory):
                result = run('/usr/bin/systemctl', 'show', unit,
                    '--property=ActiveState,MainPID,ControlPID,ControlGroup', allowed=(0, 1))
                values = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
                if values.get('ActiveState') not in ['inactive', 'failed'] or values.get('MainPID') != '0' or values.get('ControlPID') != '0':
                    raise ValueError('Stop every Crew writer and execution user manager before changing workspace storage')
                group = values.get('ControlGroup')
                if group:
                    events = Path('/sys/fs/cgroup') / group.lstrip('/') / 'cgroup.events'
                    if events.exists() and dict(line.split() for line in events.read_text().splitlines()).get('populated') != '0':
                        raise ValueError('A stopped Crew unit still has live descendants')
            execution_events = Path('/sys/fs/cgroup/user.slice/user-2001.slice/cgroup.events')
            if execution_events.exists() and dict(line.split() for line in execution_events.read_text().splitlines()).get('populated') != '0':
                raise ValueError('The execution account still has live descendants')
            if mount_record(pool):
                protected(pool, True)
                pool_descriptor = os.open(pool, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                fcntl.flock(pool_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        marker = volume / '.crew-workspace-storage.json'
        identity = {key: value for key, value in plan.items() if key != 'helper'}
        plan_digest = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        if marker.exists() or marker.is_symlink():
            protected(marker); saved = json.loads(marker.read_text())
            if saved.get('planDigest') != plan_digest or saved.get('phase') not in ['preparing', 'restoring', 'ready']:
                raise ValueError('Retained workspace storage differs; preserve it for inspection')
            if action == 'restore' and saved.get('restoredFrom') != restoration:
                raise ValueError('Another workspace restoration or preparation owns this image')
            if saved['phase'] == 'restoring' and action != 'restore':
                raise ValueError('Interrupted workspace restoration requires its original receipt')
        elif action == 'restore':
            info = protected(backing)
            if info.st_mode & 0o077 or info.st_size != plan['backing']['bytes'] or info.st_blocks * 512 < info.st_size:
                raise ValueError('Restored workspace image must be private and fully reserved')
            if mount_record(pool):
                raise ValueError('A restored workspace must begin with an empty unmounted target')
            attached = json.loads(run('/usr/sbin/losetup', '--json', '--list', '--output', 'NAME,BACK-FILE').stdout)['loopdevices']
            if any(entry['back-file'] == str(backing) or entry['name'] == plan['backing']['loopDevice'] for entry in attached):
                raise ValueError('Restored workspace image or loop is already in use')
            with backing.open('rb') as image:
                if hashlib.file_digest(image, 'sha256').hexdigest() != restoration['imageSha256']:
                    raise ValueError('Restored workspace bytes differ from the selected backup')
                os.fsync(image.fileno())
            signature = run('/usr/sbin/blkid', '-p', '-o', 'export', str(backing))
            values = dict(line.split('=', 1) for line in signature.stdout.splitlines() if '=' in line)
            if values.get('TYPE') != 'ext4' or values.get('UUID') != plan['backing']['uuid']:
                raise ValueError('Restored workspace filesystem differs; never format it')
            saved = {'phase': 'restoring', 'planDigest': plan_digest, 'inode': info.st_ino,
                     'device': info.st_dev, 'restoredFrom': restoration}
            write_record(marker, saved)
        elif action == 'prepare':
            if backing.exists() or backing.is_symlink():
                raise ValueError('Refusing an unrecorded workspace image')
            free = os.statvfs(volume)
            if free.f_bavail * free.f_frsize < plan['backing']['bytes'] + plan['reserveBytes']:
                raise ValueError('Insufficient data-volume capacity; no image was created')
            with backing.open('xb') as image:
                backing.chmod(0o600); image.flush(); os.fsync(image.fileno())
            info = backing.stat()
            saved = {'phase': 'preparing', 'planDigest': plan_digest, 'inode': info.st_ino, 'device': info.st_dev}
            write_record(marker, saved)
        else:
            raise ValueError('Workspace storage has not been prepared')
        info = protected(backing)
        if info.st_mode & 0o077:
            raise ValueError('Workspace image must be private to Root')
        if action == 'restore' and (info.st_ino != saved['inode'] or info.st_dev != saved['device']):
            raise ValueError('Workspace restoration requires its original owned image')
        if saved['phase'] == 'preparing':
            if action != 'prepare' or info.st_ino != saved['inode'] or info.st_dev != saved['device']:
                raise ValueError('Interrupted workspace preparation requires its original owned image')
            run('/usr/bin/fallocate', '-l', str(plan['backing']['bytes']), str(backing))
            signature = run('/usr/sbin/blkid', '-p', '-o', 'export', str(backing), allowed=(0, 2))
            if signature.returncode == 2:
                run('/usr/sbin/mkfs.ext4', '-q', '-U', plan['backing']['uuid'], '-O', 'project,quota',
                    '-E', 'quotatype=prjquota,nodiscard', str(backing))
            else:
                values = dict(line.split('=', 1) for line in signature.stdout.splitlines() if '=' in line)
                if values.get('TYPE') != 'ext4' or values.get('UUID') != plan['backing']['uuid']:
                    raise ValueError('Interrupted image has an unexpected filesystem; never reformat it')
        if backing.stat().st_size != plan['backing']['bytes']:
            raise ValueError('Workspace backing size changed')
        loop = plan['backing']['loopDevice']
        attached = run('/usr/sbin/losetup', '--json', '--list', '--output', 'NAME,BACK-FILE').stdout
        entries = json.loads(attached)['loopdevices']
        current = [entry for entry in entries if entry['name'] == loop]
        aliases = [entry for entry in entries if entry['back-file'] == str(backing)]
        if current and (len(current) != 1 or current[0]['back-file'] != str(backing)) or len(aliases) > 1 or aliases and aliases[0]['name'] != loop:
            raise ValueError('Workspace loop device or image is already used elsewhere')
        if action == 'unmount':
            signature = run('/usr/sbin/blkid', '-p', '-s', 'UUID', '-o', 'value', str(backing)).stdout.strip()
            if signature != plan['backing']['uuid']:
                raise ValueError('Workspace filesystem UUID changed')
            mounted = mount_record(pool)
            references = run('/usr/bin/findmnt', '--json', '--list', '--source', loop, '--output', 'TARGET', allowed=(0, 1))
            targets = [entry['target'] for entry in json.loads(references.stdout)['filesystems']] if references.returncode == 0 else []
            if targets != ([str(pool)] if mounted else []):
                raise ValueError('Workspace loop has an unexpected mount reference')
            if mounted:
                if not current or mounted['source'] != loop or mounted['fstype'] != 'ext4' or mounted['uuid'] != signature:
                    raise ValueError('Refusing to unmount an unexpected filesystem')
                device = str(pool.stat().st_dev)
                run(plan['helper']['path'], 'inspect', str(pool), device)
                run(plan['helper']['path'], 'backing', str(pool), device, str(backing), loop, str(plan['backing']['bytes']))
                run('/bin/sync', '-f', str(pool))
                # Our own directory FD would keep the mount busy. The data
                # volume lock continues to exclude other storage helpers.
                if pool_descriptor is not None:
                    os.close(pool_descriptor); pool_descriptor = None
                run('/bin/umount', str(pool))
            references = run('/usr/bin/findmnt', '--json', '--source', loop, '--output', 'TARGET', allowed=(0, 1))
            if mount_record(pool) or references.returncode == 0:
                raise ValueError('Workspace loop still has mounted references')
            if current:
                run('/usr/sbin/losetup', '--detach', loop)
            remaining = json.loads(run('/usr/sbin/losetup', '--json', '--list', '--output', 'NAME,BACK-FILE').stdout)['loopdevices']
            if any(entry['name'] == loop or entry['back-file'] == str(backing) for entry in remaining):
                raise ValueError('Workspace loop remains attached; do not capture it')
            with backing.open('rb') as image:
                os.fsync(image.fileno())
            return {'workspaceFilesystem': 'unmounted', 'installationId': plan['installationId'],
                'backing': plan['backing'], 'uuid': signature, 'jobAdmission': 'not_enabled'}
        if not current:
            if action == 'inspect':
                raise ValueError('Workspace image is not attached')
            run('/usr/sbin/losetup', loop, str(backing))
        queue = Path('/sys/block') / Path(loop).name / 'queue/discard_max_bytes'
        if action != 'inspect': queue.write_text('0\n')
        if queue.read_text().strip() != '0':
            raise ValueError('Workspace discard must be disabled')
        actual_uuid = run('/usr/sbin/blkid', '-p', '-s', 'UUID', '-o', 'value', loop).stdout.strip()
        if actual_uuid != plan['backing']['uuid']:
            raise ValueError('Workspace filesystem UUID changed')
        mounted = mount_record(pool)
        if not mounted:
            if action == 'inspect':
                raise ValueError('Workspace filesystem is not mounted')
            protected(pool.parent, True)
            pool.mkdir(mode=0o711, exist_ok=True); protected(pool, True)
            if any(pool.iterdir()):
                raise ValueError('Refusing to cover an occupied workspace mount directory')
            run('/bin/mount', '-t', 'ext4', '-o', 'nodev,nosuid,prjquota', loop, str(pool))
            pool.chmod(0o711)
        device = str(pool.stat().st_dev)
        helper = plan['helper']['path']
        observation = json.loads(run(helper, 'inspect', str(pool), device).stdout)
        allocation = json.loads(run(helper, 'backing', str(pool), device, str(backing), loop, str(plan['backing']['bytes'])).stdout)
        free = os.statvfs(volume)
        if free.f_bavail * free.f_frsize < plan['reserveBytes']:
            raise ValueError('Data volume no longer has its required service reserve')
        if saved['phase'] != 'ready':
            retained = {key: saved[key] for key in ['restoredFrom', 'inode', 'device']} if 'restoredFrom' in saved else {}
            write_record(marker, {'phase': 'ready', 'planDigest': plan_digest, **retained})
        return {'workspaceFilesystem': 'qualified', 'installationId': plan['installationId'],
            'pool': {'path': str(pool), 'device': device, 'uuid': actual_uuid}, 'backing': plan['backing'],
            'observation': observation, 'allocation': allocation, 'jobAdmission': 'not_enabled'}
    finally:
        if pool_descriptor is not None:
            os.close(pool_descriptor)
        os.close(descriptor)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['prepare', 'mount', 'inspect', 'restore', 'unmount'])
    parser.add_argument('--plan', required=True, type=Path)
    parser.add_argument('--restore-receipt', type=Path, help='Root-selected metadata from an authenticated decrypted generation')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    if os.getuid() != 0 or os.geteuid() != 0 or (args.action != 'inspect' and not args.apply):
        raise ValueError('Root and explicit --apply are required for storage changes')
    release = platform.freedesktop_os_release()
    if release.get('VERSION_ID') != '24.04' or release.get('ID') != 'ubuntu':
        raise ValueError('The reference storage installer requires Ubuntu 24.04')
    if (args.action == 'restore') != (args.restore_receipt is not None):
        raise ValueError('Workspace restore requires exactly one protected receipt')
    plan = read_plan(args.plan)
    restoration = restore_receipt(args.restore_receipt, plan) if args.restore_receipt else None
    print(json.dumps(operate(plan, args.action, restoration), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        diagnostic = traceback.format_exc(limit=8)
        try:
            logs = Path('/var/lib/crew/install-logs'); protected(logs, True)
            with tempfile.NamedTemporaryFile(dir=logs, prefix='workspace-storage-', suffix='.log', mode='w', delete=False) as output:
                output.write(diagnostic[-16384:])
                output.flush(); os.fsync(output.fileno())
        except Exception:
            pass
        raise SystemExit('Workspace storage refused; keep writers stopped and inspect the private installation state.')
