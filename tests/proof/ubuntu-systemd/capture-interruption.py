"""Interrupt the actual Source unit; qualify cold service and kernel recovery."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

base = Path('/opt/crew-owned-proof')
root = Path('/var/lib/crew/backup-capture')
assert os.geteuid() == 0 and Path('/proc/1/comm').read_text().strip() == 'systemd'
environment = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'}


def command(*arguments, check=True, timeout=60):
    return subprocess.run(arguments, capture_output=True, text=True,
                          env=environment, timeout=timeout, check=check)


def unit(name):
    result = command('/usr/bin/systemctl', 'show', name,
                     '--property=ActiveState,MainPID,ControlPID,Result,ExecMainStatus')
    return dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)


def sql():
    query = """SELECT json_build_object('phase',r.phase,'sourceInstance',r.instance_id,
      'maintenance',m.phase,'holdId',m.hold_id,'purpose',m.purpose)
      FROM birbcrew_ts.recovery_control r CROSS JOIN birbcrew_ts.installation_maintenance m
      WHERE r.singleton AND m.singleton"""
    result = command('/usr/bin/psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1',
                     '-h', '/run/postgresql', '-U', 'root', '-d', 'crew_capture_live', '-c', query)
    return json.loads(result.stdout)


def wait(check, label, seconds=120):
    deadline = time.monotonic() + seconds
    while not check():
        assert time.monotonic() < deadline, label
        time.sleep(0.05)


def observe(value):
    path = base / 'source-interruption-observation.json'
    with path.open('w') as stream:
        os.fchmod(stream.fileno(), 0o600)
        json.dump(value, stream)


def prepare():
    assert sql()['maintenance'] == 'open' and not (root / 'inhibit').exists()
    command('/usr/bin/systemctl', 'start', '--no-block', 'crew-backup-capture.service')


    def draining():
        state = unit('crew-backup-drain.service')
        return ((root / 'inhibit').exists() and state['ActiveState'] == 'activating'
                and (state['MainPID'] != '0' or state['ControlPID'] != '0'))


    wait(draining, 'Capture never entered its real cleanup service')
    inhibition = json.loads((root / 'inhibit').read_text())
    directory = root / 'runs' / inhibition['runId']
    request = json.loads((directory / 'request.json').read_text())
    assert not (directory / 'quiescence.json').exists()
    command('/usr/bin/systemctl', 'kill', '--kill-whom=all', '--signal=SIGKILL', 'crew-backup-capture.service')
    wait(lambda: unit('crew-backup-capture.service')['ActiveState'] in ('inactive', 'failed'),
         'Interrupted capture did not exit')
    # PID1 owns the separate cleanup worker. Let its existing work finish; the
    # observer does not kill it or introduce a production model/tool deadline.
    wait(lambda: unit('crew-backup-drain.service')['ActiveState'] in ('inactive', 'failed'),
         'Owned empty-workload cleanup did not finish')
    assert not (directory / 'quiescence.json').exists()
    held = sql()
    assert held == {'phase': 'active', 'sourceInstance': request['sourceInstance'],
                    'maintenance': 'held', 'holdId': request['holdId'], 'purpose': 'backup'}

    return request, inhibition, directory, held


def complete(request, directory, cold, *, reboot=False):
    result = command('/usr/bin/systemctl', 'start', 'crew-backup-recover.service', check=False, timeout=360)
    after = sql()
    observe({'version': 1, 'runId': request['id'], 'generation': request['generation'],
             'interruptedBeforeQuiescence': True, 'sql': after, 'coldServices': cold,
             'recoveryExit': result.returncode, 'recoveryUnit': unit('crew-backup-recover.service'),
             'machineReboot': 'verified_new_kernel' if reboot else 'not_exercised'})
    assert result.returncode == 0, 'Recovery must restart its own held backends and complete capture: ' + result.stderr
    assert after['phase'] == 'active' and after['maintenance'] == 'open' and after['holdId'] == request['holdId']
    assert not (root / 'inhibit').exists()
    sealed = json.loads((directory / 'sealed.json').read_text())
    assert sealed['runId'] == request['id'] and sealed['generation'] == request['generation']
    for entry in request['host']['baseline']:
        if entry['active']:
            assert unit(entry['unit'])['ActiveState'] == 'active', entry['unit']
    command('/usr/bin/systemctl', 'start', 'crew-backup-status.service', 'crew-backup-recover.service')


def evidence_flag(name):
    path = base / 'live-source-evidence.json'
    evidence = json.loads(path.read_text())
    evidence[name] = True
    save(path, evidence)


def save(path, value):
    with path.open('w') as stream:
        os.fchmod(stream.fileno(), 0o600)
        json.dump(value, stream)
        stream.flush(); os.fsync(stream.fileno())
    descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def finish_reboot():
    saved = json.loads((base / 'source-reboot.json').read_text())
    assert Path('/proc/sys/kernel/random/boot_id').read_text().strip() != saved['bootId']
    assert Path('/etc/machine-id').read_text().strip() == saved['machineId']
    assert not Path('/run/crew-backup-capture/hold.env').exists()
    directory = root / 'runs' / saved['inhibition']['runId']
    data = (directory / 'request.json').read_bytes()
    assert hashlib.sha256(data).hexdigest() == saved['requestSha256']
    request = json.loads(data)
    assert not (directory / 'quiescence.json').exists()
    wait(lambda: command('/usr/bin/pg_isready', '-h', '/run/postgresql', check=False).returncode == 0,
         'Persistent PostgreSQL did not become ready after reboot')
    assert sql() == saved['sql']
    assert json.loads((root / 'inhibit').read_text()) == saved['inhibition']
    cold = {entry['unit']: unit(entry['unit']) for entry in request['host']['baseline']}
    assert all(state['ActiveState'] in ('inactive', 'failed') and state['MainPID'] == '0'
               and state['ControlPID'] == '0' for state in cold.values())
    complete(request, directory, cold, reboot=True)
    evidence_flag('actualVmRebootRecovery')


mode = sys.argv[1] if len(sys.argv) == 2 else 'cold'
assert len(sys.argv) <= 2 and mode in ('cold', 'prepare-reboot', 'finish-reboot')
if mode == 'finish-reboot':
    finish_reboot()
else:
    request, inhibition, directory, held = prepare()
    if mode == 'prepare-reboot':
        assert Path('/run/crew-backup-capture/hold.env').is_file()
        save(base / 'source-reboot.json', {'version': 1, 'inhibition': inhibition, 'sql': held,
             'requestSha256': hashlib.sha256((directory / 'request.json').read_bytes()).hexdigest(),
             'bootId': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
             'machineId': Path('/etc/machine-id').read_text().strip()})
    else:
        for roles in [('application', 'additional', 'maintenance'), ('backend', 'temporal'), ('execution',), ('storage',)]:
            names = [entry['unit'] for entry in request['host']['baseline'] if entry['role'] in roles]
            if names:
                command('/usr/bin/systemctl', 'stop', *names, timeout=180)
        cold = {entry['unit']: unit(entry['unit']) for entry in request['host']['baseline']}
        assert all(state['ActiveState'] in ('inactive', 'failed') and state['MainPID'] == '0'
                   and state['ControlPID'] == '0' for state in cold.values())
        assert sql() == held and json.loads((root / 'inhibit').read_text()) == inhibition
        observe({'version': 1, 'runId': request['id'], 'generation': request['generation'],
                 'interruptedBeforeQuiescence': True, 'sql': held, 'coldServices': cold,
                 'recoveryResult': 'pending', 'machineReboot': 'not_exercised'})
        complete(request, directory, cold)
        evidence_flag('coldServicesAfterInterruptedCaptureRecovered')
