#!/usr/bin/env python3
"""Private Root host observations for the reference capture coordinator."""
import argparse
import ctypes
import errno
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import signal
import shutil
import stat
import subprocess
import sys
import tempfile
import traceback

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from accounts import declaration
from service_inventory import installed_inventory, stopped_units


def sibling(name):
    spec = importlib.util.spec_from_file_location('crew_capture_' + name.replace('-', '_'),
                                                 Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


files = sibling('capture-files')
workspace = sibling('workspace-filesystem')
require = files.require
source_lock_verified = False


def command(*arguments, allowed=(0,), timeout=180):
    result = subprocess.run(arguments, stdin=subprocess.DEVNULL, capture_output=True,
        env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8', 'LC_ALL': 'C'}, timeout=timeout,
        pass_fds=(3,) if source_lock_verified else ())
    if result.returncode not in allowed or len(result.stdout) > 1024 * 1024:
        raise RuntimeError('Host operation failed: ' + result.stderr[-65536:].decode('utf-8', errors='replace'))
    return result


def root_json(path, *, private=False, maximum=1024 * 1024):
    info = files.protected(path, private=private)
    require(info.st_size <= maximum)
    if private:
        require(stat.S_IMODE(info.st_mode) == 0o600)
    return files.json_read(files.small_file(path, maximum))


def unit_observation(unit, allow_transition=False):
    require(type(unit) is str and re.fullmatch(r'[A-Za-z0-9@_.-]{1,200}\.service', unit))
    result = command('/usr/bin/systemctl', 'show', unit,
        '--property=LoadState,ActiveState,SubState,MainPID,ControlPID,ControlGroup,User,FragmentPath,DropInPaths',
        allowed=(0, 1))
    values = dict(line.split('=', 1) for line in result.stdout.decode().splitlines() if '=' in line)
    require(values.get('LoadState') == 'loaded', 'Declared service is not installed')
    require(values.get('ActiveState') in ('active', 'inactive', 'failed') or allow_transition,
            'Service is transitioning')
    require(values.get('MainPID', '').isdigit() and values.get('ControlPID', '').isdigit())
    require(values.get('ControlPID') == '0' or allow_transition, 'Service control operation is running')
    account = values.get('User') or 'root'
    user = pwd.getpwuid(int(account)) if account.isascii() and account.isdigit() else pwd.getpwnam(account)
    uid, account = user.pw_uid, user.pw_name
    fragment = Path(values['FragmentPath'])
    files.protected(fragment)
    # A baseline pins every effective drop-in too, including local operator
    # additions. Whitespace in an effective fragment path is unsupported.
    paths = [fragment] + [Path(name) for name in values.get('DropInPaths', '').split()]
    pins = []
    for path in paths:
        files.protected(path)
        pins.append({'path': str(path), 'sha256': hashlib.sha256(files.small_file(path, 1024 * 1024)).hexdigest()})
    return {'unit': unit, 'account': account, 'uid': uid, 'active': values['ActiveState'] == 'active',
            'mainPid': int(values['MainPID']), 'controlGroup': values.get('ControlGroup', ''), 'files': pins}


def assert_unit_closed(unit):
    value = unit_observation(unit)
    require(not value['active'] and value['mainPid'] == 0, 'A service is still running')
    group = value['controlGroup']
    if group:
        require(group.startswith('/') and '..' not in Path(group).parts)
        events = Path('/sys/fs/cgroup') / group.lstrip('/') / 'cgroup.events'
        if events.exists():
            require(dict(line.split() for line in events.read_text().splitlines()).get('populated') == '0',
                    'Service descendants remain')
    return value


def describe(configuration_path, allow_maintenance=False):
    configuration = root_json(configuration_path, private=True)
    require(type(configuration.get('version')) is int and configuration['version'] == 1)
    files.identifier(configuration['installationId'])
    deployment_path = Path('/var/lib/crew/deployment.json')
    files.protected(deployment_path)
    deployment = files.deployment_record({'installationId': configuration['installationId'],
                                          'deploymentFile': str(deployment_path)})
    inventory = installed_inventory(deployment)
    accounts_path = Path('/usr/lib/sysusers.d/crew.conf')
    files.protected(accounts_path)
    account_bytes = files.small_file(accounts_path, 65536)
    require(hashlib.sha256(account_bytes).hexdigest() == deployment['managedFiles'].get('usr/lib/sysusers.d/crew.conf'))
    accounts, _, _ = declaration(accounts_path)
    plan_path = files.path_value(configuration['workspacePlan'])
    plan = workspace.read_plan(plan_path)
    require(plan['installationId'] == configuration['installationId'])
    units = stopped_units(inventory)
    roles = {entry['unit']: entry['role'] for entry in inventory['services']}
    roles[inventory['execution']['systemUnit']] = 'execution'
    units.extend(entry['unit'] for entry in inventory['services'] if entry['role'] == 'storage')
    require(type(configuration['additionalConsumers']) is list and len(configuration['additionalConsumers']) <= 128)
    for extra in configuration['additionalConsumers']:
        files.fields(extra, 'unit account')
        require(extra['unit'] not in units and extra['account'] != 'root')
        # A personal account with unrelated running processes cannot safely be
        # treated as an exclusively managed SDK service account.
        require(pwd.getpwnam(extra['account']).pw_uid >= 1000)
        units.append(extra['unit'])
        roles[extra['unit']] = 'additional'
    baseline = [{**unit_observation(unit, allow_transition=allow_maintenance and roles[unit] == 'maintenance'),
                 'role': roles[unit]} for unit in units]
    for entry in baseline:
        declared = next((extra['account'] for extra in configuration['additionalConsumers']
                         if extra['unit'] == entry['unit']), None)
        require(declared is None or declared == entry['account'], 'Additional service account differs')
    machine = Path('/etc/machine-id').read_text().strip()
    require(re.fullmatch('[a-f0-9]{32}', machine) is not None and machine != '0' * 32)
    return {'version': 1, 'installationId': configuration['installationId'], 'machineId': machine,
        'bootId': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
        'configurationSha256': hashlib.sha256(files.small_file(configuration_path, 1024 * 1024)).hexdigest(),
        'inventorySha256': deployment['managedFiles']['etc/crew/public/service-inventory.json'],
        'deploymentSha256': hashlib.sha256(files.small_file(deployment_path, 4 * 1024 * 1024)).hexdigest(),
        'workspacePlanSha256': hashlib.sha256(files.small_file(plan_path, 16384)).hexdigest(),
        'baseline': baseline, 'accounts': {name: value['uid'] for name, value in accounts.items()},
        'workspace': plan['backing']}


def capture_directory_descriptor():
    info = os.fstat(3)
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700,
            'Capture lock requires a private Root directory')
    actual = files.protected(Path('/var/lib/crew/backup-capture'), directory=True, private=True)
    require((info.st_dev, info.st_ino) == (actual.st_dev, actual.st_ino), 'Capture lock directory differs')
    return info


def require_source_lock():
    capture_directory_descriptor()
    lock_info = Path('/proc/self/fdinfo/3').read_text()
    require(re.search(r'^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+\S+:\d+\s+0\s+EOF$',
                      lock_info, re.MULTILINE) is not None, 'Source lifecycle requires the inherited kernel lock')


def lock(parent):
    require(parent.isdigit() and int(parent) == os.getppid())
    info = capture_directory_descriptor()
    try:
        fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit(73)
    # Parent retains this same open file description after this child exits.
    return {'pid': os.getpid(), 'device': str(info.st_dev), 'inode': str(info.st_ino)}


def run_context(path):
    request = root_json(path, private=True)
    require(type(request['version']) is int and request['version'] == 1)
    for key in ('id', 'holdId', 'generation', 'installationId', 'sourceInstance'):
        files.identifier(request[key])
    configuration_path = files.path_value(request['configurationFile'])
    configuration = root_json(configuration_path, private=True)
    current = describe(configuration_path, allow_maintenance=True)
    expected = request['host']
    require(request['installationId'] == current['installationId'])
    for key in ('installationId', 'machineId', 'configurationSha256', 'inventorySha256',
                'deploymentSha256', 'workspacePlanSha256', 'accounts', 'workspace'):
        require(current[key] == expected[key], 'Source installation or configuration changed')
    require(len(current['baseline']) == len(expected['baseline']))
    for actual, previous in zip(current['baseline'], expected['baseline']):
        require(all(actual[key] == previous[key] for key in ('unit', 'account', 'uid', 'files', 'role')),
                'Service identity or effective configuration changed')
    return request, configuration, current


def inhibition(request):
    return {'version': 1, 'runId': request['id'], 'holdId': request['holdId'],
            'generation': request['generation'], 'installationId': request['installationId'],
            'sourceInstance': request['sourceInstance']}


def require_inhibition(request):
    value = root_json(Path('/var/lib/crew/backup-capture/inhibit'), private=True)
    require(type(value.get('version')) is int and value == inhibition(request),
            'Another source capture owns activation inhibition')


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def change_inhibition(request, remove=False):
    path = Path('/var/lib/crew/backup-capture/inhibit')
    if path.exists() or path.is_symlink():
        require_inhibition(request)
        if remove:
            path.unlink(); sync_directory(path.parent)
    elif not remove:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.inhibit-', delete=False) as output:
            temporary = Path(output.name)
            try:
                os.fchmod(output.fileno(), 0o600)
                output.write(files.canonical(inhibition(request))); output.flush(); os.fsync(output.fileno())
                rename = ctypes.CDLL(None, use_errno=True).renameat2
                rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
                rename.restype = ctypes.c_int
                # RENAME_NOREPLACE exposes only a complete, durable record and
                # never overwrites a concurrent foreign inhibition identity.
                if rename(-100, os.fsencode(temporary), -100, os.fsencode(path), 1) != 0:
                    if ctypes.get_errno() != errno.EEXIST:
                        raise OSError('Atomic source inhibition failed')
                    require_inhibition(request)
                sync_directory(path.parent)
            finally:
                temporary.unlink(missing_ok=True)
    return {'inhibited': not remove}


def stop_services(request, applications_only=False):
    require_inhibition(request)
    # Control clients join PID1's actual units. Storage changes consequently
    # happen in the host namespace, never a capture process's private mount.
    groups = [('application', 'additional')] if applications_only else [
        ('application', 'additional', 'maintenance'), ('backend', 'temporal'), ('execution',), ('storage',)]
    for index, roles in enumerate(groups):
        units = [entry['unit'] for entry in request['host']['baseline'] if entry['role'] in roles]
        if units:
            command('/usr/bin/systemctl', 'stop', *units)
            for unit in units:
                assert_unit_closed(unit)
        if not applications_only and index == 0:
            close_hold_environment(request)
    return {'servicesStopped': True}


def hold_environment(request):
    require_inhibition(request)
    units = [entry for entry in request['host']['baseline'] if entry['role'] == 'maintenance']
    require(len(units) == 1 and not units[0]['active'], 'Cleanup service inventory is ambiguous')
    unit = units[0]['unit']
    directory = Path('/run/crew-backup-capture')
    directory.mkdir(mode=0o700, exist_ok=True)
    files.protected(directory, directory=True, private=True)
    path = directory / 'hold.env'
    expected = ('CREW_BACKUP_HOLD_ID=' + request['holdId'] + '\n').encode()
    state = command('/usr/bin/systemctl', 'show', unit, '--property=ActiveState,MainPID,ControlPID').stdout.decode()
    values = dict(line.split('=', 1) for line in state.splitlines() if '=' in line)
    jobs = command('/usr/bin/systemctl', 'list-jobs', '--no-legend', '--no-pager', '--full')
    busy = (values.get('ActiveState') not in ('inactive', 'failed') or values.get('MainPID') != '0'
            or values.get('ControlPID') != '0' or any(len(parts) >= 2 and parts[1] == unit
              for parts in (line.split() for line in jobs.stdout.decode().splitlines())))
    if busy:
        files.protected(path, private=True)
        require(files.small_file(path, 256) == expected, 'Another hold owns the running cleanup service')
    else:
        if path.exists() or path.is_symlink():
            files.protected(path, private=True)
        with tempfile.NamedTemporaryFile(dir=directory, prefix='.hold-', delete=False) as output:
            temporary = Path(output.name)
            try:
                os.fchmod(output.fileno(), 0o600)
                output.write(expected); output.flush(); os.fsync(output.fileno())
                temporary.replace(path); sync_directory(directory)
            finally:
                temporary.unlink(missing_ok=True)
    return unit


def close_hold_environment(request):
    path = Path('/run/crew-backup-capture/hold.env')
    if path.exists() or path.is_symlink():
        files.protected(path, private=True)
        require(files.small_file(path, 256) == ('CREW_BACKUP_HOLD_ID=' + request['holdId'] + '\n').encode(),
                'Another hold owns backend activation permission')
        path.unlink(); sync_directory(path.parent)


def prepare_backends(request):
    # Only the verified held coordinator calls this action. The same private
    # environment used by its cleanup worker permits cold dependency startup;
    # application units continue to require absence of the durable inhibit.
    hold_environment(request)
    start_groups(request, [('storage',), ('execution',), ('backend', 'temporal')])
    return {'backendsStarted': True}


def drain(request):
    unit = hold_environment(request)
    # PID1 joins an existing start job. The worker respects existing SDK/tool
    # deadlines; this control client imposes no new model deadline.
    command('/usr/bin/systemctl', 'start', unit, timeout=None)
    assert_unit_closed(unit)
    return {'drainUnitExited': True}


def native_processes_closed(request, configuration):
    roots = [files.path_value(entry['path']) for entry in configuration['stateRoots']]
    plan = workspace.read_plan(files.path_value(configuration['workspacePlan']))
    roots.extend([Path(plan['poolPath']), Path(plan['backing']['path'])])
    additional_accounts = {entry['account'] for entry in request['host']['baseline'] if entry['role'] == 'additional'}
    writers = {uid for name, uid in request['host']['accounts'].items()
               if name not in ('crew-backup', 'crew-caddy')}
    writers.update(pwd.getpwnam(name).pw_uid for name in additional_accounts)
    deployment = root_json(Path('/var/lib/crew/deployment.json'))
    code_roots = [Path(deployment['release']), Path(deployment['runtime'])]
    ancestors, ancestor = set(), os.getpid()
    while ancestor:
        require(ancestor not in ancestors)
        ancestors.add(ancestor)
        status = dict(line.split(':', 1) for line in (Path('/proc') / str(ancestor) / 'status').read_text(errors='surrogateescape').splitlines())
        ancestor = int(status['PPid'])
    for process in Path('/proc').iterdir():
        if not process.name.isdigit():
            continue
        try:
            status = dict(line.split(':', 1) for line in (process / 'status').read_text(errors='surrogateescape').splitlines())
            uids = {int(value) for value in status['Uid'].split()}
            require(not writers.intersection(uids), 'A writer account still has live processes')
            # Root's unrelated services remain running. Any account retaining
            # a selected Native file, mapping or working directory still fails.
            references = [process / 'cwd', *list((process / 'fd').iterdir())]
            targets = []
            for reference in references:
                try:
                    targets.append(os.readlink(reference).removesuffix(' (deleted)'))
                except FileNotFoundError:
                    pass
            for line in (process / 'maps').read_text(errors='surrogateescape').splitlines():
                parts = line.split(maxsplit=5)
                if len(parts) == 6 and parts[5].startswith('/'):
                    targets.append(parts[5].removesuffix(' (deleted)'))
            for target in targets:
                if target.startswith('/'):
                    value = Path(target)
                    require(not any(value == root or root in value.parents for root in roots),
                            'A process retains selected Native storage')
            if 0 in uids and int(process.name) not in ancestors:
                executable = os.readlink(process / 'exe')
                arguments = (process / 'cmdline').read_bytes().split(b'\0')
                require(not any(str(root) + '/' in executable or
                    any((str(root) + '/').encode() in argument for argument in arguments) for root in code_roots),
                    'An unregistered Root runtime or interpreter remains')
        except (FileNotFoundError, ProcessLookupError):
            continue


def assert_closed(request, configuration):
    require_inhibition(request)
    permission = Path('/run/crew-backup-capture/hold.env')
    require(not permission.exists() and not permission.is_symlink(), 'Backend startup remains authorized')
    for entry in request['host']['baseline']:
        assert_unit_closed(entry['unit'])
    units = {entry['unit'] for entry in request['host']['baseline']}
    jobs = command('/usr/bin/systemctl', 'list-jobs', '--no-legend', '--no-pager', '--full')
    require(not any(len(parts) >= 2 and parts[1] in units
                    for parts in (line.split() for line in jobs.stdout.decode().splitlines())),
            'A source service control job is still pending')
    manager = next(entry for entry in request['host']['baseline'] if entry['role'] == 'execution')
    events = Path('/sys/fs/cgroup/user.slice') / ('user-' + str(manager['uid']) + '.slice/cgroup.events')
    if events.exists():
        require(dict(line.split() for line in events.read_text().splitlines()).get('populated') == '0',
                'Execution account descendants remain')
    plan = workspace.read_plan(files.path_value(configuration['workspacePlan']))
    require(workspace.mount_record(Path(plan['poolPath'])) is None, 'Workspace remains mounted')
    attached = json.loads(command('/usr/sbin/losetup', '--json', '--list', '--output', 'NAME,BACK-FILE').stdout)['loopdevices']
    require(not any(entry['name'] == plan['backing']['loopDevice'] or entry['back-file'] == plan['backing']['path']
                    for entry in attached), 'Workspace remains attached')
    native_processes_closed(request, configuration)
    return {'closed': True, 'bootId': Path('/proc/sys/kernel/random/boot_id').read_text().strip()}


def start_groups(request, groups):
    for roles in groups:
        units = [entry['unit'] for entry in request['host']['baseline'] if entry['role'] in roles and entry['active']]
        if units:
            command('/usr/bin/systemctl', 'start', *units)
            for unit in units:
                require(unit_observation(unit)['active'], 'A prior service did not start')


def start_services(request):
    require(not Path('/var/lib/crew/backup-capture/inhibit').exists(), 'Activation is still inhibited')
    # Admission remains held in SQL until the coordinator verifies backend
    # health. No enable/disable operation changes the saved service intent.
    start_groups(request, [('storage',), ('execution',), ('backend', 'temporal'), ('application', 'additional')])
    return {'baselineStarted': True}


def capture_snapshot(request, configuration, destination):
    closed = assert_closed(request, configuration)
    files.path_value(str(destination))
    parent = destination.parent
    files.protected(parent, directory=True, private=True)
    diagnostics = parent / 'diagnostics'
    diagnostics.mkdir(mode=0o700, exist_ok=True)
    plan = workspace.read_plan(files.path_value(configuration['workspacePlan']))
    roots = []
    for root in configuration['stateRoots']:
        user = pwd.getpwnam(root['account'])
        roots.append({'id': root['id'], 'path': root['path'], 'uid': user.pw_uid, 'gid': user.pw_gid})
    value = {'version': 1, 'installationId': request['installationId'], 'sourceInstance': request['sourceInstance'],
        'generation': request['generation'], 'bootId': closed['bootId'],
        'deploymentFile': '/var/lib/crew/deployment.json', 'imageReference': configuration['imageReference'],
        'postgres': configuration['postgres'],
        'workspace': {key: plan['backing'][key] for key in ('path', 'uuid', 'bytes')},
        'stateRoots': roots, 'publicRoots': configuration['publicRoots'], 'publicFiles': configuration['publicFiles'],
        'diagnosticsDirectory': str(diagnostics), 'limits': configuration['limits']}
    files.schema(value)
    path = parent / 'snapshot-request.json'
    with path.open('xb') as output:
        os.fchmod(output.fileno(), 0o600)
        output.write(files.canonical(value)); output.flush(); os.fsync(output.fileno())
    sync_directory(parent)
    return files.capture(path, destination)


def captured_input(run_path, request, directory):
    observation = root_json(run_path.parent / 'raw.json', private=True)
    require(type(observation['version']) is int and observation['version'] == 1 and observation['runId'] == request['id']
            and observation['generation'] == request['generation'] and observation['directory'] == str(directory),
            'Raw completion observation differs')
    files.protected(directory, directory=True, private=True)
    manifest = root_json(directory / 'manifest.json')
    require(manifest['generation'] == request['generation'] and manifest['installation'] == request['installationId']
            and manifest['sourceInstance'] == request['sourceInstance'])
    require(hashlib.sha256(files.small_file(directory / 'manifest.json', 4 * 1024 * 1024)).hexdigest()
            == observation['manifestSha256'], 'Raw completion hash differs')


def encryption_inputs(configuration):
    crypto = sibling('backup-crypto')
    keys = configuration['encryption']
    for key in ('recipient', 'signingKey', 'verificationKey'):
        files.protected(files.path_value(keys[key]), private=key == 'signingKey')
    require(crypto.public_key(Path(keys['signingKey']), private=True)
            == crypto.public_key(Path(keys['verificationKey'])), 'Backup signing and verification keys differ')
    deployment = root_json(Path('/var/lib/crew/deployment.json'))
    age = Path(deployment['runtime']) / 'age'
    info = files.protected(age)
    require(info.st_mode & 0o111 and not info.st_mode & 0o6000)
    with files.read_file(age) as program:
        require(hashlib.file_digest(program, 'sha256').hexdigest() == deployment['tools'].get('age'),
                'Encryption tool differs from installed bytes')
    return crypto, keys, age


def preflight(configuration_path):
    configuration = root_json(configuration_path, private=True)
    files.public_configuration(configuration)
    for key in ('publicRoots', 'publicFiles'):
        for name in configuration[key]:
            files.protected(files.path_value(name), directory=key == 'publicRoots')
    encryption_inputs(configuration)
    upload = root_json(files.path_value(configuration['uploadConfiguration']), private=True)
    require(upload['installationId'] == configuration['installationId'] and upload['outbox'] == '/var/lib/crew/backup-outbox'
            and upload['verificationKeyFile'] == configuration['encryption']['verificationKey'])
    backup = pwd.getpwnam('crew-backup')
    info = files.protected(Path(upload['outbox']), directory=True, gid=backup.pw_gid)
    require(stat.S_IMODE(info.st_mode) == 0o750)
    capture_root = Path('/var/lib/crew/backup-capture')
    capture_info = files.protected(capture_root, directory=True, private=True)
    require(capture_info.st_dev == info.st_dev, 'Capture packing and outbox require one filesystem')
    # Separate bind mounts can report the same device yet reject rename with
    # EXDEV. Exercise the actual publication boundary before taking a hold.
    probe = Path(tempfile.mkdtemp(dir=capture_root, prefix='.rename-probe-'))
    destination = Path(upload['outbox']) / ('.capture-probe-' + probe.name)
    try:
        require(not destination.exists() and not destination.is_symlink())
        os.rename(probe, destination)
        sync_directory(capture_root); sync_directory(destination.parent)
        os.rename(destination, probe)
        sync_directory(destination.parent); sync_directory(capture_root)
    finally:
        for path in (probe, destination):
            if path.exists():
                files.protected(path, directory=True, private=True)
                path.rmdir(); sync_directory(path.parent)
    for root in configuration['stateRoots']:
        user = pwd.getpwnam(root['account'])
        files.protected(files.path_value(root['path']), directory=True, uid=user.pw_uid, gid=user.pw_gid,
                        service_ancestors=True)
    return {'ready': True}


def crypto_operation(action, run_path, request, configuration, directory, outbox=None):
    if action == 'authenticate':
        require(outbox is None)
        crypto = sibling('backup-crypto')
        key = files.path_value(configuration['encryption']['verificationKey'])
        files.protected(key)
        return crypto.authenticate(directory, key)
    crypto, keys, age = encryption_inputs(configuration)
    require(outbox is not None)
    captured_input(run_path, request, directory)
    files.protected(outbox, directory=True, private=True)
    destination = crypto.pack(directory, outbox, Path(keys['recipient']), Path(keys['signingKey']), str(age))
    return {'backupId': destination.name}


def immutable_record(path, value):
    """Publish one complete record; interruption never exposes partial JSON."""
    if path.exists() or path.is_symlink():
        require(root_json(path, private=True) == value, 'Immutable capture record differs')
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.record-', delete=False) as output:
        temporary = Path(output.name)
        try:
            os.fchmod(output.fileno(), 0o600)
            output.write(files.canonical(value)); output.flush(); os.fsync(output.fileno())
            rename = ctypes.CDLL(None, use_errno=True).renameat2
            rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
            rename.restype = ctypes.c_int
            if rename(-100, os.fsencode(temporary), -100, os.fsencode(path), 1) != 0:
                if ctypes.get_errno() != errno.EEXIST:
                    raise OSError('Atomic capture record publication failed')
                require(root_json(path, private=True) == value, 'Immutable capture record differs')
            sync_directory(path.parent)
        finally:
            temporary.unlink(missing_ok=True)


def retirement_identity(directory, run, sealed):
    raw = root_json(directory / 'raw.json', private=True)
    require(raw['runId'] == run['id'] == sealed['runId'] and raw['generation'] == sealed['generation']
            and raw['manifestSha256'] == sealed['manifestSha256'])
    raw_directory = files.path_value(raw['directory'])
    require(directory / 'raw' in raw_directory.parents and raw_directory.name == 'generation')
    return {'version': 1, 'runId': run['id'], 'holdId': run['holdId'],
            'installationId': run['installationId'], 'sourceInstance': run['sourceInstance'],
            'generation': sealed['generation'], 'manifestSha256': raw['manifestSha256'],
            'rawDirectory': str(raw_directory), 'backup': sealed['backup']}


def retire_local(directory, identity, bundle, crypto, verification):
    """Move complete inputs out of circulation before any recursive deletion."""
    immutable_record(directory / 'retirement.json', identity)
    trash = directory / 'retiring'
    trash.mkdir(mode=0o700, exist_ok=True); sync_directory(directory)
    files.protected(trash, directory=True, private=True)
    require({path.name for path in trash.iterdir()} <= {'raw', 'bundle'}, 'Unknown retirement contents')
    raw_directory = files.path_value(identity['rawDirectory'])
    # Both renames precede deletion. On replay these private directories may
    # contain partial files; their immutable intent and two other verified
    # bundles, rather than the deleted manifest, authorize finishing cleanup.
    for original, retired in ((raw_directory, trash / 'raw'), (bundle, trash / 'bundle')):
        require(not original.is_symlink() and not retired.is_symlink())
        require(not (original.exists() and retired.exists()), 'Ambiguous local retirement')
        if original.exists():
            files.protected(original, directory=True, private=original == raw_directory)
            if original == raw_directory:
                require(crypto.digest(original / 'manifest.json') == identity['manifestSha256'])
            else:
                require(crypto.authenticate(original, verification) == identity['backup'])
            # Source and uploader locks exclude writers; the private target is
            # created only here and was just required absent.
            os.rename(original, retired)
            sync_directory(original.parent); sync_directory(trash)
    for retired in (trash / 'raw', trash / 'bundle'):
        if retired.exists():
            files.protected(retired, directory=True, private=retired.name == 'raw')
            shutil.rmtree(retired); sync_directory(trash)
    immutable_record(directory / 'retired.json', identity)


def prune_local(configuration):
    upload = root_json(files.path_value(configuration['uploadConfiguration']), private=True)
    require(upload['installationId'] == configuration['installationId'] and upload['outbox'] == '/var/lib/crew/backup-outbox')
    receipts = files.path_value(upload['receipts'])
    if not receipts.exists():
        return {'retired': 0, 'retained': 0, 'busy': False}
    backup = pwd.getpwnam('crew-backup')
    files.protected(receipts, directory=True, uid=backup.pw_uid, gid=backup.pw_gid,
                    private=True, service_ancestors=True)
    descriptor = os.open(receipts, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        # Same directory inode and Linux FLOCK as the uploader's native helper.
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'retired': 0, 'retained': 0, 'busy': True}
        crypto = sibling('backup-crypto')
        verification = files.path_value(configuration['encryption']['verificationKey'])
        files.protected(verification)
        root = Path('/var/lib/crew/backup-capture/runs')
        names = sorted(root.iterdir())
        require(len(names) <= 10000)
        candidates, retirements, backup_ids = [], [], set()
        for directory in names:
            if directory.name.startswith('.request-'):
                files.identifier(directory.name[9:])
                files.protected(directory, directory=True, private=True)
                continue
            files.identifier(directory.name)
            run = root_json(directory / 'request.json', private=True)
            require(run['id'] == directory.name and run['installationId'] == configuration['installationId'])
            sealed_path, released_path = directory / 'sealed.json', directory / 'source-released.json'
            if not sealed_path.exists() or not released_path.exists():
                continue
            sealed, released = root_json(sealed_path, private=True), root_json(released_path, private=True)
            require(sealed['runId'] == run['id'] and sealed['generation'] == run['generation']
                    and released['runId'] == run['id'] and released['holdId'] == run['holdId']
                    and released['generation'] == run['generation'])
            payload = sealed['backup']; files.identifier(payload['backupId'])
            bundle = Path(upload['outbox']) / payload['backupId']
            require(payload['backupId'] not in backup_ids, 'Duplicate local backup identity')
            backup_ids.add(payload['backupId'])
            identity = retirement_identity(directory, run, sealed)
            intent_path, complete_path = directory / 'retirement.json', directory / 'retired.json'
            if intent_path.exists() or intent_path.is_symlink():
                require(root_json(intent_path, private=True) == identity, 'Local retirement identity differs')
                if complete_path.exists() or complete_path.is_symlink():
                    require(root_json(complete_path, private=True) == identity)
                    for path in (Path(identity['rawDirectory']), bundle, directory / 'retiring/raw', directory / 'retiring/bundle'):
                        require(not path.exists() and not path.is_symlink(), 'Completed retirement still has inputs')
                else:
                    retirements.append((directory, bundle, identity))
                continue
            require(not complete_path.exists() and not complete_path.is_symlink())
            if not bundle.exists():
                continue
            files.protected(bundle, directory=True)
            require({path.name for path in bundle.iterdir()} == {'archive.age', 'envelope.json'})
            require(crypto.authenticate(bundle, verification) == payload, 'Local retained ciphertext differs')
            receipt_path = receipts / (payload['backupId'] + '.json')
            if not receipt_path.exists():
                continue  # Unuploaded local data never displaces prior good data.
            info = files.protected(receipt_path, uid=backup.pw_uid, gid=backup.pw_gid,
                                   private=True, service_ancestors=True)
            require(info.st_size <= 65536 and stat.S_IMODE(info.st_mode) == 0o600)
            receipt = files.json_read(files.small_file(receipt_path, 65536))
            require(type(receipt['version']) is int and receipt['version'] == 1
                    and receipt['installationId'] == configuration['installationId'] and receipt['backup'] == payload)
            require(files.datetime.fromisoformat(receipt['verifiedAt']).utcoffset() is not None)
            if 'retirement' in receipt:
                continue  # Retiring remote versions cannot prove a retained good copy.
            require(type(receipt['objects']) is list and len(receipt['objects']) == 2)
            prefix = 'installations/' + configuration['installationId'] + '/backups/' + payload['backupId'] + '/'
            for item, name in zip(receipt['objects'], ('archive.age', 'envelope.json')):
                require(type(item['versionId']) is str and 0 < len(item['versionId']) <= 1024 and item['versionId'] != 'null')
                require(item['key'] == prefix + name and type(item['bytes']) is int and item['bytes'] == (bundle / name).stat().st_size)
                require(item['sha256'] == (payload['sha256'] if name == 'archive.age' else crypto.digest(bundle / name)))
            at = files.datetime.fromisoformat(payload['createdAt'])
            require(at.utcoffset() is not None)
            candidates.append((at.timestamp(), payload['backupId'], directory, bundle, identity))
        candidates.sort(reverse=True, key=lambda item: (item[0], item[1]))
        retired = 0
        # Positively verified existing files, never catalog-only records, are
        # the two good local captures kept through every deletion below.
        if len(candidates) >= 2:
            retirements.extend((directory, bundle, identity) for _, _, directory, bundle, identity in candidates[2:])
            for directory, bundle, identity in retirements:
                retire_local(directory, identity, bundle, crypto, verification)
                retired += 1
        return {'retired': retired, 'retained': min(2, len(candidates)), 'busy': False}
    finally:
        os.close(descriptor)


def main():
    global source_lock_verified
    class QuietParser(argparse.ArgumentParser):
        def error(self, message):
            raise ValueError('Invalid private host arguments')
    require(os.getuid() == 0 and os.geteuid() == 0)
    os.umask(0o077)
    for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(signum, files.interrupted)
    parser = QuietParser(add_help=False)
    parser.add_argument('action', choices=['describe', 'preflight', 'lock', 'inhibit', 'uninhibit', 'prepare-backends', 'stop', 'stop-applications', 'drain', 'closed', 'start', 'capture', 'pack', 'authenticate', 'prune'])
    parser.add_argument('--configuration', type=Path)
    parser.add_argument('--parent')
    parser.add_argument('--run', type=Path)
    parser.add_argument('--directory', type=Path)
    parser.add_argument('--outbox', type=Path)
    args = parser.parse_args()
    if args.action == 'lock':
        require(args.configuration is None and args.parent is not None and args.run is None)
        result = lock(args.parent)
    elif args.action == 'describe':
        require(args.configuration is not None and args.parent is None and args.run is None)
        result = describe(args.configuration)
    elif args.action == 'preflight':
        require(args.configuration is not None and args.parent is None and args.run is None
                and args.directory is None and args.outbox is None)
        require_source_lock()
        result = preflight(args.configuration)
    else:
        require(args.configuration is None and args.parent is None and args.run is not None)
        require_source_lock()
        source_lock_verified = True
        if args.action in ('pack', 'authenticate', 'prune'):
            # Immutable old bytes may be encrypted after a later deployment or
            # ownership transfer. This branch cannot change source services.
            request = root_json(args.run, private=True)
            require(type(request['version']) is int and request['version'] == 1)
            for key in ('id', 'holdId', 'generation', 'installationId', 'sourceInstance'):
                files.identifier(request[key])
            configuration = root_json(files.path_value(request['configurationFile']), private=True)
            require(configuration['installationId'] == request['installationId'])
            if args.action == 'prune':
                require(args.directory is None and args.outbox is None)
                result = prune_local(configuration)
            else:
                require(args.directory is not None)
                result = crypto_operation(args.action, args.run, request, configuration, args.directory, args.outbox)
            print(json.dumps(result, separators=(',', ':')))
            return
        request, configuration, current = run_context(args.run)
        require(args.outbox is None)
        if args.action == 'inhibit':
            result = change_inhibition(request)
        elif args.action == 'uninhibit':
            result = change_inhibition(request, remove=True)
        elif args.action == 'stop':
            result = stop_services(request)
        elif args.action == 'stop-applications':
            result = stop_services(request, applications_only=True)
        elif args.action == 'prepare-backends':
            result = prepare_backends(request)
        elif args.action == 'drain':
            result = drain(request)
        elif args.action == 'closed':
            result = assert_closed(request, configuration)
        elif args.action == 'capture':
            require(args.directory is not None)
            result = capture_snapshot(request, configuration, args.directory)
        else:
            result = start_services(request)
    print(json.dumps(result, separators=(',', ':')))


if __name__ == '__main__':
    try:
        main()
    except SystemExit as error:
        if error.code == 73:
            raise
        raise SystemExit(1)
    except BaseException:
        try:
            parent = Path('/var/lib/crew/backup-capture')
            files.protected(parent, directory=True, private=True)
            directory = parent / 'diagnostics'
            directory.mkdir(mode=0o700, exist_ok=True)
            files.protected(directory, directory=True, private=True)
            with tempfile.NamedTemporaryFile(dir=directory, prefix='host-', suffix='.log', delete=False) as output:
                os.fchmod(output.fileno(), 0o600)
                output.write(traceback.format_exc().encode('utf-8', errors='replace')[-65536:])
                output.flush(); os.fsync(output.fileno())
            sync_directory(directory)
        except Exception:
            pass
        print('Reference host operation refused; retain the source hold and private diagnostics', file=sys.stderr)
        raise SystemExit(1)
