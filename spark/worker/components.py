"""Validate the exact model file set and hash regular files through read-only descriptors."""
import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import stat

HERE = Path(__file__).resolve().parent
REGISTRY = json.loads((HERE / 'registry.json').read_text())
FIELDS = {'model', 'role', 'file', 'repo', 'revision', 'bytes', 'sha256'}


def validate(model, entries):
    files = REGISTRY[model]['files']
    if not isinstance(entries, list) or len(entries) != len(files):
        raise ValueError('incomplete manifest')
    seen = set()
    for item in entries:
        if set(item) != FIELDS or item['model'] != model:
            raise ValueError('invalid component fields')
        path = item['file']
        if path in seen or path not in files or item['role'] != files[path]:
            raise ValueError('unexpected component')
        seen.add(path)
        if (item['repo'] != '/'.join(path.split('/')[:2])
                or not re.fullmatch('[a-f0-9]{40}', item['revision'])
                or not re.fullmatch('[a-f0-9]{64}', item['sha256'])
                or type(item['bytes']) is not int or item['bytes'] <= 0):
            raise ValueError('invalid component identity')
    return entries


def verify(root, model, entries):
    for entry in validate(model, entries):
        parts = [REGISTRY[model]['directory'], *entry['file'].split('/')]
        directory = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
        fd = os.open(root, directory)
        try:
            for part in parts[:-1]:
                child = os.open(part, directory, dir_fd=fd)
                os.close(fd)
                fd = child
            with os.fdopen(os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), 'rb') as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size != entry['bytes']:
                    raise ValueError('component size mismatch')
                # Verification scans every byte once. Release clean weight pages before
                # CUDA requests unified memory for its context and model allocations.
                os.posix_fadvise(source.fileno(), 0, 0, os.POSIX_FADV_SEQUENTIAL)
                actual = hashlib.file_digest(source, 'sha256').hexdigest()
                os.posix_fadvise(source.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
                if actual != entry['sha256']:
                    raise ValueError('component digest mismatch')
        finally:
            os.close(fd)


def project(model, inventory, recommended):
    if inventory['verified'] is not True:
        raise ValueError('unverified source')
    rows = {r['repo']+'/'+r['file']: r for r in recommended}
    files = REGISTRY[model]['files']
    result = []
    for item in inventory['files']:
        path = item['path']
        row = rows[path]
        if (row['repo'] != item['repo'] or row['revision'] != item['revision']
                or int(row['bytes']) != item['size'] or item['remote_sha256'] != item['sha256']
                or row['lfs_sha256'] and row['lfs_sha256'] != item['sha256']):
            raise ValueError('inventory mismatch')
        result.append(dict(model=model, role=files[path], file=path, repo=row['repo'],
                           revision=row['revision'], bytes=item['size'], sha256=item['sha256']))
    return validate(model, result)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('model', choices=REGISTRY)
    parser.add_argument('--inventory', type=Path)
    parser.add_argument('--recommended', type=Path)
    parser.add_argument('--manifest', type=Path)
    args = parser.parse_args()
    if args.inventory and args.recommended and not args.manifest:
        with args.recommended.open() as source:
            print(json.dumps(project(args.model, json.loads(args.inventory.read_text()), csv.DictReader(source)), indent=2))
    elif args.manifest and not args.inventory and not args.recommended:
        verify(os.environ['OP_MODEL_ROOT'], args.model, json.loads(args.manifest.read_text()))
    else:
        parser.error('supply manifest or inventory and recommended CSV')
