#!/usr/bin/env python3
"""Install reviewed public tool archives into immutable version directories."""
import argparse
import json
import os
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit
from urllib.request import urlopen

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_layout import file_digest, host_arch, pinned_tool_dir, verify_pin_marker, write_pin_marker

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--prefix', type=Path, required=True)
parser.add_argument('--cache', type=Path, required=True)
parser.add_argument('--pins', type=Path, default=Path(__file__).with_name('pins.json'))
parser.add_argument('--tool', action='append')
args = parser.parse_args()
pins = json.loads(args.pins.read_text())
if args.tool and any(name not in pins['tools'] for name in args.tool):
    parser.error('Unknown tool requested against pins.json')
try:
    machine = host_arch()
except ValueError as exc:
    parser.error(str(exc))
args.prefix.mkdir(parents=True, exist_ok=True)
args.cache.mkdir(parents=True, exist_ok=True)


for name in args.tool or pins['tools']:
    tool = pins['tools'][name]
    artifact = tool['archives'][machine]
    target = pinned_tool_dir(args.prefix, name, tool, machine)
    if target.exists() or target.is_symlink():
        if target.is_symlink():
            raise SystemExit('A versioned tool directory cannot be a symbolic link')
        try:
            verify_pin_marker(target, artifact, require_owner_uid=os.geteuid(), label=f'Pinned tool {name}')
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            raise SystemExit('An installed tool differs from its pin; preserve it and inspect the installation') from exc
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
            write_pin_marker(staging, artifact['sha256'])
            staging.rename(target)
    for command, relative in artifact['commands'].items():
        executable = target / relative
        if not executable.is_file() or not os.access(executable, os.X_OK):
            raise SystemExit('Pinned archive is missing a declared executable')
        print(f'{command}={executable}')
