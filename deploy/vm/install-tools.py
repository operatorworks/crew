#!/usr/bin/env python3
"""Install reviewed public tool archives into immutable version directories."""
import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit
from urllib.request import urlopen

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_layout import file_digest, release_records

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--prefix', type=Path, required=True)
parser.add_argument('--cache', type=Path, required=True)
parser.add_argument('--pins', type=Path, default=Path(__file__).with_name('pins.json'))
parser.add_argument('--tool', action='append')
args = parser.parse_args()
pins = json.loads(args.pins.read_text())
if args.tool and any(name not in pins['tools'] for name in args.tool):
    parser.error('Unknown tool requested against pins.json')
machine = {'x86_64': 'amd64', 'aarch64': 'arm64'}.get(platform.machine())
if platform.system() != 'Linux' or machine is None:
    parser.error('The VM tool bundle supports Linux x64 and ARM64')
args.prefix.mkdir(parents=True, exist_ok=True)
args.cache.mkdir(parents=True, exist_ok=True)


def tree(root):
    return release_records(root, exclude=('.pin.json',))


for name in args.tool or pins['tools']:
    tool = pins['tools'][name]
    artifact = tool['archives'][machine]
    target = args.prefix / f'{name}-{tool["version"]}-{machine}'
    if target.exists() or target.is_symlink():
        if target.is_symlink():
            raise SystemExit('A versioned tool directory cannot be a symbolic link')
        marker = json.loads((target / '.pin.json').read_text())
        if marker['archiveSha256'] != artifact['sha256'] or marker['tree'] != tree(target):
            raise SystemExit('An installed tool differs from its pin; preserve it and inspect the installation')
    else:
        archive = args.cache / urlsplit(artifact['url']).path.rsplit('/', 1)[1]
        if not archive.exists():
            if urlsplit(artifact['url']).scheme != 'https':
                raise SystemExit('Tool downloads require HTTPS')
            with tempfile.NamedTemporaryFile(dir=args.cache, delete=False) as output:
                temporary = Path(output.name)
                try:
                    with urlopen(artifact['url'], timeout=30) as response:
                        shutil.copyfileobj(response, output)
                    output.flush()
                    os.fsync(output.fileno())
                    if file_digest(temporary) != artifact['sha256']:
                        raise SystemExit('Downloaded tool archive failed its pinned checksum')
                    temporary.replace(archive)
                finally:
                    temporary.unlink(missing_ok=True)
        if archive.is_symlink() or not archive.is_file() or file_digest(archive) != artifact['sha256']:
            raise SystemExit('Cached tool archive failed its pinned checksum')
        with tempfile.TemporaryDirectory(dir=args.prefix, prefix='.install-') as directory:
            staging = Path(directory) / 'payload'
            staging.mkdir(mode=0o755)
            with tarfile.open(archive) as bundle:
                bundle.extractall(staging, filter='data')
            for path in staging.rglob('*'):
                if not path.is_symlink():
                    path.chmod(path.stat().st_mode & 0o755)
            marker = {'archiveSha256': artifact['sha256'], 'tree': tree(staging)}
            (staging / '.pin.json').write_text(json.dumps(marker, sort_keys=True) + '\n')
            (staging / '.pin.json').chmod(0o644)
            staging.rename(target)
    for command, relative in artifact['commands'].items():
        executable = target / relative
        if not executable.is_file() or not os.access(executable, os.X_OK):
            raise SystemExit('Pinned archive is missing a declared executable')
        print(f'{command}={executable}')
