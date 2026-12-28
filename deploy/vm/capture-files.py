#!/usr/bin/env python3
"""Read an already frozen reference installation into four private artifacts.

The caller owns process closure, workspace detach and the SQL fence. This program
only verifies their SQL identity and copies storage; it never changes services.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import pwd
import re
import selectors
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import traceback
import uuid

TIB = 1024 ** 4
ARTIFACTS = [('application-postgres', 'application.pgdump', 'applicationBytes'),
             ('temporal-persistence', 'temporal.tar.gz', 'temporalBytes'),
             ('native-volumes', 'native.tar.gz', 'nativeBytes'),
             ('configuration', 'configuration.tar.gz', 'configurationBytes')]


def require(condition, message='Invalid capture input'):
    if not condition:
        raise ValueError(message)


def fields(value, names):
    require(type(value) is dict and set(value) == set(names.split()))


def integer(value, low, high):
    require(type(value) is int and low <= value <= high)


def identifier(value):
    require(type(value) is str and str(uuid.UUID(value)) == value)


def path_value(value):
    require(type(value) is str and len(value) <= 4096 and '\x00' not in value)
    path = Path(value)
    require(path.is_absolute() and str(path) == value and path != Path('/')
            and '..' not in path.parts and path.resolve() == path)
    return path


def overlap(left, right):
    return left == right or left in right.parents or right in left.parents


def protected(path, *, directory=False, uid=0, gid=None, private=False, service_ancestors=False):
    """Root protects configuration; declared service ancestors may contain state."""
    path = path_value(str(path))
    for parent in reversed(path.parents):
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid in ((0, uid) if service_ancestors else (0,))
                and not info.st_mode & 0o022, 'Unprotected source ancestor')
    info = path.lstat()
    require(info.st_uid == uid and (gid is None or info.st_gid == gid)
            and not info.st_mode & (0o077 if private else 0o022))
    require(stat.S_ISDIR(info.st_mode) if directory else
            stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    return info


@contextmanager
def read_file(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                         | getattr(os, 'O_NOATIME', 0))
    with os.fdopen(descriptor, 'rb') as stream:
        require(stat.S_ISREG(os.fstat(stream.fileno()).st_mode))
        yield stream


def small_file(path, maximum):
    with read_file(path) as stream:
        before = os.fstat(stream.fileno())
        require(before.st_size <= maximum)
        data = stream.read(maximum + 1)
        require(len(data) <= maximum and stamp(os.fstat(stream.fileno())) == stamp(before))
        return data


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, 'Duplicate JSON field')
        result[key] = value
    return result


def json_read(data):
    return json.loads(data, object_pairs_hook=unique_object,
                      parse_constant=lambda _: require(False))


def public_configuration(value):
    for key in ('publicRoots', 'publicFiles'):
        require(type(value[key]) is list and len(value[key]) <= 1024)
        for name in value[key]:
            path = path_value(name)
            public = path == Path('/etc/crew/public') or Path('/etc/crew/public') in path.parents
            known = name in ('/var/lib/crew/deployment.json', '/usr/lib/sysusers.d/crew.conf',
                             '/usr/lib/tmpfiles.d/crew.conf', '/usr/lib/tmpfiles.d/crew-broker-scopes.conf') or bool(re.fullmatch(
                                 r'/opt/crew/releases/[a-f0-9]{40}/(?:\.release\.json|package(?:-lock)?\.json|deploy/vm/pins\.json)', name))
            require(public or key == 'publicFiles' and known, 'Private configuration is not exportable')


def schema(value):
    fields(value, 'version installationId sourceInstance generation bootId deploymentFile '
           'imageReference postgres workspace stateRoots publicRoots publicFiles diagnosticsDirectory limits')
    require(type(value['version']) is int and value['version'] == 1)
    for key in ('installationId', 'sourceInstance', 'generation', 'bootId'):
        identifier(value[key])
    require(value['deploymentFile'] == '/var/lib/crew/deployment.json')
    image = value['imageReference']
    require(type(image) is str and 0 < len(image) <= 256 and all(char.isprintable() for char in image))
    pg = value['postgres']
    fields(pg, 'socketDirectory port binaryDirectory systemIdentifier application persistence visibility')
    integer(pg['port'], 1, 65535)
    require(type(pg['systemIdentifier']) is str and
            re.fullmatch(r'[1-9][0-9]{0,19}', pg['systemIdentifier']) is not None)
    require(int(pg['systemIdentifier']) < 2 ** 64)
    names = [pg[key] for key in ('application', 'persistence', 'visibility')]
    require(all(type(name) is str and re.fullmatch(r'[a-z][a-z0-9_]{0,62}', name) for name in names)
            and len(set(names)) == 3)
    for key in ('socketDirectory', 'binaryDirectory'):
        path_value(pg[key])
    workspace = value['workspace']
    fields(workspace, 'path uuid bytes')
    path_value(workspace['path']); identifier(workspace['uuid'])
    integer(workspace['bytes'], 256 * 1024 ** 2, TIB)
    require(workspace['bytes'] % 4096 == 0)
    roots = value['stateRoots']
    require(type(roots) is list and len(roots) <= 1024)
    ids = set()
    for root in roots:
        fields(root, 'id path uid gid')
        require(type(root['id']) is str and re.fullmatch('[a-z][a-z0-9_-]{0,63}', root['id'])
                and root['id'] not in ids)
        ids.add(root['id']); path_value(root['path'])
        integer(root['uid'], 0, 2 ** 32 - 2); integer(root['gid'], 0, 2 ** 32 - 2)
        path = Path(root['path'])
        homes = [Path(account.pw_dir) for account in pwd.getpwall()
                 if account.pw_dir.startswith('/') and account.pw_dir not in ('/', '/nonexistent')]
        require(not overlap(path, Path('/etc')) and path not in (Path('/root'), Path('/home'))
                and not any(path == home or path in home.parents for home in homes),
                'Private configuration and whole account homes are not state roots')
    public_configuration(value)
    path_value(value['diagnosticsDirectory'])
    limits = value['limits']
    fields(limits, 'applicationBytes temporalBytes nativeBytes configurationBytes stateBytes stateFiles')
    for key, size in limits.items():
        integer(size, 1, 1000000 if key == 'stateFiles' else TIB)
    return value


def validate_paths(request, destination, value):
    protected(destination, directory=True, private=True)
    require(stat.S_IMODE(destination.stat().st_mode) == 0o700)
    diagnostic = Path(value['diagnosticsDirectory'])
    protected(diagnostic, directory=True, private=True)
    require(stat.S_IMODE(diagnostic.stat().st_mode) == 0o700)
    workspace = Path(value['workspace']['path'])
    info = protected(workspace, private=True)
    require(stat.S_IMODE(info.st_mode) == 0o600
            and info.st_size == value['workspace']['bytes'] and info.st_blocks * 512 >= info.st_size,
            'Workspace image must be fully reserved')
    roots = []
    for root in value['stateRoots']:
        path = Path(root['path'])
        protected(path, directory=True, uid=root['uid'], gid=root['gid'], service_ancestors=True)
        roots.append(path)
    public_roots = [Path(name) for name in value['publicRoots']]
    public_files = [Path(name) for name in value['publicFiles']]
    for path in public_roots:
        protected(path, directory=True)
    for path in public_files:
        protected(path)
    deployment = Path(value['deploymentFile'])
    protected(deployment)
    # deploymentFile is automatically included; explicitly naming it adds no bytes.
    public_files = [path for path in public_files if path != deployment]
    inputs = roots + public_roots + public_files + [workspace, deployment, request,
        Path(value['postgres']['binaryDirectory']), Path(value['postgres']['socketDirectory'])]
    for index, path in enumerate(inputs):
        require(not any(overlap(path, other) for other in inputs[index + 1:]), 'Overlapping input roots')
        require(not overlap(path, destination) and not overlap(path, diagnostic), 'Capture recursion')
    require(not overlap(destination, diagnostic), 'Diagnostics overlap generation')
    protected(Path(value['postgres']['binaryDirectory']), directory=True)
    return public_files, info


class BoundWriter:
    def __init__(self, stream, maximum):
        self.stream, self.maximum, self.count = stream, maximum, 0

    def write(self, data):
        require(self.count + len(data) <= self.maximum, 'Capture byte limit exceeded')
        count = self.stream.write(data)
        require(count == len(data), 'Short artifact write')
        self.count += count
        return count

    def flush(self):
        self.stream.flush()


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(',', ':')).encode() + b'\n'


def metadata(archive, name, value):
    raw = canonical(value)
    info = tarfile.TarInfo(name)
    info.mode, info.size = 0o600, len(raw)
    archive.addfile(info, io.BytesIO(raw))


@contextmanager
def archive_file(stream, maximum):
    writer = BoundWriter(stream, maximum)
    with gzip.GzipFile(filename='', mode='wb', fileobj=writer, mtime=0, compresslevel=1) as compressed:
        with tarfile.open(fileobj=compressed, mode='w|', format=tarfile.PAX_FORMAT,
                          bufsize=1024 * 1024, copybufsize=1024 * 1024) as archive:
            yield archive


def stamp(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_size, info.st_nlink, info.st_mtime_ns, info.st_ctime_ns)


def inspect_tree(roots, byte_limit, file_limit, *, public=False):
    """Inventory once, then reject external hardlinks before reading file bytes."""
    entries, links, byte_count = [], {}, 0
    mounts = [Path(re.sub(r'\\([0-7]{3})', lambda match: chr(int(match[1], 8)), line.split()[4]))
              for line in Path('/proc/self/mountinfo').read_text().splitlines()]
    for source, namespace in roots:
        require(not any(source in mount.parents for mount in mounts), 'Nested mount is unsupported')
        root_device = source.lstat().st_dev
        pending = [source]
        while pending:
            path = pending.pop()
            info = path.lstat()
            require(info.st_dev == root_device, 'Nested filesystem is unsupported')
            if stat.S_ISSOCK(info.st_mode):
                continue  # Closed consumers can leave filesystem socket names.
            require(len(entries) < file_limit, 'State file limit exceeded')
            require(not os.listxattr(path, follow_symlinks=False), 'Extended attributes require explicit support')
            if public:
                require(info.st_uid == 0 and not info.st_mode & 0o022, 'Unprotected public configuration')
            member = namespace + ('/' + path.relative_to(source).as_posix() if path != source else '')
            require(not member.startswith('/') and '..' not in member.split('/'))
            if stat.S_ISDIR(info.st_mode):
                require(path == source or not os.path.ismount(path), 'Nested mount is unsupported')
                with os.scandir(path) as children:
                    pending.extend(sorted((Path(child.path) for child in children), reverse=True))
            elif stat.S_ISREG(info.st_mode):
                # Logical cap counts each directory entry, including hardlink aliases.
                byte_count += info.st_size
                require(byte_count <= byte_limit, 'State logical byte limit exceeded')
                links.setdefault((info.st_dev, info.st_ino), []).append((path, member, info))
            elif stat.S_ISLNK(info.st_mode):
                target = os.readlink(path)
                require(not os.path.isabs(target) and info.st_nlink == 1, 'Unsafe symbolic link')
                lexical = Path(os.path.normpath(str(path.parent / target)))
                require((lexical == source or source in lexical.parents)
                        and (path.resolve() == source or source in path.resolve().parents), 'Escaping symbolic link')
            else:
                raise ValueError('Unsupported device or FIFO in state')
            entries.append((path, member, info))
    for aliases in links.values():
        require(len(aliases) == aliases[0][2].st_nlink, 'External hardlink in state')
    return entries


class HashReader:
    def __init__(self, source):
        self.source, self.hash = source, hashlib.sha256()

    def read(self, size=-1):
        raw = self.source.read(size)
        self.hash.update(raw)
        return raw


def ns_timestamp(value):
    seconds, fraction = divmod(value, 1000000000)
    return f'{seconds}.{fraction:09d}' if value >= 0 else '-' + ns_timestamp(-value)


def add_regular(archive, path, name, expected, *, hash_bytes=False):
    with read_file(path) as source:
        require(stamp(os.fstat(source.fileno())) == stamp(expected), 'Source changed before copy')
        info = tarfile.TarInfo(name)
        info.size, info.mode = expected.st_size, stat.S_IMODE(expected.st_mode)
        info.uid, info.gid, info.mtime = expected.st_uid, expected.st_gid, expected.st_mtime_ns // 1000000000
        info.pax_headers['mtime'] = ns_timestamp(expected.st_mtime_ns)
        reader = HashReader(source) if hash_bytes else source
        archive.addfile(info, reader)
        require(source.read(1) == b'' and stamp(os.fstat(source.fileno())) == stamp(expected), 'Source changed while copying')
        return reader.hash.hexdigest() if hash_bytes else None


def add_tree(archive, entries):
    hardlinks = {}
    for path, name, expected in entries:
        require(stamp(path.lstat()) == stamp(expected), 'Source changed during capture')
        info = tarfile.TarInfo(name)
        info.mode, info.uid, info.gid = stat.S_IMODE(expected.st_mode), expected.st_uid, expected.st_gid
        info.mtime = expected.st_mtime_ns // 1000000000
        info.pax_headers['mtime'] = ns_timestamp(expected.st_mtime_ns)
        if stat.S_ISDIR(expected.st_mode):
            info.type = tarfile.DIRTYPE
        elif stat.S_ISLNK(expected.st_mode):
            info.type, info.linkname = tarfile.SYMTYPE, os.readlink(path)
        else:
            key = (expected.st_dev, expected.st_ino)
            if key not in hardlinks:
                add_regular(archive, path, name, expected)
                hardlinks[key] = name
                continue
            info.type, info.linkname = tarfile.LNKTYPE, hardlinks[key]
        archive.addfile(info)
    for path, _, expected in entries:
        require(stamp(path.lstat()) == stamp(expected), 'Source changed after copy')


def owned_command(arguments, sink, maximum, diagnostics, *, env, user=None, timeout=3600):
    """One owned process, capped stdout and capped private stderr; always reap."""
    options = {} if user is None else {'user': user.pw_uid, 'group': user.pw_gid, 'extra_groups': []}
    with tempfile.NamedTemporaryFile(dir=diagnostics, prefix='command-', suffix='.log') as error:
        os.fchmod(error.fileno(), 0o600)
        process = subprocess.Popen([str(argument) for argument in arguments], stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, close_fds=True, cwd='/', **options)
        deadline = time.monotonic() + timeout
        writer, stderr_count = BoundWriter(sink, maximum), 0
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ, 'stdout')
                selector.register(process.stderr, selectors.EVENT_READ, 'stderr')
                while selector.get_map():
                    require(time.monotonic() < deadline, 'Owned export command timeout')
                    for key, _ in selector.select(min(1, max(0, deadline - time.monotonic()))):
                        raw = os.read(key.fileobj.fileno(), 65536)
                        if not raw:
                            selector.unregister(key.fileobj)
                        elif key.data == 'stdout':
                            writer.write(raw)
                        else:
                            error.write(raw[:max(0, 262144 - stderr_count)])
                            stderr_count += len(raw)
            require(process.wait(timeout=max(0.01, deadline - time.monotonic())) == 0, 'Owned export command failed')
        except BaseException:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill(); process.wait()
            # Keep private error output on failure; successful commands leave no logs.
            error.flush()
            error_path = Path(error.name)
            retained = error_path.with_suffix('.failed')
            os.link(error_path, retained)
            raise
        finally:
            process.stdout.close(); process.stderr.close()


class Postgres:
    def __init__(self, request, diagnostics):
        self.pg, self.request, self.diagnostics = request['postgres'], request, diagnostics
        self.user = pwd.getpwnam('postgres')
        require(self.user.pw_uid != 0)
        socket = Path(self.pg['socketDirectory'])
        # Runtime PostgreSQL socket directories are normally postgres-owned 2775.
        for parent in reversed(socket.parents):
            info = parent.lstat()
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)
        info = socket.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid in (0, self.user.pw_uid) and not info.st_mode & 0o002)
        self.env = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'LC_ALL': 'C',
            'PGHOST': str(socket), 'PGPORT': str(self.pg['port']), 'PGUSER': 'postgres',
            'PGPASSFILE': '/dev/null', 'PGSERVICEFILE': '/dev/null', 'PGSYSCONFDIR': '/nonexistent',
            'PGAPPNAME': 'crew-reference-snapshot',
            'PGOPTIONS': '-c lock_timeout=10000 -c statement_timeout=1800000 '
                         '-c idle_in_transaction_session_timeout=60000 -c default_transaction_read_only=on'}
        self.binaries = {}
        versions = []
        for name in ('psql', 'pg_dump'):
            binary = Path(self.pg['binaryDirectory']) / name
            info = protected(binary)
            require(info.st_mode & 0o111 and not info.st_mode & 0o6000)
            self.binaries[name] = binary
            version = self.run([binary, '--version'], 512).decode('ascii')
            match = re.fullmatch(r'.* \(PostgreSQL\) ([0-9]+)(?:\.[0-9]+)*[^\n]*\n?', version)
            require(match is not None, 'Unknown PostgreSQL binary version')
            versions.append(int(match[1]))
        require(versions[0] == versions[1] and versions[0] >= 12)
        self.major = versions[0]

    def run(self, arguments, maximum, sink=None, timeout=60):
        output = io.BytesIO() if sink is None else sink
        owned_command(arguments, output, maximum, self.diagnostics, env=self.env, user=self.user, timeout=timeout)
        return output.getvalue() if sink is None else None

    def query(self, database, sql):
        raw = self.run([self.binaries['psql'], '-X', '--no-password', '--no-psqlrc',
                       '--set=ON_ERROR_STOP=1', '--tuples-only', '--no-align',
                       '--dbname=' + database, '--command=' + sql], 1024 * 1024)
        return json_read(raw)

    def identity(self):
        require(Path('/proc/sys/kernel/random/boot_id').read_text().strip() == self.request['bootId'], 'Boot changed')
        generation = self.request['generation']  # Canonical UUID, never interpolated unparsed input.
        record = self.query(self.pg['application'], """SELECT json_build_object(
          'systemIdentifier',(SELECT system_identifier::text FROM pg_control_system()),
          'serverVersion',current_setting('server_version'),
          'serverVersionNumber',current_setting('server_version_num')::int,
          'installationId',c.installation_id,'sourceInstance',c.instance_id,
          'phase',c.phase,'generation',c.generation,'createdAt',r.created_at,
          'completedAt',r.completed_at,
          'schemaVersions',(SELECT json_agg(version ORDER BY version) FROM birbcrew_ts.schema_versions),
          'databases',(SELECT json_agg(json_build_object('name',datname,'oid',oid,
             'encoding',pg_encoding_to_char(encoding),'collation',datcollate,'ctype',datctype) ORDER BY datname)
             FROM pg_database WHERE datname IN ('%s','%s','%s')))
          FROM birbcrew_ts.recovery_control c JOIN birbcrew_ts.recovery_runs r ON r.generation=c.generation
          WHERE c.singleton AND r.generation='%s'::uuid""" %
          (self.pg['application'], self.pg['persistence'], self.pg['visibility'], generation))
        require(type(record) is dict and record['systemIdentifier'] == self.pg['systemIdentifier']
            and record['serverVersionNumber'] // 10000 == self.major
            and record['installationId'] == self.request['installationId']
            and record['sourceInstance'] == self.request['sourceInstance']
            and record['generation'] == generation and record['phase'] == 'frozen'
            and record['completedAt'] is None, 'Frozen SQL identity differs')
        require(datetime.fromisoformat(record['createdAt']).utcoffset() is not None)
        schemas = record['schemaVersions']
        require(type(schemas) is list and schemas and all(type(n) is int and n > 0 for n in schemas))
        require({entry['name'] for entry in record['databases']} ==
                {self.pg[key] for key in ('application', 'persistence', 'visibility')})
        record['temporalDatabases'] = []
        for role in ('persistence', 'visibility'):
            temporal = self.query(self.pg[role], """SELECT json_build_object(
              'database',current_database(),'schemaVersions',(SELECT json_agg(json_build_object(
                'databaseName',to_jsonb(s)->>'db_name','currentVersion',to_jsonb(s)->>'curr_version',
                'minimumCompatibleVersion',to_jsonb(s)->>'min_compatible_version')
                ORDER BY to_jsonb(s)->>'db_name') FROM public.schema_version s))""")
            require(type(temporal) is dict and temporal['database'] == self.pg[role]
                    and type(temporal['schemaVersions']) is list and len(temporal['schemaVersions']) == 1,
                    'Temporal schema metadata differs')
            version = temporal['schemaVersions'][0]
            require(version['databaseName'] == self.pg[role] and all(type(version[key]) is str
                    and 0 < len(version[key]) <= 128 and version[key].isprintable()
                    for key in ('currentVersion', 'minimumCompatibleVersion')), 'Temporal schema version is unavailable')
            record['temporalDatabases'].append(temporal)
        return record

    def dump(self, database, sink, maximum, application=False):
        # pg_dump resets statement_timeout internally. Its owned process is also
        # bounded to one hour, in addition to bounded lock acquisition.
        self.run([self.binaries['pg_dump'], '--no-password', '--format=custom',
                  *(['--exclude-table-data=birbcrew_ts.provider_secrets',
                     '--exclude-table-data=birbcrew_ts.provider_validation_launches',
                     '--exclude-table-data=birbcrew_ts.provider_turn_launches'] if application else []),
                  '--lock-wait-timeout=10s', '--dbname=' + database], maximum, sink, timeout=3600)


def deployment_record(request):
    raw = small_file(Path(request['deploymentFile']), 4 * 1024 ** 2)
    value = json_read(raw)
    fields(value, 'version installationId hostname applicationCommit lockfileSha256 release runtime '
           'tools managedFiles servicesActivated runtimeQualified')
    require(type(value['version']) is int and value['version'] == 1
            and value['installationId'] == request['installationId'])
    require(re.fullmatch('[a-f0-9]{40}', value['applicationCommit']) is not None
            and re.fullmatch('[a-f0-9]{64}', value['lockfileSha256']) is not None)
    require(value['release'] == '/opt/crew/releases/' + value['applicationCommit']
            and value['runtime'] == '/opt/crew/runtime/' + value['applicationCommit'] + '/bin')
    require(type(value['hostname']) is str and re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,252}', value['hostname']))
    for key in ('servicesActivated', 'runtimeQualified'):
        require(type(value[key]) is bool)
    for key in ('tools', 'managedFiles'):
        require(type(value[key]) is dict and 0 < len(value[key]) <= 10000)
        for name, digest in value[key].items():
            require(type(name) is str and re.fullmatch(r'[A-Za-z0-9_@./-]{1,256}', name)
                    and not name.startswith('/') and '..' not in name.split('/')
                    and type(digest) is str and re.fullmatch('[a-f0-9]{64}', digest))
    return value


def workspace_identity(workspace, diagnostics):
    binary = Path('/usr/sbin/blkid')
    info = protected(binary)
    require(info.st_mode & 0o111)
    output = io.BytesIO()
    owned_command([binary, '-p', '-o', 'export', workspace['path']], output, 16384,
                  diagnostics, env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'}, timeout=60)
    values = dict(line.split('=', 1) for line in output.getvalue().decode('ascii').splitlines() if '=' in line)
    require(values.get('TYPE') == 'ext4' and values.get('UUID') == workspace['uuid'], 'Workspace UUID differs')


def capture(request_path, destination):
    require(os.getuid() == 0 and os.geteuid() == 0, 'Root capture required')
    os.umask(0o077)
    info = protected(request_path, private=True)
    require(stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= 1024 * 1024)
    request = schema(json_read(small_file(request_path, 1024 * 1024)))
    public_files, image_info = validate_paths(request_path, destination, request)
    diagnostic = Path(request['diagnosticsDirectory'])
    directory_fd = os.open(destination, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    created = []
    try:
        fcntl.flock(directory_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(not os.listdir(directory_fd), 'Generation must be empty')
        limits = request['limits']
        state_roots = [(Path(root['path']), 'state/' + root['id']) for root in request['stateRoots']]
        state = inspect_tree(state_roots, limits['stateBytes'], limits['stateFiles'])
        public = inspect_tree([(Path(name), 'public/roots/' + str(index)) for index, name in
                               enumerate(request['publicRoots'])] +
                              [(path, 'public/files/' + str(index)) for index, path in enumerate(public_files)],
                              limits['configurationBytes'], limits['stateFiles'], public=True)
        deployment = deployment_record(request)
        deployment_stamp = stamp(Path(request['deploymentFile']).stat())
        workspace_identity(request['workspace'], diagnostic)
        pg = Postgres(request, diagnostic)
        before = pg.identity()
        root_mapping = [{'id': root['id'], 'path': root['path'], 'uid': root['uid'], 'gid': root['gid'],
                         'archive': 'state/' + root['id']} for root in request['stateRoots']]

        @contextmanager
        def output(index):
            _, name, limit = ARTIFACTS[index]
            descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                 0o600, dir_fd=directory_fd)
            created.append(name)
            with os.fdopen(descriptor, 'wb') as stream:
                yield stream, limits[limit]
                stream.flush(); os.fsync(stream.fileno())
                require(os.fstat(stream.fileno()).st_size <= limits[limit])

        with output(0) as (stream, cap):
            pg.dump(request['postgres']['application'], stream, cap, application=True)
        with tempfile.TemporaryDirectory(dir=diagnostic, prefix='temporal-') as temporary:
            dumps = []
            spool_bytes = 0
            for role in ('persistence', 'visibility'):
                path = Path(temporary) / (role + '.pgdump')
                require(spool_bytes < limits['temporalBytes'], 'Temporal logical byte cap')
                with path.open('xb') as stream:
                    pg.dump(request['postgres'][role], stream, limits['temporalBytes'] - spool_bytes)
                spool_bytes += path.stat().st_size
                dumps.append((role, path))
            require(spool_bytes < limits['temporalBytes'], 'Temporal logical byte cap')
            with output(1) as (stream, cap):
                # Spool and final archive share this one live storage allowance.
                with archive_file(stream, cap - spool_bytes) as archive:
                    for role, path in dumps:
                        add_regular(archive, path, 'databases/' + role + '.pgdump', path.stat())
                    metadata(archive, 'metadata.json', {'version': 1, 'postgres': before,
                        'persistence': request['postgres']['persistence'], 'visibility': request['postgres']['visibility']})
        with output(2) as (stream, cap):
            with archive_file(stream, cap) as archive:
                image_sha = add_regular(archive, Path(request['workspace']['path']), 'workspace/image.ext4',
                                        image_info, hash_bytes=True)
                add_tree(archive, state)
                raw_image = {**request['workspace'], 'sha256': image_sha}
                metadata(archive, 'metadata.json', {'version': 1, 'generation': request['generation'],
                        'workspace': raw_image, 'stateRoots': root_mapping})
        release = platform.freedesktop_os_release()
        require(release.get('ID') == 'ubuntu', 'Reference Ubuntu host required')
        with output(3) as (stream, cap):
            with archive_file(stream, cap) as archive:
                add_tree(archive, public)
                metadata(archive, 'deployment.json', deployment)
                metadata(archive, 'metadata.json', {'version': 1,
                    'installationId': request['installationId'], 'sourceInstance': request['sourceInstance'],
                    'generation': request['generation'], 'createdAt': before['createdAt'],
                    'imageReference': request['imageReference'], 'postgres': before, 'workspace': raw_image,
                    'stateRoots': root_mapping, 'publicRoots': request['publicRoots'],
                    'publicFiles': [str(path) for path in public_files],
                    'host': {'bootId': request['bootId'], 'kernel': platform.release(),
                             'architecture': platform.machine(), 'os': {key: release.get(key) for key in
                                 ('ID', 'VERSION_ID', 'VERSION_CODENAME', 'PRETTY_NAME')}}})
        require(pg.identity() == before, 'SQL identity changed during capture')
        workspace_identity(request['workspace'], diagnostic)
        require(stamp(Path(request['workspace']['path']).stat()) == stamp(image_info), 'Workspace changed')
        require(stamp(Path(request['deploymentFile']).stat()) == deployment_stamp, 'Deployment changed')
        for path, _, expected in state + public:
            require(stamp(path.lstat()) == stamp(expected), 'Source tree changed')
        os.fsync(directory_fd)
        return [{'kind': kind, 'file': name} for kind, name, _ in ARTIFACTS]
    except BaseException:
        for name in created:
            os.unlink(name, dir_fd=directory_fd)
        os.fsync(directory_fd)
        # The private diagnostic directory was validated before any exports.
        with tempfile.NamedTemporaryFile(dir=diagnostic, prefix='capture-', suffix='.log', delete=False) as log:
            os.fchmod(log.fileno(), 0o600)
            log.write(traceback.format_exc().encode('utf-8', errors='replace')[-65536:])
            log.flush(); os.fsync(log.fileno())
        raise
    finally:
        os.close(directory_fd)


class CaptureInterrupted(BaseException):
    pass


def interrupted(signum, frame):
    # selectors catches InterruptedError and silently retries the system call.
    # A distinct exception must unwind the owned export and reap its child.
    raise CaptureInterrupted('Capture interrupted')


def main():
    for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(signum, interrupted)
    class QuietParser(argparse.ArgumentParser):
        def error(self, message):
            raise ValueError('Invalid command line')

    parser = QuietParser(description=__doc__)
    parser.add_argument('--request', required=True, type=Path)
    parser.add_argument('--destination', required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(capture(args.request, args.destination)))


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        print('Reference capture failed; generation is incomplete; retained backups were not changed', file=sys.stderr)
        raise SystemExit(1)
