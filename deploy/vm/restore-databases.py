#!/usr/bin/env python3
"""Import staged Crew/Temporal databases on a closed, different PostgreSQL cluster.

A trusted restore coordinator creates the private restore inhibit and request.
Imports use private operation database names. Data and completion comments commit
in one transaction; the three final names are published in one transaction.
No existing foreign database is dropped or replaced.
"""
import argparse
import fcntl
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import pwd
import re
import selectors
import stat
import subprocess
import sys
import tempfile
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from service_inventory import installed_inventory, stopped_units


def sibling(name):
    spec = importlib.util.spec_from_file_location('crew_database_restore_' + name.replace('-', '_'),
                                                 Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module


files, host = sibling('capture-files'), sibling('capture-host')
require = files.require
MIB = 1024 ** 2


def root_json(path, maximum=MIB):
    info = files.protected(path, private=True)
    require(stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= maximum)
    return files.json_read(files.small_file(path, maximum))


def identifier(value):
    require(type(value) is str and re.fullmatch('[a-z][a-z0-9_]{0,62}', value))
    return '"' + value + '"'


def literal(value):
    require(type(value) is str and len(value) <= 1024 and '\x00' not in value)
    return "'" + value.replace("'", "''") + "'"


def closed_target(installation):
    files.protected(Path('/var/lib/crew/deployment.json'))
    deployment = files.deployment_record({'installationId': installation, 'deploymentFile': '/var/lib/crew/deployment.json'})
    inventory = installed_inventory(deployment)
    for unit in stopped_units(inventory) + ['crew-caddy.service', 'crew-backup-upload.service']:
        host.assert_unit_closed(unit)
    require(not Path('/run/crew-backup-capture/hold.env').exists())
    writers = {entry['uid'] for entry in inventory['services'] if entry['uid'] != 0}
    writers.add(inventory['execution']['uid'])
    for path in Path('/proc').iterdir():
        if not path.name.isdigit():
            continue
        try:
            status = (path / 'status').read_text()
        except FileNotFoundError:
            continue
        uids = next((set(map(int, line.split()[1:])) for line in status.splitlines() if line.startswith('Uid:')), set())
        require(not writers.intersection(uids), 'A target service account still has a process')


class TargetPostgres:
    def __init__(self, configuration, descriptor, diagnostics):
        files.fields(configuration, 'socketDirectory port binaryDirectory systemIdentifier')
        socket = files.path_value(configuration['socketDirectory'])
        postgres = pwd.getpwnam('postgres')
        for parent in reversed(socket.parents):
            info = parent.lstat(); require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)
        info = socket.lstat(); require(stat.S_ISDIR(info.st_mode) and info.st_uid in (0, postgres.pw_uid) and not info.st_mode & 0o002)
        files.integer(configuration['port'], 1, 65535)
        require(type(configuration['systemIdentifier']) is str and re.fullmatch('[1-9][0-9]{0,19}', configuration['systemIdentifier']))
        self.descriptor, self.diagnostics = descriptor, diagnostics
        self.env = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'LC_ALL': 'C', 'PGHOST': str(socket),
            'PGPORT': str(configuration['port']), 'PGUSER': 'root', 'PGPASSFILE': '/dev/null',
            'PGSERVICEFILE': '/dev/null', 'PGSYSCONFDIR': '/nonexistent', 'PGAPPNAME': 'crew-reference-database-restore',
            'PGCONNECT_TIMEOUT': '10',
            'PGOPTIONS': '-c lock_timeout=10000 -c statement_timeout=3600000 -c idle_in_transaction_session_timeout=60000'}
        self.psql, self.restore = [files.path_value(configuration['binaryDirectory']) / name for name in ('psql', 'pg_restore')]
        for path in (self.psql, self.restore):
            mode = files.protected(path).st_mode
            require(mode & 0o111 and not mode & 0o6000)
        actual = self.query('postgres', "SELECT json_build_object('systemIdentifier',(SELECT system_identifier::text FROM pg_control_system()),'major',current_setting('server_version_num')::int/10000,'root',current_user='root' AND session_user='root')")
        require(actual['root'] and actual['systemIdentifier'] == configuration['systemIdentifier'])
        self.identity, self.major = actual['systemIdentifier'], actual['major']
        for path in (self.psql, self.restore):
            version = self.command([path, '--version']).decode()
            require(int(re.search(r'\(PostgreSQL\) (\d+)', version)[1]) == self.major)

    def command(self, arguments):
        output = io.BytesIO()
        self.run(arguments, output, MIB)
        return output.getvalue()

    def run(self, arguments, sink, maximum):
        # Children retain the target-global lock even if their coordinator dies.
        with tempfile.NamedTemporaryFile(dir=self.diagnostics, prefix='database-', suffix='.log') as error:
            process = subprocess.Popen([str(item) for item in arguments], stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env, cwd='/', pass_fds=(self.descriptor,))
            deadline, stderr_count = time.monotonic() + 3600, 0
            writer = files.BoundWriter(sink, maximum)
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(process.stdout, selectors.EVENT_READ, 'stdout')
                    selector.register(process.stderr, selectors.EVENT_READ, 'stderr')
                    while selector.get_map():
                        require(time.monotonic() < deadline, 'Database tool timed out')
                        for key, _ in selector.select(min(1, max(0, deadline - time.monotonic()))):
                            data = os.read(key.fileobj.fileno(), 65536)
                            if not data: selector.unregister(key.fileobj)
                            elif key.data == 'stdout': writer.write(data)
                            else:
                                error.write(data[:max(0, 262144 - stderr_count)]); stderr_count += len(data)
                require(process.wait(timeout=max(0.01, deadline - time.monotonic())) == 0, 'Database tool failed')
            except BaseException:
                if process.poll() is None:
                    process.terminate()
                    try: process.wait(timeout=5)
                    except subprocess.TimeoutExpired: process.kill(); process.wait()
                error.flush(); os.link(error.name, error.name + '.failed')
                raise
            finally:
                process.stdout.close(); process.stderr.close()

    def query(self, database, sql):
        identifier(database)
        value = self.command([self.psql, '-X', '--quiet', '--no-password', '--set=ON_ERROR_STOP=1', '--tuples-only', '--no-align',
                              '--dbname=' + database, '--command=' + sql]).decode().strip()
        return files.json_read(value) if value else None

    def databases(self, names):
        return self.query('postgres', "SELECT coalesce(json_agg(json_build_object('name',datname,'oid',oid,'owner',pg_get_userbyid(datdba),'encoding',pg_encoding_to_char(encoding),'collation',datcollate,'ctype',datctype,'comment',shobj_description(oid,'pg_database'))),'[]'::json) FROM pg_database WHERE datname IN (" + ','.join(literal(name) for name in names) + ')')

    def no_clients(self, names):
        count = self.query('postgres', "SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend' AND datname IN (" + ','.join(literal(name) for name in names) + ')')
        require(count == 0, 'A restore database has another client')

    def load(self, name, dump, marker, maximum, owner=None):
        with tempfile.NamedTemporaryFile(dir=self.diagnostics, prefix='restore-', suffix='.sql', delete=False) as sql:
            path = Path(sql.name)
            try:
                # Reserve the declared expansion budget before decoding, then
                # bound both streams and elapsed time while retaining the lock.
                os.posix_fallocate(sql.fileno(), 0, maximum)
                self.run([self.restore, '--exit-on-error', '--file=-', dump], sql, maximum)
                sql.truncate(sql.tell())
                sql.flush(); os.fsync(sql.fileno())
                completion = 'COMMENT ON DATABASE ' + identifier(name) + ' IS ' + literal(marker)
                if owner is not None:
                    completion += '; ALTER DATABASE ' + identifier(name) + ' OWNER TO ' + identifier(owner)
                self.command([self.psql, '-X', '--quiet', '--no-password', '--set=ON_ERROR_STOP=1', '--single-transaction',
                    '--dbname=' + name, '--file=' + str(path), '--command=' + completion])
            finally:
                path.unlink(missing_ok=True)

    def empty(self, database):
        require(self.query(database, "SELECT count(*) FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','pg_toast','information_schema','public')") == 0)
        require(self.query(database, "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'") == 0,
                'Unfinished staging database contains data')

    def operation_owner(self, name, marker):
        # Unlike CREATE DATABASE, role creation and its ownership marker can
        # commit together. A database's initial owner then identifies even a
        # CREATE DATABASE whose successful reply was lost.
        row = self.query('postgres', "SELECT json_build_object('safe',NOT (rolsuper OR rolinherit OR rolcreaterole OR rolcreatedb OR rolcanlogin OR rolreplication OR rolbypassrls), 'comment',shobj_description(oid,'pg_authid')) FROM pg_roles WHERE rolname=" + literal(name))
        if row is None:
            self.query('postgres', 'BEGIN; CREATE ROLE ' + identifier(name) + ' NOLOGIN NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; COMMENT ON ROLE ' + identifier(name) + ' IS ' + literal(marker) + '; COMMIT;')
        else:
            require(row == {'safe': True, 'comment': marker}, 'Foreign restore operation role')

    def verify(self, database, role, source, generation):
        if role == 'application':
            actual = self.query(database, """SELECT json_build_object('installationId',c.installation_id,
                'sourceInstance',c.instance_id,'generation',c.generation,'phase',c.phase,
                'completedAt',r.completed_at,'schemaVersions',(SELECT json_agg(version ORDER BY version)
                FROM birbcrew_ts.schema_versions),'maintenance',(SELECT phase FROM birbcrew_ts.installation_maintenance WHERE singleton))
                FROM birbcrew_ts.recovery_control c JOIN birbcrew_ts.recovery_runs r ON r.generation=c.generation WHERE c.singleton""")
            require(actual == {'installationId': source['installationId'], 'sourceInstance': source['sourceInstance'],
                'generation': generation, 'phase': 'frozen', 'completedAt': None,
                'schemaVersions': source['schemaVersions'], 'maintenance': 'held'}, 'Restored Crew SQL identity differs')
        else:
            actual = self.query(database, """SELECT json_agg(json_build_object(
                'databaseName',to_jsonb(s)->>'db_name','currentVersion',to_jsonb(s)->>'curr_version',
                'minimumCompatibleVersion',to_jsonb(s)->>'min_compatible_version')
                ORDER BY to_jsonb(s)->>'db_name') FROM public.schema_version s""")
            expected = source['temporalDatabases'][0 if role == 'persistence' else 1]['schemaVersions']
            require(actual == expected, 'Restored Temporal schema differs')


def restore(request_path, lock_descriptor=None):
    require(os.getuid() == 0 and os.geteuid() == 0)
    os.umask(0o077)
    request = root_json(request_path)
    files.fields(request, 'version operationId stageDirectory manifestSha256 postgres owners sqlBytes')
    require(type(request['version']) is int and request['version'] == 1); files.identifier(request['operationId'])
    files.integer(request['sqlBytes'], MIB, files.TIB)
    files.fields(request['owners'], 'application temporal')
    for owner in request['owners'].values(): identifier(owner)
    stage = files.path_value(request['stageDirectory']); files.protected(stage, directory=True, private=True)
    layout = root_json(stage / 'layout.json', 64 * MIB)
    files.protected(stage / 'manifest.json', private=True)
    manifest_bytes = files.small_file(stage / 'manifest.json', 4 * MIB)
    require(hashlib.sha256(manifest_bytes).hexdigest() == request['manifestSha256'] == layout['manifestSha256'])
    manifest = files.json_read(manifest_bytes); installation, generation = manifest['installation'], manifest['generation']
    files.identifier(installation); files.identifier(generation)
    source = layout['archives']['configuration']['metadata']['postgres']
    require(source['installationId'] == installation and source['generation'] == generation and source['phase'] == 'frozen')
    root = request_path.parent; files.protected(root, directory=True, private=True)
    inhibit_path = Path('/var/lib/crew/backup-capture/inhibit')
    files.protected(inhibit_path.parent, directory=True, private=True)
    # Every restore operation and its tool children contend on one target lock.
    descriptor = (os.open(inhibit_path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                  if lock_descriptor is None else lock_descriptor)
    try:
        named, pinned = inhibit_path.parent.stat(), os.fstat(descriptor)
        require(stat.S_ISDIR(pinned.st_mode) and (named.st_dev, named.st_ino) == (pinned.st_dev, pinned.st_ino))
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        pg = TargetPostgres(request['postgres'], descriptor, root)
        require(pg.identity != source['systemIdentifier'], 'Original source cluster cannot be restored in place')
        require(pg.major == source['serverVersionNumber'] // 10000)
        inhibit = {'version': 1, 'kind': 'restore', 'operationId': request['operationId'], 'installationId': installation,
                   'generation': generation, 'manifestSha256': request['manifestSha256'], 'targetSystemIdentifier': pg.identity}
        require(root_json(inhibit_path) == inhibit, 'Target restore inhibit differs')
        closed_target(installation)
        role = pg.query('postgres', "SELECT count(*) FROM pg_roles WHERE rolname IN (" + ','.join(literal(name) for name in set(request['owners'].values())) + ')')
        require(role == len(set(request['owners'].values())))
        temporal = layout['archives']['temporal']['metadata']
        captured = {item['name']: item for item in source['databases']}
        application = next(name for name in captured if name not in (temporal['persistence'], temporal['visibility']))
        targets = [('application', application, stage / 'application.pgdump'),
                   ('persistence', temporal['persistence'], stage / 'temporal/databases/persistence.pgdump'),
                   ('visibility', temporal['visibility'], stage / 'temporal/databases/visibility.pgdump')]
        prefix = 'crew_restore_' + request['operationId'].replace('-', '')
        marker = 'crew-restore-v1:' + request['operationId'] + ':' + hashlib.sha256(files.canonical(request)).hexdigest()
        temporary = {role: prefix + '_' + role for role, _, _ in targets}
        names = [name for _, name, _ in targets]
        require(len(set(names)) == 3 and len(captured) == 3)
        for name in names: identifier(name)
        # Validate every staged dump before the first target mutation, including replay.
        for role, name, dump in targets:
            files.protected(dump, private=True)
            if role == 'application':
                expected = next(item['sha256'] for item in manifest['artifacts'] if item['kind'] == 'application-postgres')
            else:
                expected = next(item['sha256'] for item in layout['archives']['temporal']['entries'] if item['path'] == 'databases/' + role + '.pgdump')
            with files.read_file(dump) as stream: require(hashlib.file_digest(stream, 'sha256').hexdigest() == expected)
        pg.no_clients(names + list(temporary.values()))
        existing = {item['name']: item for item in pg.databases(names)}
        if existing:
            require(set(existing) == set(names) and all(item['comment'] == marker for item in existing.values()), 'Existing target databases are not this completed restore')
        operation_owner = 'crew_restore_owner_' + request['operationId'].replace('-', '')
        require(operation_owner not in request['owners'].values())
        if not existing:
            pg.operation_owner(operation_owner, marker)
        for role, name, dump in targets:
            info = captured[name]; temporary_name = temporary[role]; identifier(temporary_name)
            owner = request['owners']['application' if role == 'application' else 'temporal']
            if existing:
                require(existing[name]['owner'] == owner and all(existing[name][key] == info[key] for key in ('encoding', 'collation', 'ctype')))
                pg.verify(name, role, source, generation)
                continue
            found = pg.databases([temporary_name])
            if not found:
                pg.query('postgres', 'CREATE DATABASE ' + identifier(temporary_name) + ' WITH TEMPLATE template0 OWNER ' + identifier(operation_owner)
                    + ' ENCODING ' + literal(info['encoding']) + ' LC_COLLATE ' + literal(info['collation']) + ' LC_CTYPE ' + literal(info['ctype']))
            else:
                require((found[0]['owner'], found[0]['comment']) in ((owner, marker), (operation_owner, None)), 'Foreign restore staging database')
            actual = pg.databases([temporary_name])[0]
            require(all(actual[key] == info[key] for key in ('encoding', 'collation', 'ctype')))
            if actual['comment'] != marker:
                pg.empty(temporary_name)
                pg.no_clients([temporary_name]); pg.load(temporary_name, dump, marker, request['sqlBytes'], owner)
            pg.verify(temporary_name, role, source, generation)
        pg.no_clients(names + list(temporary.values())); closed_target(installation)
        require(root_json(inhibit_path) == inhibit, 'Target restore inhibit changed')
        if existing:
            return {'generation': generation, 'restored': True, 'replayed': True, 'targetSystemIdentifier': pg.identity}
        statement = 'BEGIN; ' + ' '.join('ALTER DATABASE ' + identifier(temporary[role]) + ' RENAME TO ' + identifier(name) + ';' for role, name, _ in targets) + ' DROP ROLE ' + identifier(operation_owner) + '; COMMIT;'
        pg.query('postgres', statement)
        return {'generation': generation, 'restored': True, 'replayed': False, 'targetSystemIdentifier': pg.identity}
    finally:
        if lock_descriptor is None: os.close(descriptor)


if __name__ == '__main__':
    try:
        parser = argparse.ArgumentParser(description=__doc__); parser.add_argument('--request', required=True, type=Path)
        arguments = parser.parse_args(); print(files.canonical(restore(arguments.request)).decode(), end='')
    except Exception:
        sys.stderr.write('{"status":"held","code":"database_restore_refused"}\n'); sys.exit(1)
