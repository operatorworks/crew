"""Real captured bytes through the production private restore staging boundary."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import tarfile

base = Path('/opt/crew-owned-proof')
program = base / 'authority-programs/deploy/vm/restore-files.py'
spec = importlib.util.spec_from_file_location('owned_restore_files', program)
restore = importlib.util.module_from_spec(spec); spec.loader.exec_module(restore)
original = Path('/var/lib/crew/backup-capture/owned/generation')
owner = Path('/var/lib/crew/owned-restore-stage'); owner.mkdir(mode=0o700)
source_request = json.loads((base / 'capture-request.json').read_text())
limits = {**source_request['limits'], 'workspaceBytes': source_request['workspace']['bytes']}


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def request(directory, name):
    value = {'version': 1, 'directory': str(directory), 'manifestSha256': digest(directory / 'manifest.json'), 'limits': limits}
    path = owner / (name + '.json'); path.write_text(json.dumps(value)); path.chmod(0o600)
    return path


destination = owner / 'good'
result = restore.stage(request(original, 'request'), destination)
assert result['staged'] and result['generation'] == source_request['generation']
layout = json.loads((destination / 'layout.json').read_text())
metadata = layout['archives']['native']['metadata']
image = destination / 'native/workspace/image.ext4'
assert digest(image) == metadata['workspace']['sha256']
assert image.stat().st_size == metadata['workspace']['bytes'] and image.stat().st_blocks * 512 >= image.stat().st_size
sdk = destination / 'native/state/sdk'
for name in ['receipt.json', 'session.sqlite', 'session.sqlite-wal']:
    assert (sdk / name).read_bytes() == (Path(source_request['stateRoots'][0]['path']) / name).read_bytes()
receipt = next(item for item in layout['archives']['native']['entries'] if item['path'] == 'state/sdk/receipt.json')
assert receipt['uid'] == receipt['gid'] == 2002 and receipt['mode'] == 0o600
assert (sdk / 'receipt.json').stat().st_uid == 0 and (sdk / 'receipt.json').stat().st_mode & 0o7777 == 0o600
for path in ['application.pgdump', 'temporal/databases/persistence.pgdump', 'temporal/databases/visibility.pgdump']:
    assert (destination / path).is_file() and (destination / path).stat().st_size > 0
try:
    restore.stage(request(original, 'existing'), destination)
    raise AssertionError('Existing destination must be preserved')
except ValueError:
    pass
assert digest(image) == metadata['workspace']['sha256']


def malformed(name, extra):
    directory = owner / name; shutil.copytree(original, directory)
    replacement = directory / 'new-native.tar.gz'
    with tarfile.open(original / 'native.tar.gz') as source, tarfile.open(replacement, 'w:gz', format=tarfile.PAX_FORMAT) as output:
        for member in source:
            output.addfile(member, source.extractfile(member) if member.isfile() else None)
        member, content = extra
        output.addfile(member, io.BytesIO(content) if content is not None else None)
    replacement.replace(directory / 'native.tar.gz'); (directory / 'native.tar.gz').chmod(0o600)
    manifest = json.loads((directory / 'manifest.json').read_text())
    artifact = next(item for item in manifest['artifacts'] if item['kind'] == 'native-volumes')
    artifact.update(bytes=(directory / 'native.tar.gz').stat().st_size, sha256=digest(directory / 'native.tar.gz'))
    (directory / 'manifest.json').write_text(json.dumps(manifest)); (directory / 'manifest.json').chmod(0o600)
    (directory / 'manifest.sha256').write_text(digest(directory / 'manifest.json') + '\n')
    target = owner / (name + '-output')
    try:
        restore.stage(request(directory, name + '-request'), target)
        raise AssertionError('Unsafe inner archive must be refused')
    except ValueError:
        pass
    assert not target.exists() and not (owner / 'escape').exists()
    assert not list(owner.glob('.restore-stage-*'))


entry = tarfile.TarInfo('../escape'); entry.size = 3
malformed('traversal', (entry, b'bad'))
entry = tarfile.TarInfo('state/sdk/escape'); entry.type = tarfile.SYMTYPE; entry.linkname = '../../../escape'
malformed('symlink', (entry, None))
entry = tarfile.TarInfo('state/sdk/alias'); entry.type = tarfile.LNKTYPE; entry.linkname = '/etc/passwd'
malformed('hardlink', (entry, None))
entry = tarfile.TarInfo('state/sdk/receipt.json'); entry.size = 3
malformed('duplicate', (entry, b'bad'))
entry = tarfile.TarInfo('state/sdk/oversize'); entry.size = limits['stateBytes'] + 1
malformed('expanded-cap', (entry, b'0' * entry.size))
assert digest(image) == metadata['workspace']['sha256']
(base / 'restore-stage-evidence.json').write_text(json.dumps({'actualCapturedWorkspaceAndSdkBytesStaged': True,
    'actualThreeDatabaseArtifactsStaged': True, 'fullImageAllocationPreserved': True,
    'sourceOwnershipRecordedWithoutPublishing': True, 'existingDestinationPreserved': True,
    'unsafePathsLinksDuplicatesAndExpansionRefused': True, 'failedStagesNotPublished': True,
    'scope': 'private_staging_only', 'ciphertextAuthentication': 'caller_prerequisite',
    'servicePublicationSqlRestoreAndActivation': 'not_exercised'}))
