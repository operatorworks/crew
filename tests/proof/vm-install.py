#!/usr/bin/env python3
"""Stage the actual committed release twice without touching service credentials."""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import signal
import tempfile
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--tools', type=Path, required=True)
parser.add_argument('--commit', help='Exact owned qualification commit; defaults to HEAD')
parser.add_argument('--keep', type=Path, help='Owned empty staging root, retained for diagnostics')
args = parser.parse_args()
source = Path(__file__).resolve().parents[2]
commit = args.commit or subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'HEAD'], text=True).strip()
assert re.fullmatch(r'[a-f0-9]{40}', commit)
assert subprocess.check_output(['git', '-C', str(source), 'cat-file', '-t', commit], text=True).strip() == 'commit'
root = args.keep or Path(tempfile.mkdtemp(prefix='crew-vm-install-'))
root.mkdir(exist_ok=True, mode=0o700)
assert not list(root.iterdir()), 'Use an empty owned staging root'
private = root / 'etc/crew'
private.parent.mkdir(mode=0o755)
private.mkdir(parents=True, mode=0o711)
credentials = {}
for name in ['gateway.env', 'coding.env', 'notifications.env', 'go.json', 'apns.p8', 'spaces.json', 'github.json', 'temporal-postgres.json']:
    path = private / name
    path.write_text('CREW_PRIVATE_INSTALL_FIXTURE_' + uuid.uuid4().hex)
    path.chmod(0o600)
    credentials[name] = (path.read_bytes(), path.stat().st_mode, path.stat().st_mtime_ns)
command = ['/usr/bin/python3', str(source / 'deploy/vm/install.py'), '--root', str(root), '--source', str(source),
    '--commit', commit, '--tools', str(args.tools), '--installation-id', str(uuid.uuid4()), '--hostname', 'crew.example.com']


def run_install(timeout, check=True):
    process = subprocess.Popen(command, start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except BaseException:
        os.killpg(process.pid, signal.SIGKILL)
        process.communicate()
        raise
    result = subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
    if check:
        if result.returncode:
            raise RuntimeError('Installation failed; inspect the owned fixture diagnostics at ' + str(root))
        print(stdout.decode().strip())
    return result


try:
    private.parent.chmod(0o775)
    refused = run_install(timeout=30, check=False)
    assert refused.returncode != 0, 'A writable installation parent must be refused'
    private.parent.chmod(0o755)
    for attempt in range(2):
        run_install(timeout=1000)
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
    user_unit = (root / 'etc/systemd/user/crew-docker.service').read_text()
    assert manifest['runtime'] + '/dockerd-rootless.sh' in user_unit
    assert 'ConditionUser=crew-execution' in user_unit and 'Delegate=yes' in user_unit
    daemon = json.loads((root / 'etc/crew/public/docker.json').read_text())
    assert daemon['hosts'] == ['unix:///run/user/2001/docker.sock']
    assert daemon['exec-opts'] == ['native.cgroupdriver=systemd']
    assert daemon['features'] == {'containerd-snapshotter': False}
    for unit in (root / 'etc/systemd/system').glob('*.service'):
        text = unit.read_text()
        assert '/opt/crew/current' not in text and '/opt/crew/runtime/bin' not in text
        assert manifest['release'] in text or unit.name in {'crew-caddy.service', 'crew-backup-alert.service'}
    caddy = subprocess.check_output([runtime / 'caddy', 'adapt', '--config', private / 'public/Caddyfile', '--adapter', 'caddyfile'], stderr=subprocess.DEVNULL)
    adapted = json.loads(caddy)
    assert adapted['admin']['disabled'] is True
    assert b'127.0.0.1:8080' in caddy and b'"flush_interval":-1' in caddy
    for relative in manifest['managedFiles']:
        value = (root / relative).read_bytes()
        assert not any(original[0] in value for original in credentials.values())
    github = root / 'usr/bin/gh'
    broker_pins = json.loads((root / 'etc/crew/public/broker-tools.json').read_text())
    assert github.read_bytes() == (runtime / 'gh').read_bytes()
    assert github.stat().st_mode & 0o777 == 0o555
    assert subprocess.check_output([github, '--version'], env={'PATH': '/usr/bin:/bin', 'HOME': str(root),
        'XDG_STATE_HOME': str(root / 'gh-state'), 'GH_TELEMETRY': 'disabled', 'DO_NOT_TRACK': '1', 'GH_NO_UPDATE_NOTIFIER': '1'},
        text=True).startswith('gh version ' + broker_pins['githubCliVersion'] + ' ')
    modified = github.read_bytes() + b'owned-unmanaged-program-change'
    deployment_bytes = (root / 'var/lib/crew/deployment.json').read_bytes()
    with tempfile.TemporaryDirectory(prefix='owned-gh-replacement-', dir=github.parent) as directory:
        original, replacement = Path(directory) / 'original', Path(directory) / 'replacement'
        replacement.write_bytes(modified)
        replacement.chmod(0o555)
        # Replacing the path preserves the installed inode even if a CLI helper still has it open.
        os.replace(github, original)
        try:
            os.replace(replacement, github)
            refused = run_install(timeout=120, check=False)
            assert refused.returncode != 0 and github.read_bytes() == modified
            assert (root / 'var/lib/crew/deployment.json').read_bytes() == deployment_bytes
            for name, saved in credentials.items():
                path = private / name
                assert (path.read_bytes(), path.stat().st_mode, path.stat().st_mtime_ns) == saved
        finally:
            os.replace(original, github)
    print('Actual committed release built; repeat install preserved every private credential; immutable paths and Caddy SSE configuration verified')
finally:
    # Keep a failed build's private logs available. The caller owns removal.
    print('Owned deployment fixture directory: ' + str(root))
