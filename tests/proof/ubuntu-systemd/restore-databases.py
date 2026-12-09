"""Import real captured dumps on a distinct, closed, owned PostgreSQL cluster."""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import time
import uuid

base = Path('/opt/crew-owned-proof')
program = base / 'authority-programs/deploy/vm/restore-databases.py'
spec = importlib.util.spec_from_file_location('owned_restore_databases', program)
restore = importlib.util.module_from_spec(spec); spec.loader.exec_module(restore)
owner = Path('/var/lib/crew/owned-database-restore'); owner.mkdir(mode=0o700)
stage = Path('/var/lib/crew/owned-restore-stage/good')
source = json.loads((base / 'capture-request.json').read_text())
frozen = json.loads((base / 'capture-sql.json').read_text())
log = owner / 'proof.log'


def run(*command):
    with log.open('ab') as output:
        result = subprocess.run(command, stdout=output, stderr=output, timeout=120)
    assert result.returncode == 0, 'Owned database restore tool failed; inspect private proof log'


run('pg_createcluster', '16', 'owned_restore', '--port=55432')
with Path('/etc/postgresql/16/owned_restore/postgresql.conf').open('a') as configuration:
    # This import primitive needs only the peer-authenticated local socket.
    configuration.write("\nlisten_addresses = ''\n"); configuration.flush(); os.fsync(configuration.fileno())
run('pg_ctlcluster', '16', 'owned_restore', 'start')
run('runuser', '--user', 'postgres', '--', '/usr/lib/postgresql/16/bin/psql', '-X', '-p', '55432',
    '--set=ON_ERROR_STOP=1', '--command=CREATE ROLE root SUPERUSER LOGIN; CREATE ROLE crew_temporal LOGIN;')
identity = subprocess.check_output(['/usr/lib/postgresql/16/bin/psql', '-X', '-At', '-p', '55432',
    '--dbname=postgres', '--command=SELECT system_identifier FROM pg_control_system()']).decode().strip()
assert identity != source['postgres']['systemIdentifier']
operation = str(uuid.uuid4())
request = {'version': 1, 'operationId': operation, 'stageDirectory': str(stage),
    'manifestSha256': hashlib.sha256((stage / 'manifest.json').read_bytes()).hexdigest(),
    'postgres': {'socketDirectory': '/run/postgresql', 'port': 55432,
        'binaryDirectory': '/usr/lib/postgresql/16/bin', 'systemIdentifier': identity},
    'owners': {'application': 'root', 'temporal': 'crew_temporal'}, 'sqlBytes': 64 * 1024**2}
request_path = owner / 'request.json'; request_path.write_text(json.dumps(request)); request_path.chmod(0o600)
inhibit = Path('/var/lib/crew/backup-capture/inhibit')
assert not inhibit.exists()
inhibition = {'version': 1, 'kind': 'restore', 'operationId': operation, 'installationId': source['installationId'],
    'generation': frozen['generation'], 'manifestSha256': request['manifestSha256'], 'targetSystemIdentifier': identity}


def set_inhibit(value):
    inhibit.write_text(json.dumps(value)); inhibit.chmod(0o600)
    with inhibit.open('rb') as stream: os.fsync(stream.fileno())


def refused(path=request_path):
    try:
        restore.restore(path)
    except ValueError:
        return
    raise AssertionError('Unsafe database restore must be refused')


def failure(call):
    try:
        call()
    except ValueError:
        return
    raise AssertionError('Unsafe target mutation must fail')


try:
    set_inhibit({**inhibition, 'operationId': str(uuid.uuid4())}); refused()
    set_inhibit(inhibition)
    original_request = {**request, 'postgres': {**request['postgres'], 'port': 5432,
        'systemIdentifier': source['postgres']['systemIdentifier']}}
    source_path = owner / 'source.json'; source_path.write_text(json.dumps(original_request)); source_path.chmod(0o600)
    refused(source_path)
    descriptor = os.open(inhibit.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        pg = restore.TargetPostgres(request['postgres'], descriptor, owner)
        # Refusing a foreign final name must leave its OID and data intact.
        pg.query('postgres', 'CREATE DATABASE crew_source')
        pg.query('crew_source', 'CREATE TABLE owned_sentinel(value text); INSERT INTO owned_sentinel VALUES (\'keep\')')
        before = pg.databases(['crew_source']); refused()
        assert pg.databases(['crew_source']) == before and pg.query('crew_source', 'SELECT to_json(value) FROM owned_sentinel') == 'keep'
        pg.query('postgres', 'DROP DATABASE crew_source')  # Only this proof-created sentinel.
        # A corrupt dump must fail before creating any target database.
        dump = stage / 'application.pgdump'; saved = dump.read_bytes()
        try:
            dump.write_bytes(saved + b'corrupt'); refused()
            assert pg.databases(['crew_source', 'temporal_source', 'visibility_source']) == []
        finally:
            dump.write_bytes(saved)
        # The decoder's output cap must leave the actual target empty and remove SQL staging files.
        pg.query('postgres', 'CREATE DATABASE owned_decode_failure')
        pg.query('owned_decode_failure', 'CREATE SCHEMA pgcustom')
        failure(lambda: pg.empty('owned_decode_failure'))
        pg.query('owned_decode_failure', 'DROP SCHEMA pgcustom')
        failure(lambda: pg.load('owned_decode_failure', dump, 'owned-test', 64))
        pg.empty('owned_decode_failure'); assert not list(owner.glob('restore-*.sql'))
        pg.query('postgres', 'DROP DATABASE owned_decode_failure')
        # Prove PostgreSQL rolls back all renames when a later rename fails.
        pg.query('postgres', 'CREATE DATABASE owned_rename_a'); pg.query('postgres', 'CREATE DATABASE owned_rename_b')
        failure(lambda: pg.query('postgres', 'BEGIN; ALTER DATABASE owned_rename_a RENAME TO owned_renamed; ALTER DATABASE owned_rename_b RENAME TO postgres; COMMIT;'))
        assert len(pg.databases(['owned_rename_a', 'owned_rename_b'])) == 2 and not pg.databases(['owned_renamed'])
        pg.query('postgres', 'DROP DATABASE owned_rename_a'); pg.query('postgres', 'DROP DATABASE owned_rename_b')
        # Drop only the reply from the actual CREATE DATABASE command. No SQL
        # state or ownership evidence is manufactured by this fault wrapper.
        prefix = 'crew_restore_' + operation.replace('-', '')
        first_name = prefix + '_application'
        actual_command = restore.TargetPostgres.command
        dropped = False
        def lose_creation_reply(connection, arguments):
            global dropped
            value = actual_command(connection, arguments)
            if arguments[-1].startswith('--command=CREATE DATABASE "' + first_name + '"'):
                dropped = True
                raise ConnectionError('Owned lost database-creation reply')
            return value
        restore.TargetPostgres.command = lose_creation_reply
        try:
            try:
                restore.restore(request_path)
            except ConnectionError:
                assert dropped
            else:
                raise AssertionError('Owned creation reply was not dropped')
        finally:
            restore.TargetPostgres.command = actual_command
        created = pg.databases([first_name])
        assert len(created) == 1 and created[0]['comment'] is None
        assert created[0]['owner'] == 'crew_restore_owner_' + operation.replace('-', '')
        created_oid = created[0]['oid']
        # Kill only the owned coordinator after its first actual import commits.
        # Its current decoder/SQL child retains the global flock until it exits.
        with log.open('ab') as output:
            child = subprocess.Popen(['/usr/bin/python3', str(program), '--request', str(request_path)], stdout=output, stderr=output)
            try:
                deadline = time.monotonic() + 120
                while True:
                    values = pg.databases([first_name, prefix + '_persistence'])
                    complete = next((item for item in values if item['name'] == first_name and item['comment'] and not item['comment'].endswith(':creating')), None)
                    if complete:
                        try:
                            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            pass
                        else:
                            raise AssertionError('Concurrent restore operation was not excluded')
                        os.kill(child.pid, signal.SIGSTOP)
                        os.kill(child.pid, signal.SIGKILL)
                        assert child.wait(timeout=10) == -signal.SIGKILL
                        first_oid = complete['oid']; assert first_oid == created_oid; break
                    assert child.poll() is None and time.monotonic() < deadline, 'Import completed without interruption observation'
                    time.sleep(0.01)
            finally:
                if child.poll() is None: child.kill(); child.wait(timeout=10)
        deadline = time.monotonic() + 120
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB); break
            except BlockingIOError:
                assert time.monotonic() < deadline; time.sleep(0.05)
        fcntl.flock(descriptor, fcntl.LOCK_UN)
        assert not pg.databases(['crew_source', 'temporal_source', 'visibility_source'])
        result = restore.restore(request_path)
        assert result == {'generation': frozen['generation'], 'restored': True, 'replayed': False, 'targetSystemIdentifier': identity}
        final = pg.databases(['crew_source', 'temporal_source', 'visibility_source'])
        assert next(item['oid'] for item in final if item['name'] == 'crew_source') == first_oid
        assert pg.query('crew_source', 'SELECT to_json(member_id) FROM birbcrew_ts.members') == frozen['memberId']
        assert pg.query('crew_source', "SELECT to_json(phase) FROM birbcrew_ts.recovery_control") == 'frozen'
        for database in ['temporal_source', 'visibility_source']:
            source_versions = subprocess.check_output(['/usr/lib/postgresql/16/bin/psql', '-X', '-At', '--dbname=' + database,
                '--command=SELECT row_to_json(s) FROM public.schema_version s']).decode().strip()
            assert pg.query(database, 'SELECT row_to_json(s) FROM public.schema_version s') == json.loads(source_versions)
        assert restore.restore(request_path)['replayed'] is True
        assert pg.databases(['crew_source', 'temporal_source', 'visibility_source']) == final
        assert not pg.databases([prefix + '_' + name for name in ['application', 'persistence', 'visibility']])
        assert pg.query('postgres', "SELECT count(*) FROM pg_roles WHERE rolname='crew_restore_owner_" + operation.replace('-', '') + "'") == 0
        assert json.loads(inhibit.read_text()) == inhibition
        restore.closed_target(source['installationId'])
    finally:
        os.close(descriptor)
finally:
    # This is the exact inhibit this owned proof created, never another operation's.
    assert json.loads(inhibit.read_text()) == inhibition
    inhibit.unlink()
    run('pg_ctlcluster', '16', 'owned_restore', 'stop')
(base / 'restore-databases-evidence.json').write_text(json.dumps({
    'distinctTargetCluster': True, 'actualThreeCapturedDatabasesRestored': True,
    'actualCrewAndTemporalReadback': True, 'dispatchAndPublicServicesStayedClosed': True,
    'sourceClusterForeignInhibitForeignDatabaseAndCorruptionRefused': True,
    'boundedDecoderFailureLeftEmptyDatabase': True, 'failedRenameTransactionRolledBack': True,
    'interruptedCoordinatorResumedWithoutReimport': True, 'completedReplayPreservedDatabaseOids': True,
    'lostDatabaseCreationReplyRecovered': True,
    'scope': 'database_import_primitive', 'sourceFencingAndActivation': 'not_exercised'}))
