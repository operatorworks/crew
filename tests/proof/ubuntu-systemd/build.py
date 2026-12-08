#!/usr/bin/env python3
"""Assemble owned Ubuntu/Gondolin assets; never change host accounts or services."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import uuid

source = Path(__file__).resolve().parents[3]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--installation', required=True, type=Path,
                    help='Retained output of tests/proof/vm-install.py')
parser.add_argument('--pinned-assets', required=True, type=Path)
parser.add_argument('--node', required=True, type=Path)
parser.add_argument('--output', required=True, type=Path, help='New owned directory')
parser.add_argument('--full-release', action='store_true', help='Include the verified immutable release for live service journeys')
args = parser.parse_args()
assert platform.system() == 'Linux' and os.geteuid() != 0
assert subprocess.check_output([args.node, '--version'], text=True).strip() == 'v24.22.3'
arch = {'aarch64': 'arm64', 'x86_64': 'amd64'}[platform.machine()]
stock_ids = {'arm64': '54dcf475-f250-58af-9aec-79b62dab0ad1',
             'amd64': '4f070f59-d228-53fd-bdcc-0ad0c8c9e7f9'}


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


stock = json.loads((args.pinned_assets / 'manifest.json').read_text())
assert stock['buildId'] == stock_ids[arch]
for key in ['kernel', 'initramfs', 'rootfs']:
    assert digest(args.pinned_assets / stock['assets'][key]) == stock['checksums'][key]
installation = args.installation.resolve()
deployment = json.loads((installation / 'var/lib/crew/deployment.json').read_text())
assert deployment['version'] == 1 and not deployment['servicesActivated']
runtime = Path(deployment['runtime']).relative_to('/')
assert deployment['applicationCommit'] in str(runtime)
for name, expected in deployment['tools'].items():
    assert digest(installation / runtime / name) == expected
for name, expected in deployment['managedFiles'].items():
    assert digest(installation / name) == expected
output = args.output.absolute()
output.mkdir(mode=0o700)  # Exclusive: failed builds remain available for inspection.
context = output / 'context'
context.mkdir(mode=0o700)
(context / 'modules').mkdir(mode=0o755)
with (output / 'build.log').open('wb') as log:
    def run(command):
        subprocess.run(command, check=True, stdout=log, stderr=log)

    for request in ['rdump /lib/modules ' + str(context / 'modules'),
                    'dump /usr/bin/sandboxd ' + str(context / 'sandboxd'),
                    'dump /usr/bin/sandboxfs ' + str(context / 'sandboxfs')]:
        # rdump cannot chown host files to guest IDs; Docker COPY restores Root
        # ownership. File contents are checked below before building the image.
        run(['debugfs', '-R', request, str(args.pinned_assets / stock['assets']['rootfs'])])
    modules = list((context / 'modules/modules').glob('*'))
    assert len(modules) == 1 and modules[0].is_dir()
    count = 0
    for module in modules[0].rglob('*.ko.gz'):
        content = gzip.decompress(module.read_bytes())
        assert content.startswith(b'\x7fELF')
        module.with_suffix('').write_bytes(content)
        module.with_suffix('').chmod(0o644)
        module.unlink()
        count += 1
    assert count > 0
    # Ubuntu libkmod does not decode the Alpine image's gzip modules. depmod in
    # the image indexes the decompressed modules for this exact pinned kernel.
    shutil.copyfile(args.pinned_assets / stock['assets']['kernel'], context / 'kernel')
    payload = context / 'payload'
    payload.mkdir(mode=0o755)
    for name in [*deployment['managedFiles'], 'var/lib/crew/deployment.json']:
        relative = Path(name)
        assert not relative.is_absolute() and '..' not in relative.parts
        target = payload / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(installation / relative, target)
        target.chmod((installation / relative).stat().st_mode & 0o777)
    shutil.copytree(installation / runtime, payload / runtime)
    release_marker = None
    if args.full_release:
        sys.dont_write_bytecode = True
        sys.path.insert(0, str(source / 'deploy/vm'))
        from install import records
        release = Path(deployment['release']).relative_to('/')
        marker = json.loads((installation / release / '.release.json').read_text())
        assert marker['commit'] == deployment['applicationCommit'] and marker['tree'] == records(installation / release)
        shutil.copytree(installation / release, payload / release, symlinks=True)
        release_marker = digest(payload / release / '.release.json')
    for path in [payload, *payload.rglob('*')]:
        if args.full_release and (path == payload / release or payload / release in path.parents):
            continue  # Preserve the installer's immutable file/directory modes.
        if not path.is_symlink():
            path.chmod(0o755 if path.is_dir() else path.stat().st_mode & 0o755)
    if args.full_release:
        assert marker['tree'] == records(payload / release)
    for name in ['accounts.py', 'rootless.py', 'workspace-filesystem.py', 'service_inventory.py', 'capture-files.py', 'temporal.py']:
        shutil.copyfile(source / 'deploy/vm' / name, context / name)
    shutil.copyfile(Path(__file__).with_name('Dockerfile'), context / 'Dockerfile')
    shutil.copyfile(Path(__file__).with_name('shared-authority.service'), context / 'shared-authority.service')
    shutil.copyfile(Path(__file__).with_name('shared-authority.py'), context / 'shared-authority.py')
    base = 'ubuntu@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac'
    run(['docker', 'pull', '--platform', 'linux/' + arch, base])
    run(['docker', 'save', base, '-o', str(context / 'container.tar')])
    tag = 'crew-proof-ubuntu:' + uuid.uuid4().hex
    packages = json.loads((source / 'deploy/vm/pins.json').read_text())['systemPackages']
    assert json.loads((installation / 'etc/crew/public/broker-tools.json').read_text())['systemPackages'] == packages
    run(['docker', 'build', '--platform', 'linux/' + arch, '--tag', tag,
         '--build-arg', 'GIT_VERSION=' + packages['git'], '--build-arg', 'SSH_VERSION=' + packages['openssh-client'], str(context)])
    image = subprocess.check_output(['docker', 'image', 'inspect', tag, '--format', '{{.Id}}'], text=True).strip()
    provenance = {'installationCommit': deployment['applicationCommit'], 'installationId': deployment['installationId'],
                  'pinnedImage': stock['buildId'], 'ociImage': image, 'ownedTag': tag,
                  'decompressedModules': count, 'containerArchiveSha256': digest(context / 'container.tar'),
                  'fullRelease': args.full_release, 'releaseMarkerSha256': release_marker,
                  'inputs': {str(p.relative_to(source)): digest(p) for p in
                             [Path(__file__), Path(__file__).with_name('Dockerfile'), Path(__file__).with_name('assemble.mjs'), Path(__file__).with_name('shared-authority.service'), Path(__file__).with_name('shared-authority.py'),
                              *[source / 'deploy/vm' / n for n in ['accounts.py', 'rootless.py', 'workspace-filesystem.py', 'service_inventory.py', 'capture-files.py', 'temporal.py', 'pins.json']]]}}
    (output / 'provenance.json').write_text(json.dumps(provenance, indent=2) + '\n')
    run([args.node, Path(__file__).with_name('assemble.mjs'), output, args.pinned_assets, image,
         '16384' if args.full_release else '8192'])
print(json.dumps({'assets': str(output / 'assets'), 'provenance': str(output / 'provenance.json')}))
