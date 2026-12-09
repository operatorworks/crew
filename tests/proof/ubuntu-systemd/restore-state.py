"""Materialize real captured state with metadata and links inside a private container."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess

base = Path('/opt/crew-owned-proof')
program = base / 'authority-programs/deploy/vm/restore-files.py'
spec = importlib.util.spec_from_file_location('owned_restore_state', program)
restore = importlib.util.module_from_spec(spec); spec.loader.exec_module(restore)
owner = Path('/var/lib/crew/owned-restore-state'); owner.mkdir(mode=0o700)
stage = Path('/var/lib/crew/owned-restore-stage/good')
layout = json.loads((stage / 'layout.json').read_text())
source = json.loads((base / 'capture-request.json').read_text())
request = {'version': 1, 'stageDirectory': str(stage), 'manifestSha256': layout['manifestSha256'],
    'stateBytes': source['limits']['stateBytes'], 'stateFiles': source['limits']['stateFiles']}


def save_request(value, name):
    path = owner / (name + '.json'); path.write_text(json.dumps(value)); path.chmod(0o600)
    return path


def digest(path):
    with path.open('rb') as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def path(root, name):
    return root / Path(name).relative_to('state')


request_path = save_request(request, 'request')
destination = owner / 'materialized'
assert restore.materialize_state(request_path, destination)['materialized'] is True
assert destination.stat().st_uid == 0 and stat.S_IMODE(destination.stat().st_mode) == 0o700
entries = [entry for entry in layout['archives']['native']['entries'] if entry['path'].startswith('state/')]
before = {}
for entry in entries:
    target = path(destination, entry['path']); actual = target.lstat()
    assert (actual.st_uid, actual.st_gid, stat.S_IMODE(actual.st_mode), str(actual.st_mtime_ns)) == tuple(entry[key] for key in ('uid', 'gid', 'mode', 'mtimeNs'))
    if entry['kind'] == 'file':
        assert actual.st_size == entry['bytes'] and digest(target) == entry['sha256']
        before[entry['path']] = digest(stage / 'native' / entry['path'])
        assert (stage / 'native' / entry['path']).stat().st_uid == 0
    elif entry['kind'] == 'hardlink':
        original = path(destination, entry['target']).stat()
        assert (actual.st_dev, actual.st_ino) == (original.st_dev, original.st_ino)
    elif entry['kind'] == 'symlink':
        assert os.readlink(target) == entry['target'] and target.resolve().is_relative_to(destination / 'sdk')
    else:
        assert stat.S_ISDIR(actual.st_mode)
sdk = destination / 'sdk'
assert (sdk / 'empty').is_dir() and not list((sdk / 'empty').iterdir())
assert (sdk / 'receipt.json').stat().st_nlink == 2
assert sdk.stat().st_ino != Path(source['stateRoots'][0]['path']).stat().st_ino
assert (sdk / 'receipt.json').stat().st_ino != (Path(source['stateRoots'][0]['path']) / 'receipt.json').stat().st_ino
assert subprocess.run(['runuser', '--user', 'crew-worker', '--', '/usr/bin/test', '-r', str(sdk / 'receipt.json')]).returncode == 1
assert (destination / 'state.json').stat().st_uid == 0 and stat.S_IMODE((destination / 'state.json').stat().st_mode) == 0o600


def refused(request_file, output):
    try:
        restore.materialize_state(request_file, output)
    except ValueError:
        pass
    else:
        raise AssertionError('Unsafe or conflicting state materialization must be refused')


refused(request_path, destination)
refused(save_request({**request, 'stateBytes': 1}, 'small'), owner / 'small-output')
assert not (owner / 'small-output').exists()
# Modify only owned Root-private staged copies, never a service directory.
malformed = owner / 'malformed'; malformed.mkdir(mode=0o700)
shutil.copyfile(stage / 'manifest.json', malformed / 'manifest.json'); (malformed / 'manifest.json').chmod(0o600)
shutil.copytree(stage / 'native/state', malformed / 'native/state')
for name, extra in [('traversal', [{'path': 'state/sdk/../escape', 'kind': 'directory'}]),
                    ('link-chain', [{'path': 'state/sdk/a', 'kind': 'symlink', 'target': '.'},
                                    {'path': 'state/sdk/b', 'kind': 'symlink', 'target': 'a/../outside'}])]:
    changed = json.loads(json.dumps(layout))
    for entry in extra:
        changed['archives']['native']['entries'].append({'uid': 2002, 'gid': 2002, 'mode': 0o777,
            'mtimeNs': '1700000000123456789', **entry})
    (malformed / 'layout.json').write_text(json.dumps(changed)); (malformed / 'layout.json').chmod(0o600)
    output = owner / (name + '-output')
    refused(save_request({**request, 'stageDirectory': str(malformed)}, name), output)
    assert not output.exists()
corrupt = stage / 'native/state/sdk/receipt.json'; saved = corrupt.read_bytes()
try:
    corrupt.write_bytes(saved + b'bad')
    refused(request_path, owner / 'corrupt-output'); assert not (owner / 'corrupt-output').exists()
finally:
    corrupt.write_bytes(saved)
assert not list(owner.glob('.restore-state-*'))
for name, expected in before.items():
    assert digest(stage / 'native' / name) == expected and digest(path(destination, name)) == expected
(base / 'restore-state-evidence.json').write_text(json.dumps({
    'actualCapturedBytesAndMetadataPreserved': True, 'newLogicalInodes': True,
    'hardlinksSymlinksAndEmptyDirectoriesPreserved': True, 'rootPrivateContainerPreserved': True,
    'sourceStagedBytesPreserved': True, 'existingDestinationPreserved': True,
    'traversalChainedLinkEscapeCorruptionAndLimitsRefused': True, 'failedContainersNotPublished': True,
    'scope': 'private_state_materialization', 'servicePathsAuthorityAndActivation': 'not_exercised'}))
