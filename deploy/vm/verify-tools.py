#!/usr/bin/env python3
"""Exercise archive integrity, repeat installs and changed installed bytes."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlsplit

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--cache', type=Path, required=True)
args = parser.parse_args()
installer = Path(__file__).with_name('install-tools.py')
pins = json.loads(installer.with_name('pins.json').read_text())
with tempfile.TemporaryDirectory(prefix='crew-install-tools-') as directory:
    root = Path(directory)
    prefix, cache = root / 'tools', root / 'cache'
    command = ['/usr/bin/python3', str(installer), '--prefix', str(prefix), '--cache', str(args.cache), '--tool', 'caddy']
    first = subprocess.run(command, check=True, capture_output=True)
    second = subprocess.run(command, check=True, capture_output=True)
    assert first.stdout == second.stdout
    executable = Path(first.stdout.decode().strip().split('=', 1)[1])
    assert subprocess.run([executable, 'version'], check=True, capture_output=True).stdout.startswith(b'v2.11.9 ')
    with executable.open('ab') as stream:
        stream.write(b'fixture-altered-installed-bytes')
    altered = subprocess.run(command, capture_output=True)
    assert altered.returncode != 0 and b'differs from its pin' in altered.stderr
    cache.mkdir()
    # A corrupt cached archive must fail before extraction, leaving no version.
    architecture = 'arm64' if 'arm64' in executable.parent.name else 'amd64'
    name = urlsplit(pins['tools']['caddy']['archives'][architecture]['url']).path.rsplit('/', 1)[1]
    (cache / name).write_bytes(b'fixture-corrupt-archive')
    rejected = subprocess.run(['/usr/bin/python3', str(installer), '--prefix', str(root / 'fresh'),
        '--cache', str(cache), '--tool', 'caddy'], capture_output=True)
    assert rejected.returncode != 0 and b'failed its pinned checksum' in rejected.stderr
    assert not list((root / 'fresh').iterdir())
    print('Verified executable, repeat install, installed-byte alteration and corrupt-cache rejection')
