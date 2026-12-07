#!/usr/bin/env python3
"""Stage the actual committed release twice without touching service credentials."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--tools', type=Path, required=True)
parser.add_argument('--keep', type=Path, help='Owned empty staging root, retained for diagnostics')
args = parser.parse_args()
source = Path(__file__).resolve().parents[2]
commit = subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'HEAD'], text=True).strip()
root = args.keep or Path(tempfile.mkdtemp(prefix='crew-vm-install-'))
root.mkdir(exist_ok=True)
assert not list(root.iterdir()), 'Use an empty owned staging root'
private = root / 'etc/crew'
private.mkdir(parents=True, mode=0o711)
credentials = {}
for name in ['gateway.env', 'coding.env', 'notifications.env', 'go.json', 'apns.p8', 'spaces.json', 'github.json', 'temporal-postgres.json']:
    path = private / name
    path.write_text('CREW_PRIVATE_INSTALL_FIXTURE_' + uuid.uuid4().hex)
    path.chmod(0o600)
    credentials[name] = (path.read_bytes(), path.stat().st_mode, path.stat().st_mtime_ns)
command = ['/usr/bin/python3', str(source / 'deploy/vm/install.py'), '--root', str(root), '--source', str(source),
    '--commit', commit, '--tools', str(args.tools), '--installation-id', str(uuid.uuid4()), '--hostname', 'crew.example.com']
try:
    for attempt in range(2):
        subprocess.run(command, check=True, timeout=1000)
        for name, original in credentials.items():
            path = private / name
            assert (path.read_bytes(), path.stat().st_mode, path.stat().st_mtime_ns) == original
    manifest = json.loads((root / 'var/lib/crew/deployment.json').read_text())
    assert not manifest['servicesActivated'] and not manifest['runtimeQualified']
    release = root / manifest['release'].lstrip('/')
    assert (release / 'src/service/coding-worker.ts').read_bytes() == (source / 'src/service/coding-worker.ts').read_bytes()
    runtime = root / manifest['runtime'].lstrip('/')
    assert subprocess.check_output([runtime / 'node', '--version'], text=True).strip() == 'v24.22.3'
    for name, digest in manifest['tools'].items():
        assert hashlib.file_digest((runtime / name).open('rb'), 'sha256').hexdigest() == digest
        assert not (runtime / name).is_symlink()
    for unit in (root / 'etc/systemd/system').glob('*.service'):
        text = unit.read_text()
        assert '/opt/crew/current' not in text and '/opt/crew/runtime/bin' not in text
        assert manifest['release'] in text or unit.name == 'crew-caddy.service'
    caddy = subprocess.check_output([runtime / 'caddy', 'adapt', '--config', private / 'public/Caddyfile', '--adapter', 'caddyfile'], stderr=subprocess.DEVNULL)
    adapted = json.loads(caddy)
    assert adapted['admin']['disabled'] is True
    assert b'127.0.0.1:8080' in caddy and b'"flush_interval":-1' in caddy
    for relative in manifest['managedFiles']:
        value = (root / relative).read_bytes()
        assert not any(original[0] in value for original in credentials.values())
    print('Actual committed release built; repeat install preserved every private credential; immutable paths and Caddy SSE configuration verified')
finally:
    # Keep a failed build's private logs available. The caller owns removal.
    print('Owned deployment fixture directory: ' + str(root))
