#!/usr/bin/env python3
"""Build owned coding/egress image archives for the reference Ubuntu drill.

This assembles images with host Docker. Job execution remains inside the guests.
Retain the new output directory and uniquely tagged images, including failures.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output', required=True, type=Path, help='New owned directory')
parser.add_argument('--node', required=True, type=Path)
args = parser.parse_args()
assert os.geteuid() != 0
repo = Path(__file__).resolve().parents[3]
node = args.node.resolve()
assert subprocess.check_output([str(node), '--version'], text=True).strip() == 'v24.22.3'
output = args.output.absolute(); output.mkdir(mode=0o700)


def sha(path):
    with path.open('rb') as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def copy(context, source, destination=None):
    path = repo / source
    assert path.is_file() and not path.is_symlink()
    target = context / (destination or path.name)
    shutil.copyfile(path, target); target.chmod(0o444)
    return source, sha(path)


def run(command, log, timeout=600):
    subprocess.run(command, cwd=repo, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                   timeout=timeout, check=True)


for name, packaging, files in [
    ('tools', 'coding-tools', ['Dockerfile', '.dockerignore', 'tool.mjs', 'tool-launch.c', 'checkout-launch.c', 'quota-guard.h']),
    ('proxy', 'coding-egress', ['Dockerfile', '.dockerignore', 'job-egress-health.mjs', 'package.json']),
]:
    context = output / (name + '-context'); context.mkdir(mode=0o700)
    inputs = dict(copy(context, 'packaging/' + packaging + '/' + item) for item in files)
    record = {'scope': 'owned fixture; not deployed'}
    if name == 'tools':
        staged = subprocess.check_output([str(node), str(repo / 'scripts/stage-checkout-worker.mjs'), str(context / 'checkout')],
                                         cwd=repo, timeout=60, text=True)
        record['checkoutInputs'] = json.loads(staged)
    else:
        for item in ['job-egress-proxy.ts', 'job-egress-contract.ts', 'job-egress-policy.ts', 'webhook-target.ts']:
            key, value = copy(context, 'src/service/' + item); inputs[key] = value
        staged = subprocess.check_output(['bash', str(repo / 'scripts/stage-zod'), str(context / 'zod')],
                                         cwd=repo, timeout=60, text=True)
        record['schemaPackage'] = json.loads(staged)
        for path in ['scripts/stage-zod', 'package-lock.json']: inputs[path] = sha(repo / path)
    tag = 'crew-owned-reference-' + name + ':' + uuid.uuid4().hex
    iid = output / (name + '.iid'); archive = output / (name + '.tar')
    with (output / (name + '-build.log')).open('xb') as log:
        run(['docker', 'build', '--iidfile', str(iid), '--tag', tag, str(context)], log)
        image = subprocess.check_output(['docker', 'image', 'inspect', tag, '--format', '{{.Id}}'], text=True).strip()
        assert image == iid.read_text().strip() and len(image) == 71 and image.startswith('sha256:')
        run(['docker', 'image', 'save', '--output', str(archive), tag], log)
    archive.chmod(0o600)
    for path, expected in inputs.items(): assert sha(repo / path) == expected, path
    for entry in record.get('checkoutInputs', {}).get('inputs', []): assert sha(repo / entry['path']) == entry['digest'], entry['path']
    record.update(imageId=image, tag=tag, archive=str(archive), archiveSha256=sha(archive),
                  archiveBytes=archive.stat().st_size, archiveFormat='docker_save_owned_tag', inputs=inputs)
    with (output / (name + '-image.json')).open('x') as receipt:
        os.fchmod(receipt.fileno(), 0o600); json.dump(record, receipt, indent=2); receipt.write('\n')
print(json.dumps({'fixtures': str(output), 'records': ['tools-image.json', 'proxy-image.json']}))
