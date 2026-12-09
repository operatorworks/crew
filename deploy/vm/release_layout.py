#!/usr/bin/env python3
"""Shared immutable release tree, managed-file rendering, and deployment manifest validation."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from service_inventory import service_roles, rendered_inventory, stopped_units

REQUIRED_RUNTIME_BINARIES = ('node', 'gh', 'caddy', 'age', 'rootlesskit', 'docker')


def file_digest(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def release_records(directory: Path) -> dict:
    """Canonical tree inventory recorded in `.release.json` by install.py and verified by rollback.py."""
    result = {}
    for path in sorted(directory.rglob('*')):
        name = path.relative_to(directory).as_posix()
        if name == '.release.json':
            continue
        if path.is_symlink():
            result[name] = {'link': os.readlink(path)}
        elif path.is_file():
            result[name] = {'sha256': file_digest(path), 'mode': path.stat().st_mode & 0o777}
        elif path.is_dir():
            result[name] = {'directoryMode': path.stat().st_mode & 0o777}
        else:
            raise ValueError('Unexpected release entry')
    return result


def render_caddyfile(hostname: str) -> bytes:
    """Public, non-secret Caddy configuration: /v1/* allowlist + immediate SSE flushing."""
    return f'''{{
    admin off
}}
{hostname} {{
    handle /v1/* {{
        reverse_proxy 127.0.0.1:8080 {{
            flush_interval -1
            transport http {{
                dial_timeout 5s
            }}
        }}
    }}
    handle {{
        respond 404
    }}
}}
'''.encode()


def render_managed_files(templates: Path, release_path: Path, runtime_path: Path,
                         installation_id: str, hostname: str, gh_bytes: bytes) -> tuple[dict[str, tuple[bytes, int]], dict[str, str], dict]:
    """Render every host-managed file for a release in memory.

    Returns (files_by_rel -> (bytes, mode), digests_by_rel, service_inventory).
    """
    planned: dict[str, tuple[bytes, int]] = {}
    managed: dict[str, str] = {}

    def put(relative: str, content: bytes, mode: int = 0o644) -> None:
        planned[relative] = (content, mode)
        managed[relative] = hashlib.sha256(content).hexdigest()

    put('usr/bin/gh', gh_bytes, 0o555)
    broker_pins = json.loads((templates / 'pins.json').read_text())
    put('etc/crew/public/broker-tools.json', (json.dumps({
        'systemPackages': broker_pins['systemPackages'],
        'githubCliVersion': broker_pins['tools']['github']['version']}, sort_keys=True) + '\n').encode())

    roles, _ = service_roles(templates)
    for template in sorted([*templates.glob('*.service'), *templates.glob('*.timer')]):
        content = template.read_text().replace('/opt/crew/current', str(release_path)).replace('/opt/crew/runtime/bin', str(runtime_path))
        put('etc/systemd/system/' + template.name, content.encode())

    inventory = rendered_inventory(templates, installation_id, managed)
    capture_backend_conditions = (b'[Unit]\nConditionPathExists=|!/var/lib/crew/backup-capture/inhibit\n'
                                  b'ConditionPathExists=|/run/crew-backup-capture/hold.env\n')
    for name, role in roles['services'].items():
        if role['workspace']:
            put('etc/systemd/system/' + name + '.d/workspace-filesystem.conf',
                b'[Unit]\nRequires=crew-workspace-filesystem.service\nAfter=crew-workspace-filesystem.service\n')
        if role['role'] not in {'auxiliary', 'operator', 'maintenance'}:
            put('etc/systemd/system/' + name + '.d/capture-inhibit.conf',
                capture_backend_conditions if role['role'] in {'backend', 'temporal', 'execution', 'storage'}
                else b'[Unit]\nConditionPathExists=!/var/lib/crew/backup-capture/inhibit\n')
        if role['role'] == 'storage':
            put('etc/systemd/system/' + name + '.d/consumer-order.conf',
                ('[Unit]\nBefore=' + ' '.join(stopped_units(inventory)) + '\n').encode())

    put('usr/lib/sysusers.d/crew.conf', (templates / 'crew-accounts.conf').read_bytes())
    put('usr/lib/tmpfiles.d/crew.conf', (templates / 'crew-directories.conf').read_bytes())
    put('usr/lib/tmpfiles.d/crew-broker-scopes.conf', (templates / 'crew-broker-scopes.conf').read_bytes())
    put('etc/systemd/user/crew-docker.service',
        (templates / 'crew-docker.user-unit').read_text().replace('/opt/crew/runtime/bin', str(runtime_path)).encode())
    put('etc/systemd/system/user@2001.service.d/crew-delegate.conf',
        capture_backend_conditions + b'[Service]\nDelegate=cpu cpuset io memory pids\n')
    put('etc/crew/public/service-inventory.json', (json.dumps(inventory, sort_keys=True, indent=2) + '\n').encode())
    put('etc/apparmor.d/crew-rootlesskit', f'''abi <abi/4.0>,
include <tunables/global>
"{runtime_path}/rootlesskit" flags=(unconfined) {{
  userns,
}}
'''.encode())
    put('etc/crew/public/docker.json', (json.dumps({
        'hosts': ['unix:///run/user/2001/docker.sock'],
        'data-root': '/var/lib/crew/execution/docker',
        'exec-root': '/run/user/2001/docker-exec',
        'exec-opts': ['native.cgroupdriver=systemd'],
        'features': {'containerd-snapshotter': False},
        'log-driver': 'local', 'log-opts': {'max-size': '10m', 'max-file': '3'},
        'live-restore': False}, sort_keys=True) + '\n').encode())
    put('etc/crew/public/Caddyfile', render_caddyfile(hostname))
    return planned, managed, inventory


def validate_deployment_manifest(data: object) -> dict:
    """Validate deployment.json structure and require commit/release/runtime agreement."""
    if not isinstance(data, dict) or data.get('version') != 1:
        raise ValueError('Invalid deployment manifest version')
    commit = data.get('applicationCommit')
    if not isinstance(commit, str) or not re.fullmatch(r'[a-f0-9]{40}', commit):
        raise ValueError('Invalid applicationCommit in deployment manifest')
    install_id = data.get('installationId')
    if not isinstance(install_id, str):
        raise ValueError('Invalid installationId in deployment manifest')
    try:
        uuid.UUID(install_id)
    except ValueError as exc:
        raise ValueError('Invalid installationId in deployment manifest') from exc
    hostname = data.get('hostname')
    if (not isinstance(hostname, str)
            or not re.fullmatch(r'(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?', hostname)
            or '.' not in hostname or '..' in hostname):
        raise ValueError('Invalid hostname in deployment manifest')
    expected_release = f'/opt/crew/releases/{commit}'
    expected_runtime = f'/opt/crew/runtime/{commit}/bin'
    if data.get('release') != expected_release or data.get('runtime') != expected_runtime:
        raise ValueError('Deployment release/runtime paths do not match applicationCommit')
    managed = data.get('managedFiles')
    if not isinstance(managed, dict) or not managed:
        raise ValueError('Deployment manifest is missing managedFiles')
    return data


def load_deployment_paths(deployment_path: Path, root: Path = Path('/')) -> tuple[str, str]:
    if deployment_path.is_symlink() or not deployment_path.is_file():
        raise ValueError('Crew deployment manifest is missing')
    manifest = validate_deployment_manifest(json.loads(deployment_path.read_text()))
    rel_dir = root / manifest['release'].lstrip('/')
    rt_dir = root / manifest['runtime'].lstrip('/')
    if rel_dir.is_symlink() or not rel_dir.is_dir() or rt_dir.is_symlink() or not rt_dir.is_dir():
        raise ValueError('Crew release or runtime directory is missing')
    return manifest['release'], manifest['runtime']


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--print-paths':
        try:
            release, runtime = load_deployment_paths(Path(sys.argv[2]))
            print(release, runtime)
        except Exception as exc:
            raise SystemExit(str(exc))
    else:
        raise SystemExit('Usage: release_layout.py --print-paths DEPLOYMENT_JSON')
