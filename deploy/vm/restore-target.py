#!/usr/bin/env python3
"""Prepare matching files and databases on a stopped reference target.

No source fencing, external ownership transfer, service startup or activation is
performed here. The durable restore inhibit remains in place on every outcome.
"""
import argparse
from collections import Counter
import fcntl
import hashlib
import importlib.util
import os
from pathlib import Path
import pwd
import re
import stat
import sys
import tempfile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))


def sibling(name):
    spec = importlib.util.spec_from_file_location('crew_target_' + name.replace('-', '_'), Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module


databases, staging, workspace, crypto = [sibling(name) for name in ('restore-databases', 'restore-files', 'workspace-filesystem', 'backup-crypto')]
files, require, root_json = databases.files, databases.require, databases.root_json
MIB = 1024 ** 2


def sync(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)


def private_directory(path):
    files.protected(path.parent, directory=True)
    path.mkdir(mode=0o700, exist_ok=True)
    require(stat.S_IMODE(files.protected(path, directory=True, private=True).st_mode) == 0o700)


def immutable(path, value):
    if path.exists() or path.is_symlink():
        require(root_json(path, 64 * MIB) == value, 'Restore operation record differs')
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.record-') as stream:
        stream.write(files.canonical(value)); stream.flush(); os.fsync(stream.fileno())
        os.link(stream.name, path); sync(path.parent)


def digest(path):
    with files.read_file(path) as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def source_consumers_closed(raw, manifest, install_guard=False):
    artifacts = [entry for entry in manifest['artifacts'] if entry['kind'] == 'consumer-state']
    if not artifacts:
        return
    require(len(artifacts) == 1)
    source = root_json(raw / artifacts[0]['file'], 16 * MIB)
    require(source['version'] == 1 and source['generation'] == manifest['generation']
            and source['sourceInstance'] == manifest['sourceInstance'])
    extras = source['configuration']['additionalConsumers']
    require(type(extras) is list and len(extras) <= 128)
    seen = set()
    for extra in extras:
        files.fields(extra, 'unit account')
        unit, account = extra['unit'], extra['account']
        require(type(unit) is str and re.fullmatch(r'[A-Za-z0-9@_.-]{1,200}\.service', unit) and unit not in seen)
        require(type(account) is str and re.fullmatch('[a-z_][a-z0-9_-]{0,63}', account))
        seen.add(unit)
        baseline = [entry for entry in source['host']['baseline'] if entry['unit'] == unit and entry['role'] == 'additional']
        require(len(baseline) == 1 and baseline[0]['account'] == account and baseline[0]['uid'] >= 1000)
        uid = pwd.getpwnam(account).pw_uid
        observed = databases.host.assert_unit_closed(unit)
        require(uid == baseline[0]['uid'] and observed['account'] == account and observed['uid'] == uid)
        for process in Path('/proc').iterdir():
            if not process.name.isdigit(): continue
            try: status = (process / 'status').read_text()
            except FileNotFoundError: continue
            uids = next((set(map(int, line.split()[1:])) for line in status.splitlines() if line.startswith('Uid:')), set())
            require(uid not in uids, 'An additional target consumer still has a process')
        if install_guard:
            parent = Path('/etc/systemd/system') / (unit + '.d')
            files.protected(parent.parent, directory=True)
            parent.mkdir(mode=0o755, exist_ok=True); files.protected(parent, directory=True)
            destination = parent / 'crew-restore-inhibit.conf'
            content = b'[Unit]\nConditionPathExists=!/var/lib/crew/backup-capture/inhibit\n'
            if destination.exists() or destination.is_symlink():
                require(files.small_file(destination, 4096) == content, 'Foreign restore unit condition')
            else:
                with tempfile.NamedTemporaryFile(dir=parent, prefix='.restore-condition-', delete=False) as output:
                    temporary = Path(output.name)
                    try:
                        os.fchmod(output.fileno(), 0o644)
                        output.write(content); output.flush(); os.fsync(output.fileno())
                        staging.publish_new(temporary, destination)
                    finally:
                        temporary.unlink(missing_ok=True)
            sync(parent)
    if install_guard and extras:
        databases.host.command('/usr/bin/systemctl', 'daemon-reload')
        for extra in extras: databases.host.assert_unit_closed(extra['unit'])


def bind_history(request_path, operator_path):
    require(os.getuid() == 0 and os.geteuid() == 0); os.umask(0o077)
    request = root_json(request_path); files.identifier(request['operationId'])
    root = Path('/var/lib/crew/restore') / request['operationId']; files.protected(root, directory=True, private=True)
    require(root_json(root / 'request.json') == request, 'Restore request changed')
    prepared = root_json(root / 'prepared.json', 64 * MIB)
    raw = root / 'raw'; crypto.generation(raw)
    manifest = root_json(raw / 'manifest.json', 4 * MIB)
    require(prepared['operationId'] == request['operationId'] and prepared['rawDirectory'] == str(raw)
            and prepared['generation'] == manifest['generation'] and prepared['installationId'] == manifest['installation']
            and prepared['manifestSha256'] == request['manifestSha256'] == digest(raw / 'manifest.json'))
    operator_path = files.path_value(str(operator_path)); files.protected(operator_path, private=True)
    require(not files.overlap(operator_path, root), 'Never execute an operator module from the backup')
    deployment = files.deployment_record({'installationId': manifest['installation'], 'deploymentFile': '/var/lib/crew/deployment.json'})
    paths = [Path('/var/lib/crew/backup-capture'), Path('/var/lib/crew/broker'), Path('/var/lib/crew/runtime-state')]
    execution = pwd.getpwnam('crew-execution')
    descriptors = []
    try:
        for path, uid, gid in zip(paths, [0, 0, execution.pw_uid], [0, 0, execution.pw_gid]):
            info = path.lstat()
            require(path.resolve() == path and stat.S_ISDIR(info.st_mode) and info.st_uid == uid and info.st_gid == gid
                    and stat.S_IMODE(info.st_mode) == 0o700)
            descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NOATIME)
            descriptors.append(descriptor)
            pinned = os.fstat(descriptor)
            require((pinned.st_dev, pinned.st_ino) == (info.st_dev, info.st_ino))
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(root_json(paths[0] / 'inhibit') == {'version': 1, 'kind': 'restore', 'operationId': request['operationId'],
            'installationId': manifest['installation'], 'generation': manifest['generation'], 'manifestSha256': request['manifestSha256'],
            'targetSystemIdentifier': prepared['targetSystemIdentifier']})
        databases.closed_target(manifest['installation']); source_consumers_closed(raw, manifest, True)
        node = Path(deployment['runtime']) / 'node'; files.protected(node)
        require(digest(node) == deployment['tools']['node'])
        program = Path(deployment['release']) / 'src/service/recovery-cli.ts'; files.protected(program)
        environment = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'}
        for name, descriptor in zip(['CREW_RESTORE_DIRECTORY_FD', 'CREW_RESTORE_BROKER_FD', 'CREW_RESTORE_RUNTIME_FD'], descriptors):
            require(3 <= descriptor <= 64); os.set_inheritable(descriptor, True); environment[name] = str(descriptor)
        # exec retains this PID, so each Node-side kernel lock check names the
        # process that actually took the locks. No service journal is opened as a writer.
        os.execve(node, [str(node), str(program), 'bind-restored-history', str(operator_path), request['operationId']], environment)
    finally:
        for descriptor in reversed(descriptors): os.close(descriptor)


def empty_tree(path, uid, gid):
    """Only directory-only fresh installation scaffolding may be removed."""
    if not path.exists() and not path.is_symlink(): return None
    files.protected(path, directory=True, uid=uid, gid=gid, service_ancestors=True)
    device, result, pending = path.stat().st_dev, {}, [path]
    while pending:
        current = pending.pop(); info = current.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_dev == device and not os.path.ismount(current))
        require((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (uid, gid, 0o700)
                and not os.listxattr(current, follow_symlinks=False), 'Target state contains unrelated data')
        require(len(result) < 10000)
        result[str(current.relative_to(path))] = {'device': info.st_dev, 'inode': info.st_ino}
        pending.extend(current.iterdir())
    return result


def verify_state(receipt, locations):
    expected = {entry['path']: entry for entry in receipt['entries']}
    aliases = Counter(entry['target'] for entry in expected.values() if entry['kind'] == 'hardlink')
    def target(name):
        parts = staging.member_name(name).parts
        require(len(parts) >= 2 and parts[0] == 'state' and parts[1] in locations)
        return locations[parts[1]].joinpath(*parts[2:])
    actual_names = set()
    for identifier, root in locations.items():
        pending = [root]
        while pending:
            path = pending.pop(); info = path.lstat()
            name = 'state/' + identifier + ('' if path == root else '/' + str(path.relative_to(root)))
            require(name in expected and len(actual_names) < len(expected))
            actual_names.add(name)
            if stat.S_ISDIR(info.st_mode): pending.extend(path.iterdir())
    require(actual_names == set(expected))
    for name, entry in expected.items():
        path = target(name); info = path.lstat()
        require((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode), str(info.st_mtime_ns)) ==
                tuple(entry[key] for key in ('uid', 'gid', 'mode', 'mtimeNs')))
        require(not os.listxattr(path, follow_symlinks=False))
        if entry['kind'] == 'directory': require(stat.S_ISDIR(info.st_mode))
        elif entry['kind'] == 'symlink':
            require(stat.S_ISLNK(info.st_mode) and os.readlink(path) == entry['target'])
            root = locations[staging.member_name(name).parts[1]]; resolved = path.resolve()
            require(resolved == root or root in resolved.parents)
        elif entry['kind'] == 'hardlink':
            original = target(entry['target']).lstat()
            require(stat.S_ISREG(info.st_mode) and (info.st_dev, info.st_ino) == (original.st_dev, original.st_ino))
        else:
            require(entry['kind'] == 'file' and stat.S_ISREG(info.st_mode) and info.st_size == entry['bytes']
                    and info.st_nlink == 1 + aliases[name] and digest(path) == entry['sha256'])


def publish_state(root, receipt, history_ids, installation):
    prepared = root / 'state'; history = root / 'history'; private_directory(history)
    index_path = root / 'state-publication.json'
    if index_path.exists():
        index = root_json(index_path, 64 * MIB)
    else:
        locations, index = {}, {}
        homes = {Path(user.pw_dir) for user in pwd.getpwall() if user.pw_dir.startswith('/') and user.pw_dir not in ('/', '/nonexistent')}
        for entry in receipt['roots']:
            identifier = entry['id']; source = prepared / identifier
            destination = history / identifier if identifier in history_ids else files.path_value(entry['path'])
            require(identifier in history_ids or Path('/var/lib/crew') in destination.parents)
            require(identifier in history_ids or not any(destination == home or destination in home.parents for home in homes))
            require(not files.overlap(destination, root) or identifier in history_ids)
            require(not files.overlap(destination, Path('/var/lib/crew/backup-capture')))
            parent_uid = destination.parent.lstat().st_uid
            require(parent_uid in (0, entry['uid']))
            files.protected(destination.parent, directory=True, uid=parent_uid, service_ancestors=True)
            require(destination.parent.stat().st_dev == source.stat().st_dev, 'Logical state publication requires the same filesystem')
            info = source.lstat(); locations[identifier] = source
            baseline = empty_tree(destination, entry['uid'], entry['gid'])
            index[identifier] = {'destination': str(destination), 'device': info.st_dev, 'inode': info.st_ino,
                                 'uid': entry['uid'], 'gid': entry['gid'], 'baseline': baseline}
        destinations = [Path(item['destination']) for item in index.values()]
        require(not any(files.overlap(left, right) for number, left in enumerate(destinations) for right in destinations[number + 1:]))
        verify_state(receipt, locations)
        immutable(index_path, index)
    require(set(index) == {item['id'] for item in receipt['roots']})
    for identifier, entry in index.items():
        source, destination = prepared / identifier, Path(entry['destination'])
        if destination.exists() and (destination.lstat().st_dev, destination.lstat().st_ino) == (entry['device'], entry['inode']):
            require(not source.exists() and not source.is_symlink())
            continue
        require(source.is_dir() and (source.lstat().st_dev, source.lstat().st_ino) == (entry['device'], entry['inode']))
        current = empty_tree(destination, entry['uid'], entry['gid'])
        baseline = entry['baseline']
        require(current is None or baseline is not None and all(baseline.get(name) == value for name, value in current.items()), 'Fresh target scaffolding changed')
        databases.closed_target(installation)
        if current is not None:
            for name in sorted(current, key=lambda name: len(Path(name).parts), reverse=True): (destination / name).rmdir()
            sync(destination.parent)
        staging.publish_new(source, destination); sync(prepared)
    verify_state(receipt, {identifier: Path(entry['destination']) for identifier, entry in index.items()})
    return index


def captured_plan(stage, configuration, path):
    for index, name in enumerate(configuration['publicRoots']):
        ancestor = Path(name)
        if path.is_relative_to(ancestor):
            selected = stage / 'configuration/public/roots' / str(index) / path.relative_to(ancestor)
            files.protected(selected, private=True)
            return files.json_read(files.small_file(selected, 16384))
    for index, name in enumerate(configuration['publicFiles']):
        if path == Path(name):
            selected = stage / 'configuration/public/files' / str(index)
            files.protected(selected, private=True)
            return files.json_read(files.small_file(selected, 16384))
    raise ValueError('Captured workspace plan is missing')


def copy_workspace_image(root, volume, source, image, reserve_bytes, copy_record):
    temporary = volume / ('.restore-image-' + root.name)
    intent_path = root / 'workspace-copy-intent.json'
    intent = {'temporary': str(temporary), 'imageSha256': image['sha256']}
    if not intent_path.exists():
        require(not temporary.exists() and not temporary.is_symlink())
    immutable(intent_path, intent)
    if temporary.exists() or temporary.is_symlink():
        info = files.protected(temporary, private=True)
        require(info.st_nlink == 1)
        complete = info.st_size == image['bytes'] and info.st_blocks * 512 >= info.st_size and digest(temporary) == image['sha256']
        if not complete:
            temporary.unlink()
            sync(volume)
    else:
        complete = False
    if complete:
        with files.read_file(temporary) as retained:
            os.fsync(retained.fileno())
    else:
        free = os.statvfs(volume)
        require(free.f_bavail * free.f_frsize >= image['bytes'] + reserve_bytes)
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as stream, files.read_file(source) as original:
            os.posix_fallocate(stream.fileno(), 0, image['bytes'])
            remaining = image['bytes']
            hashed = hashlib.sha256()
            while remaining:
                data = original.read(min(MIB, remaining))
                require(data)
                stream.write(data)
                hashed.update(data)
                remaining -= len(data)
            require(original.read(1) == b'' and hashed.hexdigest() == image['sha256'])
            stream.flush()
            os.fsync(stream.fileno())
            info = os.fstat(stream.fileno())
            require(info.st_size == image['bytes'] and info.st_blocks * 512 >= info.st_size)
    # Publish the inode receipt only after the verified copy and its directory
    # entry are durable. The intent makes a persisted copy reusable on retry.
    sync(volume)
    immutable(copy_record, {'temporary': str(temporary), 'device': info.st_dev, 'inode': info.st_ino})


def restore_workspace(root, stage, layout, plan_path):
    plan = workspace.read_plan(plan_path)
    original = captured_plan(stage, layout['archives']['configuration']['metadata'], plan_path)
    image = layout['archives']['native']['metadata']['workspace']
    require(plan['volume']['uuid'] != original['volume']['uuid'], 'Restore needs a fresh outer data volume')
    require(plan['backing'] == original['backing'] and image['uuid'] == plan['backing']['uuid'] and image['bytes'] == plan['backing']['bytes'])
    volume, backing = Path(plan['volume']['path']), Path(plan['backing']['path'])
    record = workspace.mount_record(volume)
    require(record and record['fstype'] == 'ext4' and record['uuid'] == plan['volume']['uuid'] and 'rw' in record['options'].split(','))
    receipt = {'version': 1, 'installationId': plan['installationId'], 'generation': layout['archives']['native']['metadata']['generation'],
               'imageSha256': image['sha256'], 'bytes': image['bytes'], 'filesystemUuid': image['uuid']}
    receipt_path = root / 'workspace.json'; immutable(receipt_path, receipt)
    copy_record = root / 'workspace-copy.json'
    descriptor = os.open(volume, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not copy_record.exists():
            require(not backing.exists() and not backing.is_symlink() and not (volume / '.crew-workspace-storage.json').exists())
            require(workspace.mount_record(Path(plan['poolPath'])) is None)
            image_input = stage / 'native/workspace/image.ext4'
            copy_workspace_image(root, volume, image_input, image, plan['reserveBytes'], copy_record)
        copy = root_json(copy_record); temporary = Path(copy['temporary'])
        if backing.exists():
            require(not temporary.exists() and not temporary.is_symlink())
            info = files.protected(backing, private=True)
            require((info.st_dev, info.st_ino) == (copy['device'], copy['inode']))
        else:
            info = files.protected(temporary, private=True)
            require((info.st_dev, info.st_ino) == (copy['device'], copy['inode']) and digest(temporary) == image['sha256'])
            staging.publish_new(temporary, backing)
    finally:
        os.close(descriptor)
    return workspace.operate(plan, 'restore', workspace.restore_receipt(receipt_path, plan))


def prepare(request_path):
    require(os.getuid() == 0 and os.geteuid() == 0); os.umask(0o077)
    request = root_json(request_path)
    files.fields(request, 'version operationId bundleDirectory verificationKey identity manifestSha256 postgres owners workspacePlan historyRoots limits')
    require(type(request['version']) is int and request['version'] == 1); files.identifier(request['operationId'])
    require(type(request['manifestSha256']) is str and re.fullmatch('[a-f0-9]{64}', request['manifestSha256']))
    limits = request['limits']
    files.fields(limits, 'applicationBytes temporalBytes nativeBytes workspaceBytes stateBytes stateFiles configurationBytes sqlBytes reserveBytes')
    for name, value in limits.items(): files.integer(value, 1, 1000000 if name == 'stateFiles' else files.TIB)
    require(type(request['historyRoots']) is list and len(request['historyRoots']) <= 1024 and len(set(request['historyRoots'])) == len(request['historyRoots']))
    for identifier in request['historyRoots']: require(type(identifier) is str and re.fullmatch('[a-z][a-z0-9_-]{0,63}', identifier))
    bundle = files.path_value(request['bundleDirectory']); files.protected(bundle, directory=True)
    for name in ('archive.age', 'envelope.json'): files.protected(bundle / name)
    verification, identity = [files.path_value(request[name]) for name in ('verificationKey', 'identity')]
    files.protected(verification); files.protected(identity, private=True)
    payload = crypto.authenticate(bundle, verification)
    owner = Path('/var/lib/crew/restore'); private_directory(owner)
    root = owner / request['operationId']; private_directory(root)
    require(not any(files.overlap(root, path) for path in (bundle, verification, identity, request_path)))
    lock_path = Path('/var/lib/crew/backup-capture'); files.protected(lock_path, directory=True, private=True)
    descriptor = os.open(lock_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        immutable(root / 'request.json', request); immutable(root / 'backup.json', payload)
        files.protected(Path('/var/lib/crew/deployment.json'))
        deployment = files.json_read(files.small_file(Path('/var/lib/crew/deployment.json'), 4 * MIB))
        databases.closed_target(deployment['installationId'])
        age = Path(deployment['runtime']) / 'age'; files.protected(age)
        require(digest(age) == deployment['tools']['age'])
        immutable(root / 'target.json', {'installationId': deployment['installationId'], 'deploymentSha256': digest(Path('/var/lib/crew/deployment.json')),
            'workspacePlanSha256': digest(files.path_value(request['workspacePlan'])), 'machineId': Path('/etc/machine-id').read_text().strip(),
            'systemIdentifier': request['postgres']['systemIdentifier']})
        raw = root / 'raw'
        if not raw.exists():
            free = os.statvfs(root); required = 4 * sum(limits[name] for name in ('applicationBytes', 'temporalBytes', 'nativeBytes', 'configurationBytes')) + limits['workspaceBytes'] + limits['stateBytes'] + limits['sqlBytes'] + limits['reserveBytes']
            require(free.f_bavail * free.f_frsize >= required, 'Restore working-space budget unavailable')
            require(crypto.unpack(bundle, raw, verification, identity, age) == payload)
            for path in raw.iterdir():
                with files.read_file(path) as stream: os.fsync(stream.fileno())
            sync(raw); sync(root)
        crypto.generation(raw)
        require(digest(raw / 'manifest.json') == request['manifestSha256'])
        manifest = files.json_read(files.small_file(raw / 'manifest.json', 4 * MIB))
        require(manifest['installation'] == deployment['installationId'] and all(manifest[key] == deployment[key] for key in ('applicationCommit', 'lockfileSha256')))
        pg = databases.TargetPostgres(request['postgres'], descriptor, root)
        stage = root / 'stage'; stage_request = root / 'stage-request.json'
        immutable(stage_request, {'version': 1, 'directory': str(raw), 'manifestSha256': request['manifestSha256'],
            'limits': {name: limits[name] for name in ('applicationBytes', 'temporalBytes', 'nativeBytes', 'workspaceBytes', 'stateBytes', 'stateFiles', 'configurationBytes')}})
        if not stage.exists(): staging.stage(stage_request, stage)
        layout = root_json(stage / 'layout.json', 64 * MIB)
        require(layout['manifestSha256'] == request['manifestSha256'] and pg.identity != layout['archives']['configuration']['metadata']['postgres']['systemIdentifier'])
        require(pg.major == layout['archives']['configuration']['metadata']['postgres']['serverVersionNumber'] // 10000)
        roots = layout['archives']['native']['metadata']['stateRoots']; identifiers = {item['id'] for item in roots}
        require(set(request['historyRoots']) <= identifiers)
        require(all(item['id'] not in request['historyRoots'] for item in roots if item['path'] == manifest['logicalNativeRoot']))
        for process in Path('/proc').iterdir():
            if not process.name.isdigit(): continue
            try: status = (process / 'status').read_text()
            except FileNotFoundError: continue
            uids = next((set(map(int, line.split()[1:])) for line in status.splitlines() if line.startswith('Uid:')), set())
            require(not uids.intersection(item['uid'] for item in roots if item['uid'] != 0))
        inhibit = {'version': 1, 'kind': 'restore', 'operationId': request['operationId'], 'installationId': manifest['installation'],
            'generation': manifest['generation'], 'manifestSha256': request['manifestSha256'], 'targetSystemIdentifier': pg.identity}
        immutable(lock_path / 'inhibit', inhibit)
        source_consumers_closed(raw, manifest, True)
        state_request = root / 'state-request.json'
        immutable(state_request, {'version': 1, 'stageDirectory': str(stage), 'manifestSha256': request['manifestSha256'],
            'stateBytes': limits['stateBytes'], 'stateFiles': limits['stateFiles']})
        if not (root / 'state').exists(): staging.materialize_state(state_request, root / 'state')
        state = root_json(root / 'state/state.json', 64 * MIB)
        require(state['manifestSha256'] == request['manifestSha256'])
        database_request = root / 'databases.json'
        immutable(database_request, {'version': 1, 'operationId': request['operationId'], 'stageDirectory': str(stage),
            'manifestSha256': request['manifestSha256'], 'postgres': request['postgres'], 'owners': request['owners'], 'sqlBytes': limits['sqlBytes']})
        restored = databases.restore(database_request, descriptor)
        published = publish_state(root, state, set(request['historyRoots']), manifest['installation'])
        restored_workspace = restore_workspace(root, stage, layout, files.path_value(request['workspacePlan']))
        require(root_json(lock_path / 'inhibit') == inhibit)
        databases.closed_target(manifest['installation'])
        observation = {'version': 1, 'operationId': request['operationId'], 'installationId': manifest['installation'],
            'generation': manifest['generation'], 'manifestSha256': request['manifestSha256'], 'targetSystemIdentifier': restored['targetSystemIdentifier'],
            'rawDirectory': str(raw), 'state': published,
            'workspace': {key: restored_workspace[key] for key in ('pool', 'backing', 'allocation')}}
        immutable(root / 'prepared.json', observation)
        return {'status': 'held', 'operationId': request['operationId'], 'generation': manifest['generation'], 'prepared': True}
    finally:
        os.close(descriptor)


if __name__ == '__main__':
    try:
        parser = argparse.ArgumentParser(description=__doc__); parser.add_argument('--request', required=True, type=Path)
        parser.add_argument('--bind-history', action='store_true'); parser.add_argument('--operator', type=Path)
        arguments = parser.parse_args()
        if arguments.bind_history:
            require(arguments.operator is not None); bind_history(arguments.request, arguments.operator)
        else:
            require(arguments.operator is None); print(files.canonical(prepare(arguments.request)).decode(), end='')
    except Exception:
        sys.stderr.write('{"status":"held","code":"target_restore_refused"}\n'); sys.exit(1)
