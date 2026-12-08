#!/usr/bin/env python3
"""Stage an independently authenticated reference generation without starting writers.

The trusted restore coordinator supplies the authenticated manifest digest. This
helper validates the inner archives and produces private data plus a metadata
layout; it neither authenticates a ciphertext nor publishes service state.
"""
import argparse
import ctypes
from decimal import Decimal
import fcntl
import gzip
import hashlib
import importlib.util
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
import tarfile
import tempfile

sys.dont_write_bytecode = True


def sibling(name):
    spec = importlib.util.spec_from_file_location('crew_restore_' + name.replace('-', '_'),
                                                 Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


files, crypto = sibling('capture-files'), sibling('backup-crypto')
require = files.require
MIB = 1024 ** 2


class ExpandedReader:
    def __init__(self, stream, maximum):
        self.stream, self.remaining = stream, maximum

    def read(self, size):
        require(type(size) is int and size >= 0)
        data = self.stream.read(min(size, self.remaining + 1))
        require(len(data) <= self.remaining, 'Restore expansion limit exceeded')
        self.remaining -= len(data)
        return data


def member_name(value):
    require(type(value) is str and 0 < len(value) <= 4096 and '\x00' not in value)
    path = PurePosixPath(value)
    require(not path.is_absolute() and str(path) == value and '..' not in path.parts)
    return path


def metadata(archive, member):
    require(member.isfile() and member.size <= MIB)
    with archive.extractfile(member) as stream:
        value = files.json_read(stream.read(MIB + 1))
    require(type(value) is dict and type(value.get('version')) is int and value['version'] == 1)
    return value


def write_member(archive, member, destination):
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    digest = hashlib.sha256()
    with archive.extractfile(member) as source, destination.open('xb') as output:
        os.fchmod(output.fileno(), 0o600)
        remaining = member.size
        while remaining:
            data = source.read(min(MIB, remaining))
            require(data, 'Truncated restore member')
            output.write(data); digest.update(data); remaining -= len(data)
        require(source.read(1) == b'')
        output.flush(); os.fsync(output.fileno())
    return digest.hexdigest()


def read_archive(path, output, *, kind, limits):
    entries, seen, directory_names, regular = [], set(), set(), {}
    description = None
    used, state_used, tree_count = 0, 0, 0
    maximum = (limits['workspaceBytes'] + limits['stateBytes'] if kind == 'native'
               else limits['temporalBytes'] if kind == 'temporal' else limits['configurationBytes'])
    count_limit = limits['stateFiles'] + 8 if kind != 'temporal' else 3
    expanded_limit = maximum + count_limit * 8192 + MIB
    with files.read_file(path) as compressed, gzip.GzipFile(fileobj=compressed, mode='rb') as stream:
        with tarfile.open(fileobj=ExpandedReader(stream, expanded_limit), mode='r|') as archive:
            for member in archive:
                # A directory header conventionally carries one trailing slash.
                name = member.name.rstrip('/') if member.isdir() else member.name
                parts = member_name(name).parts
                require(name not in seen and len(seen) < count_limit and member.sparse is None)
                require(set(member.pax_headers) <= {'path', 'linkpath', 'mtime'})
                require(type(member.size) is int and member.size >= 0)
                require(member.uid >= 0 and member.gid >= 0 and 0 <= member.mode <= 0o7777)
                seen.add(name)
                if name == 'metadata.json':
                    description = metadata(archive, member)
                    continue
                if kind == 'temporal':
                    require(name in ('databases/persistence.pgdump', 'databases/visibility.pgdump') and member.isfile())
                elif kind == 'native':
                    require(name == 'workspace/image.ext4' and member.isfile() or
                            len(parts) >= 2 and parts[0] == 'state' and re.fullmatch('[a-z][a-z0-9_-]{0,63}', parts[1]))
                else:
                    require(name == 'deployment.json' and member.isfile() or
                            len(parts) >= 3 and parts[:2] in (('public', 'roots'), ('public', 'files')) and parts[2].isdigit())
                state_member = kind == 'native' and parts[0] == 'state'
                tree_member = state_member or kind == 'configuration' and parts[0] == 'public'
                if tree_member:
                    tree_count += 1; require(tree_count <= limits['stateFiles'])
                    root_count = 2 if state_member else 3
                    require(all('/'.join(parts[:index]) in directory_names for index in range(root_count, len(parts))),
                            'Archive parent is not a directory')
                else:
                    require(member.isfile())
                stamp = str(Decimal(member.pax_headers.get('mtime', str(member.mtime))) * 1000000000)
                require(Decimal(stamp).is_finite() and Decimal(stamp) == Decimal(stamp).to_integral_value())
                entry = {'path': name, 'uid': member.uid, 'gid': member.gid, 'mode': member.mode,
                         'mtimeNs': str(int(Decimal(stamp)))}
                if member.isfile():
                    used += member.size; require(used <= maximum)
                    if name == 'workspace/image.ext4':
                        require(member.size <= limits['workspaceBytes'])
                    elif state_member:
                        state_used += member.size; require(state_used <= limits['stateBytes'])
                    entry.update(kind='file', bytes=member.size,
                                 sha256=write_member(archive, member, output / name))
                    regular[name] = entry
                elif member.isdir():
                    require(tree_member and member.size == 0)
                    directory_names.add(name); entry['kind'] = 'directory'
                elif member.issym():
                    require(tree_member and member.size == 0)
                    target = member.linkname
                    require(type(target) is str and '\x00' not in target and 0 < len(target) <= 4096
                            and not PurePosixPath(target).is_absolute())
                    resolved = os.path.normpath(str(PurePosixPath(name).parent / target))
                    namespace = '/'.join(parts[:root_count])
                    require(resolved == namespace or resolved.startswith(namespace + '/'), 'Escaping restore link')
                    entry.update(kind='symlink', target=target)
                elif member.islnk():
                    require(tree_member and member.size == 0)
                    target = str(member_name(member.linkname)); original = regular.get(target)
                    require(original is not None and all(entry[key] == original[key] for key in ('uid', 'gid', 'mode', 'mtimeNs')))
                    used += original['bytes']; require(used <= maximum)
                    if state_member:
                        state_used += original['bytes']; require(state_used <= limits['stateBytes'])
                    entry.update(kind='hardlink', target=target)
                else:
                    raise ValueError('Unsupported restore member')
                entries.append(entry)
    require(description is not None, 'Missing restore metadata')
    if kind == 'temporal':
        require(seen == {'metadata.json', 'databases/persistence.pgdump', 'databases/visibility.pgdump'})
    elif kind == 'native':
        roots = description['stateRoots']; require(type(roots) is list and len(roots) <= 1024)
        namespaces = set()
        for root in roots:
            files.fields(root, 'id path uid gid archive')
            require(root['archive'] == 'state/' + root['id'] and root['archive'] not in namespaces)
            require(root['archive'] in directory_names)
            files.path_value(root['path']); files.integer(root['uid'], 0, 2 ** 32 - 2); files.integer(root['gid'], 0, 2 ** 32 - 2)
            header = next(entry for entry in entries if entry['path'] == root['archive'])
            require((header['uid'], header['gid']) == (root['uid'], root['gid']))
            namespaces.add(root['archive'])
        require(all(entry['path'] == 'workspace/image.ext4' or '/'.join(PurePosixPath(entry['path']).parts[:2]) in namespaces for entry in entries))
        image = regular.get('workspace/image.ext4'); require(image is not None)
        require(image['bytes'] == description['workspace']['bytes'] and image['sha256'] == description['workspace']['sha256'])
    else:
        require('deployment.json' in regular)
        files.public_configuration(description)
        for entry in entries:
            if entry['path'] == 'deployment.json':
                continue
            parts = PurePosixPath(entry['path']).parts; index = int(parts[2])
            require(parts[2] == str(index))
            mapping = description['publicRoots' if parts[1] == 'roots' else 'publicFiles']
            require(index < len(mapping))
            if parts[1] == 'files':
                require(len(parts) == 3 and entry['kind'] == 'file')
    return {'metadata': description, 'entries': entries}


def stage(request_path, destination):
    require(os.getuid() == 0 and os.geteuid() == 0, 'Root restore staging required')
    os.umask(0o077)
    info = files.protected(request_path, private=True)
    require(stat.S_IMODE(info.st_mode) == 0o600)
    request = files.json_read(files.small_file(request_path, MIB))
    files.fields(request, 'version directory manifestSha256 limits')
    require(type(request['version']) is int and request['version'] == 1)
    require(type(request['manifestSha256']) is str and re.fullmatch('[a-f0-9]{64}', request['manifestSha256']))
    limits = request['limits']; files.fields(limits, 'applicationBytes nativeBytes workspaceBytes stateBytes stateFiles temporalBytes configurationBytes')
    for key in ('applicationBytes', 'nativeBytes', 'workspaceBytes', 'stateBytes', 'temporalBytes', 'configurationBytes'):
        files.integer(limits[key], 1, files.TIB)
    files.integer(limits['stateFiles'], 1, 1000000)
    source = files.path_value(request['directory']); files.protected(source, directory=True, private=True)
    destination = files.path_value(str(destination)); files.protected(destination.parent, directory=True, private=True)
    require(not destination.exists() and not destination.is_symlink(), 'Restore staging destination must be new')
    require(not files.overlap(source, destination) and not files.overlap(request_path, destination))
    descriptor = os.open(source, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        files.protected(source / 'manifest.json', private=True)
        manifest_bytes = files.small_file(source / 'manifest.json', 4 * MIB)
        require(hashlib.sha256(manifest_bytes).hexdigest() == request['manifestSha256'], 'Authenticated manifest differs')
        manifest = files.json_read(manifest_bytes)
        artifact_limits = {kind: limits[key] for kind, _, key in files.ARTIFACTS}
        artifact_limits['consumer-state'] = 4 * MIB
        require(type(manifest['artifacts']) is list and 4 <= len(manifest['artifacts']) <= 5)
        for entry in manifest['artifacts']:
            require(entry['kind'] in artifact_limits)
            files.integer(entry['bytes'], 0, artifact_limits[entry['kind']])
        names, _ = crypto.generation(source)
        for name in names:
            files.protected(source / name, private=True)
        for key in ('installation', 'sourceInstance', 'generation'):
            files.identifier(manifest[key])
        artifacts = {entry['kind']: source / entry['file'] for entry in manifest['artifacts']}
        budget = sum(limits[key] for key in ('workspaceBytes', 'stateBytes', 'temporalBytes', 'configurationBytes'))
        budget += artifacts['application-postgres'].stat().st_size
        space = os.statvfs(destination.parent); require(space.f_bavail * space.f_frsize >= budget)
        with tempfile.TemporaryDirectory(dir=destination.parent, prefix='.restore-stage-') as temporary:
            output = Path(temporary) / 'generation'; output.mkdir(mode=0o700)
            layout = {}
            for kind, artifact in [('configuration', 'configuration'), ('native', 'native-volumes'), ('temporal', 'temporal-persistence')]:
                target = output / kind; target.mkdir(mode=0o700)
                layout[kind] = read_archive(artifacts[artifact], target, kind=kind, limits=limits)
            configuration, native = layout['configuration']['metadata'], layout['native']['metadata']
            require(configuration['installationId'] == manifest['installation']
                    and configuration['sourceInstance'] == manifest['sourceInstance']
                    and configuration['generation'] == native['generation'] == manifest['generation'])
            for key in ('workspace', 'stateRoots'):
                require(configuration[key] == native[key], 'Restore archive metadata differs')
            require(configuration['postgres'] == layout['temporal']['metadata']['postgres'])
            temporal = configuration['postgres']['temporalDatabases']
            require(type(temporal) is list and len(temporal) == 2)
            require(layout['temporal']['metadata']['persistence'] == temporal[0]['database']
                    and layout['temporal']['metadata']['visibility'] == temporal[1]['database'])
            deployment = files.json_read(files.small_file(output / 'configuration/deployment.json', 4 * MIB))
            require(deployment['installationId'] == manifest['installation']
                    and deployment['applicationCommit'] == manifest['applicationCommit']
                    and deployment['lockfileSha256'] == manifest['lockfileSha256'])
            shutil.copyfile(artifacts['application-postgres'], output / 'application.pgdump')
            (output / 'application.pgdump').chmod(0o600)
            for name in names:
                if name in ('manifest.json', 'manifest.sha256') or any(entry['kind'] == 'consumer-state' and entry['file'] == name for entry in manifest['artifacts']):
                    shutil.copyfile(source / name, output / name); (output / name).chmod(0o600)
            for path in output.iterdir():
                if path.is_file():
                    with files.read_file(path) as stream:
                        os.fsync(stream.fileno())
            with (output / 'layout.json').open('xb') as stream:
                stream.write(files.canonical({'version': 1, 'manifestSha256': request['manifestSha256'], 'archives': layout}))
                stream.flush(); os.fsync(stream.fileno())
            for directory in sorted((path for path in output.rglob('*') if path.is_dir()), key=lambda path: len(path.parts), reverse=True) + [output]:
                handle = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try: os.fsync(handle)
                finally: os.close(handle)
            rename = ctypes.CDLL(None, use_errno=True).renameat2
            rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
            rename.restype = ctypes.c_int
            if rename(-100, os.fsencode(output), -100, os.fsencode(destination), 1) != 0:
                raise OSError(ctypes.get_errno(), 'Restore staging publication failed')
            parent = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try: os.fsync(parent)
            finally: os.close(parent)
        return {'version': 1, 'installationId': manifest['installation'], 'generation': manifest['generation'],
                'manifestSha256': request['manifestSha256'], 'staged': True}
    finally:
        os.close(descriptor)


if __name__ == '__main__':
    try:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument('--request', required=True, type=Path)
        parser.add_argument('--destination', required=True, type=Path)
        arguments = parser.parse_args()
        print(files.canonical(stage(arguments.request, arguments.destination)).decode(), end='')
    except Exception:
        sys.stderr.write('{"status":"held","code":"restore_staging_refused"}\n')
        sys.exit(1)
