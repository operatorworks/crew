"""Real Root/runtime UID entrypoints; synthetic metadata, no SQL restore claim."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import uuid

base = Path('/opt/crew-owned-proof')
prefix = base / 'authority-programs'
deployment = json.loads(Path('/var/lib/crew/deployment.json').read_text())
runtime = Path(deployment['runtime'])
installation = deployment['installationId']
target_instance = str(uuid.uuid4())
floor = {'jobId': str(uuid.uuid4()), 'generation': 7, 'adoptionId': str(uuid.uuid4())}
request = {'version': 1, 'installationId': installation, 'generation': str(uuid.uuid4()),
           'manifestSha256': 'e' * 64, 'epoch': 1,
           'sourceBroker': {'installationId': installation, 'instanceId': str(uuid.uuid4()), 'policyDigest': 'b' * 64},
           'targetBroker': {'installationId': installation, 'instanceId': target_instance, 'policyDigest': 'a' * 64},
           'sourceRuntimePolicyDigest': 'c' * 64, 'targetRuntimePolicyDigest': 'f' * 64, 'floors': [floor]}


def execute(command, success=True):
    result = subprocess.run(command, capture_output=True, text=True)
    if success and result.returncode:
        diagnostic = [str(prefix / 'tests/proof/ubuntu-systemd/authority-adopt.mts')
                      if argument.endswith('/job-authority-import.ts') else argument
                      for argument in command]
        detail = subprocess.run(diagnostic, capture_output=True, text=True)
        raise AssertionError(result.stderr + '\nOwned core diagnostic:\n' + detail.stderr)
    assert (result.returncode == 0) == success, result.stderr
    if success:
        return json.loads(result.stdout)
    assert json.loads(result.stderr) == {'status': 'held', 'code': 'authority_import_refused'}


observations = {}
for backend in ['broker', 'runtime']:
    directory = Path('/var/lib/crew') / ('owned-import-' + backend)
    directory.mkdir(mode=0o700)
    uid = 0 if backend == 'broker' else 2001
    os.chown(directory, uid, uid)
    state = {'directory': str(directory), 'installationId': installation,
             'policyDigest': request['targetBroker']['policyDigest'] if backend == 'broker' else request['targetRuntimePolicyDigest']}
    if backend == 'broker':
        state['instanceId'] = target_instance
    else:
        state['protocolVersion'] = 4
    task = {'version': 1, 'backend': backend, 'state': state, 'restoration': request}
    if backend == 'runtime':
        task['executionUid'] = uid
    path = base / (backend + '-authority-task.json')
    path.write_text(json.dumps(task))
    os.chown(path, 0, 2101)
    path.chmod(0o640)
    launcher = runtime / ('job-broker-service-launch' if backend == 'broker' else 'job-runtime-launch')
    command = [str(launcher), str(directory), str(runtime / 'node'), str(prefix / 'src/service/job-authority-import.ts'), str(path)]
    if backend == 'runtime':
        command = ['runuser', '--user', 'crew-execution', '--', *command]
        path.write_text(json.dumps({**task, 'executionUid': 2002}))
        execute(command, False)
        assert not list(directory.iterdir())
    refused = {**task, 'restoration': {**request, 'manifestSha256': '0' * 64}}
    if backend == 'broker':
        refused['restoration']['targetBroker'] = {**request['targetBroker'], 'instanceId': str(uuid.uuid4())}
    else:
        refused['restoration']['targetRuntimePolicyDigest'] = '0' * 64
    path.write_text(json.dumps(refused))
    execute(command, False)
    assert not list(directory.iterdir())
    path.write_text(json.dumps(task))
    first = execute(command)
    registry_path = directory / ('broker.json' if backend == 'broker' else 'runtime.json')
    saved = registry_path.read_bytes()
    registry = json.loads(saved)
    assert registry['jobs'] == [{**floor, 'phase': 'quiesced'}] and not registry['attempts']
    assert execute(command) == first and registry_path.read_bytes() == saved
    # Use normal startup/adoption, then prove an old import cannot even rewrite
    # the newer active state as a restart side effect.
    next_adoption = {'jobId': floor['jobId'], 'previousGeneration': 7, 'adoptionId': str(uuid.uuid4())}
    path.write_text(json.dumps({'backend': backend, 'state': state, 'next': next_adoption}))
    adopt_command = [str(launcher), str(directory), str(runtime / 'node'),
                     str(prefix / 'tests/proof/ubuntu-systemd/authority-adopt.mts'), str(path)]
    if backend == 'runtime':
        adopt_command = ['runuser', '--user', 'crew-execution', '--', *adopt_command]
    assert execute(adopt_command) == {'generation': 8}
    advanced = registry_path.read_bytes()
    path.write_text(json.dumps(task))
    execute(command, False)
    assert registry_path.read_bytes() == advanced
    assert json.loads(advanced)['jobs'] == [{'jobId': floor['jobId'], 'generation': 8,
                                           'adoptionId': next_adoption['adoptionId'], 'phase': 'active'}]
    observations[backend] = {'realLauncherUid': uid, 'closedFloorImported': True, 'sameTaskReplayNoWrite': True,
                             'ordinarySuccessorAdopted': True, 'staleImportPreservedNewerBytes': True,
                             'lineageDigest': first['digest'], 'advancedRegistrySha256': hashlib.sha256(advanced).hexdigest()}
assert observations['broker']['lineageDigest'] == observations['runtime']['lineageDigest']
(base / 'authority-evidence.json').write_text(json.dumps({'metadataFixture': True, 'sqlRestore': 'not_exercised',
                                                         'backends': observations}))
