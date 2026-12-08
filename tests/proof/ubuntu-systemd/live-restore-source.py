"""Owned host-controller actions on the still-reachable original Source VM."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import uuid

assert os.getuid() == os.geteuid() == 0
base = Path('/opt/crew-owned-proof')
deployment = json.loads(Path('/var/lib/crew/deployment.json').read_text())
configuration = json.loads(Path('/etc/crew/backup-capture.json').read_text())
mode, generation = sys.argv[1:]; assert str(uuid.UUID(generation)) == generation
spec = importlib.util.spec_from_file_location('owned_live_transfer_crypto', Path(deployment['release']) / 'deploy/vm/backup-crypto.py')
crypto = importlib.util.module_from_spec(spec); spec.loader.exec_module(crypto)


def save(path, value):
    if path.exists():
        assert json.loads(path.read_text()) == value, 'Owned Source record differs'
        return
    with path.open('x') as output:
        os.fchmod(output.fileno(), 0o600); json.dump(value, output); output.flush(); os.fsync(output.fileno())
    descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)


def command(*args, check=True):
    return subprocess.run(args, capture_output=True, text=True, check=check, timeout=120)


def sql(statement):
    return command('/usr/lib/postgresql/16/bin/psql', '-X', '-At', '--set=ON_ERROR_STOP=1',
        '--dbname=' + configuration['postgres']['application'], '--command=' + statement).stdout.strip()


def inspect_apis(success):
    release = Path(deployment['release']).as_uri()
    script = f"""import {{readFile}} from 'node:fs/promises';
import {{JobBrokerClient}} from {json.dumps(release + '/src/service/job-broker-client.ts')};
import {{JobRuntimeClient}} from {json.dumps(release + '/src/service/job-runtime-client.ts')};
const b=JSON.parse(await readFile('/etc/crew/broker.json','utf8')),r=JSON.parse(await readFile('/etc/crew/runtime.json','utf8'));
const clients=[new JobBrokerClient({{...b.api,identity:{{installationId:b.installationId,instanceId:b.instanceId,policyDigest:(await import({json.dumps(release + '/src/service/job-broker-configuration.ts')})).jobBrokerPolicyDigest(b)}}}}),new JobRuntimeClient(r.api)];
for(const c of clients){{let ok=false;try{{await c.inventory();ok=true;}}catch{{}}if(ok!=={json.dumps(success)})throw new Error('Owned Source API boundary differed');}}
console.log(JSON.stringify({{bothResponsive:{json.dumps(success)}}}));"""
    result = command(deployment['runtime'] + '/node', '--input-type=module', '-e', script)
    assert json.loads(result.stdout)['bothResponsive'] is success


if mode == 'export':
    inspect_apis(True)
    selected = []
    for directory in Path('/var/lib/crew/backup-capture/runs').iterdir():
        sealed = directory / 'sealed.json'
        if sealed.is_file():
            value = json.loads(sealed.read_text())
            if value['generation'] == generation: selected.append((directory, value))
    assert len(selected) == 1
    directory, sealed = selected[0]
    bundle = Path('/var/lib/crew/backup-outbox') / sealed['backup']['backupId']
    assert crypto.authenticate(bundle, Path(configuration['encryption']['verificationKey'])) == sealed['backup']
    observation = json.loads((directory / 'raw.json').read_text()); raw = Path(observation['directory'])
    if not raw.exists():
        owner = Path('/var/lib/crew/owned-live-transfer'); owner.mkdir(mode=0o700)
        raw = owner / generation
        crypto.unpack(bundle, raw, Path(configuration['encryption']['verificationKey']), base / 'identity', Path(deployment['runtime']) / 'age')
    crypto.generation(raw)
    manifest_bytes = (raw / 'manifest.json').read_bytes(); manifest = json.loads(manifest_bytes)
    assert hashlib.sha256(manifest_bytes).hexdigest() == sealed['manifestSha256']
    assert manifest['generation'] == generation and manifest['sourceInstance'] == json.loads(sql('SELECT to_json(instance_id) FROM birbcrew_ts.recovery_control'))
    consumer = next(entry for entry in manifest['artifacts'] if entry['kind'] == 'consumer-state')
    consumers = json.loads((raw / consumer['file']).read_text())
    assert consumers['generation'] == generation and consumers['sourceInstance'] == manifest['sourceInstance']
    owned = json.loads((base / 'source-workload-owner.json').read_text())
    jobs = [{key: entry[key] for key in ('ownerId', 'jobId', 'kind')} for entry in owned['selected'] if entry['kind'] in ('running', 'paused')]
    assert len(jobs) == 2 and manifest['inventory']['coding_jobs'] == 2
    current = json.loads(sql('SELECT json_agg(job_id ORDER BY job_id) FROM birbcrew_ts.coding_jobs'))
    assert len(current) == 3, 'The original Source must retain its post-RPO third job'
    allocator = json.loads(Path('/etc/crew/workspaces.json').read_text())
    # Transfer only declared nonsecret policy. Target credentials are generated
    # separately, retaining the database identity used by the allocator policy.
    policy = {key: allocator[key] for key in ('version', 'installationId', 'pool', 'backing', 'stateDirectory',
        'helper', 'serviceDataPath', 'execution', 'broker', 'limits')}
    value = {'kind': 'live', 'installationId': manifest['installation'], 'bundle': str(bundle), 'sourceInstance': manifest['sourceInstance'], 'generation': generation,
        'manifestSha256': sealed['manifestSha256'], 'machineId': Path('/etc/machine-id').read_text().strip(),
        'bootId': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'postgres': configuration['postgres'],
        'limits': configuration['limits'], 'workspace': consumers['host']['workspace'], 'jobs': jobs, 'host': consumers['host'],
        'expectedInventory': manifest['inventory'], 'originalPostRpoJobCount': len(current),
        'allocatorPolicy': policy, 'workspaceSeeds': owned['workspaceSeeds'], 'sourceCommands': owned['sourceCommands']}
    save(base / 'restore-transfer.json', value)
    save(base / 'source-workspace-plan.json', json.loads(Path(configuration['workspacePlan']).read_text()))
    print(json.dumps({'liveCaptureAuthenticated': True, 'originalApisResponsive': True}))
elif mode == 'fence':
    info = json.loads((base / 'restore-transfer.json').read_text()); assert info['generation'] == generation
    before = base / 'source-before-fence.json'
    if not before.exists():
        inspect_apis(True)
        save(before, {'sourceInstance': info['sourceInstance'], 'generation': generation, 'apisResponsive': True})
    else:
        assert json.loads(before.read_text()) == {'sourceInstance': info['sourceInstance'], 'generation': generation, 'apisResponsive': True}
    marker = Path('/var/lib/crew/source-fenced')
    save(marker, {'version': 1, 'sourceInstance': info['sourceInstance'], 'generation': generation, 'bootId': info['bootId']})
    units = {entry['unit'] for entry in info['host']['baseline']}
    units.update(path.name for path in Path('/etc/systemd/system').glob('crew-backup-*') if path.is_file() and path.suffix in ('.service', '.timer'))
    units.add('user@2001.service')
    condition = '[Unit]\nConditionPathExists=!/var/lib/crew/source-fenced\n'
    for unit in sorted(units):
        assert '/' not in unit and unit.endswith(('.service', '.timer'))
        parent = Path('/etc/systemd/system') / (unit + '.d'); parent.mkdir(mode=0o755, exist_ok=True)
        path = parent / 'owned-source-fenced.conf'
        if path.exists(): assert path.read_text() == condition, 'Foreign Source unit condition'
        else:
            with path.open('x') as output:
                os.fchmod(output.fileno(), 0o644); output.write(condition); output.flush(); os.fsync(output.fileno())
        descriptor = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)
        descriptor = os.open(parent.parent, os.O_RDONLY | os.O_DIRECTORY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)
    command('/usr/bin/systemctl', 'daemon-reload')
    # Stop applications before backends, then the execution manager and storage.
    order = [entry['unit'] for role in ('application', 'additional', 'maintenance', 'backend', 'temporal', 'execution', 'storage')
        for entry in info['host']['baseline'] if entry['role'] == role]
    for unit in dict.fromkeys([*order, *sorted(units)]): command('/usr/bin/systemctl', 'stop', unit)
    writers = {uid for uid in info['host']['accounts'].values() if uid >= 1000}
    def processes():
        found = []
        for path in Path('/proc').iterdir():
            if not path.name.isdigit(): continue
            try: text = (path / 'status').read_text(); ticks = (path / 'stat').read_text().rsplit(')', 1)[1].split()[19]
            except FileNotFoundError: continue
            uids = next((set(map(int, line.split()[1:])) for line in text.splitlines() if line.startswith('Uid:')), set())
            if writers.intersection(uids): found.append((int(path.name), ticks))
        return found
    for sig in (signal.SIGTERM, signal.SIGKILL):
        for pid, ticks in processes():
            try:
                if Path('/proc', str(pid), 'stat').read_text().rsplit(')', 1)[1].split()[19] == ticks: os.kill(pid, sig)
            except ProcessLookupError: pass
        deadline = time.monotonic() + 10
        while processes() and time.monotonic() < deadline: time.sleep(0.05)
    assert not processes()
    observed = {}
    for unit in sorted(units):
        result = command('/usr/bin/systemctl', 'show', unit, '--property=ActiveState,MainPID,ControlPID')
        state = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
        assert state.get('ActiveState') in ('inactive', 'failed') and state.get('MainPID', '0') == '0' and state.get('ControlPID', '0') == '0'
        observed[unit] = state
    command('/usr/bin/systemctl', 'start', 'crew-broker.service', 'crew-runtime.service')
    inspect_apis(False)
    control = json.loads(sql("SELECT json_build_object('phase',phase,'instance',instance_id) FROM birbcrew_ts.recovery_control"))
    assert control == {'phase': 'active', 'instance': info['sourceInstance']}
    save(base / 'source-physical-fence.json', {'version': 1, 'sourceInstance': info['sourceInstance'], 'generation': generation,
        'bootId': info['bootId'], 'units': observed, 'noDedicatedAccountProcesses': True,
        'apisPreviouslyResponsiveNowUnavailable': True, 'oldSqlStillActive': True, 'kernelStillReachable': True})
    print(json.dumps({'sourcePhysicallyClosed': True, 'oldSqlStillActive': True, 'kernelStillReachable': True}))
else: raise ValueError('Unknown owned Source phase')
