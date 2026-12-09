#!/usr/bin/env python3
"""Shared immutable release tree, host-mutation primitives, managed-file rendering, and deployment manifest validation."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from service_inventory import service_roles, rendered_inventory, stopped_units

NATIVE_HELPER_BINARIES = (
    'member-launch',
    'job-workspace',
    'job-runtime-launch',
    'job-network-guard',
    'job-worker-lock',
    'job-peer-credentials',
    'job-broker-launch',
    'job-broker-service-launch',
    'job-git-push-guard',
    'job-git-credential',
)


def file_digest(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def validate_hostname(hostname: object) -> str:
    """Single hostname validation rule shared by install.py, rollback.py, check_host.py, and wrappers."""
    if (not isinstance(hostname, str)
            or not re.fullmatch(r'(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?', hostname)
            or '.' not in hostname or '..' in hostname):
        raise ValueError('A public operator-controlled hostname is required')
    return hostname


def write_atomic(destination: Path, content: bytes, mode: int = 0o644) -> str:
    if destination.is_symlink():
        raise ValueError('Managed installation file cannot be a symbolic link')
    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
            temporary.chmod(mode)
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
    return hashlib.sha256(content).hexdigest()


def sync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def expected_runtime_binaries(release: Path) -> list[str]:
    """Exact full set of pinned tool and native helper binaries expected in /opt/crew/runtime/<commit>/bin."""
    pins = json.loads((release / 'deploy/vm/pins.json').read_text())
    names: set[str] = set(NATIVE_HELPER_BINARIES)
    for tool in pins.get('tools', {}).values():
        archives = tool.get('archives', {})
        if not archives:
            continue
        first_arch = next(iter(archives.values()))
        for cmd_name in first_arch.get('commands', {}):
            if cmd_name != 'npm':
                names.add(cmd_name)
    return sorted(names)


def validate_managed_relative_path(relative: object) -> str:
    """Validate that a managedFiles key is a normalized root-relative path with no traversal."""
    if not isinstance(relative, str) or not relative or '\x00' in relative or relative.startswith('/'):
        raise ValueError('Managed file path must be a normalized relative path')
    parts = relative.split('/')
    if any(part in {'', '.', '..'} for part in parts):
        raise ValueError('Managed file path cannot contain empty, dot, or parent segments')
    normalized = '/'.join(parts)
    if normalized != relative:
        raise ValueError('Managed file path must be normalized')
    return normalized


def ensure_protected_directory(root: Path, relative: str | Path, *, create: bool = True) -> Path:
    """Walk every path component beneath root without following symlinks and verify owner/mode."""
    current = root
    rel_path = Path(relative)
    if rel_path.is_absolute():
        raise ValueError('Managed installation directory must be relative to root')
    for component in rel_path.parts:
        if component in {'', '.', '..'}:
            raise ValueError('Managed installation directory contains unsafe component')
        current = current / component
        if current.is_symlink():
            raise ValueError('Managed installation directories cannot be symbolic links')
        if create:
            current.mkdir(exist_ok=True, mode=0o755)
        if not current.exists():
            return current
        info = current.lstat()
        if not current.is_dir() or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise ValueError('Managed installation directories require protected ownership')
    return current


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
        validate_managed_relative_path(relative)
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


def build_deployment_manifest(installation_id: str, hostname: str, commit: str, release: Path, runtime: Path,
                              managed_digests: dict[str, str], *, services_activated: bool = False,
                              runtime_qualified: bool = False) -> dict:
    """Single deployment.json builder shared by install.py and rollback.py."""
    tools = {name: file_digest(runtime / name) for name in expected_runtime_binaries(release)}
    return {
        'version': 1,
        'installationId': installation_id,
        'hostname': validate_hostname(hostname),
        'applicationCommit': commit,
        'lockfileSha256': file_digest(release / 'package-lock.json'),
        'release': f'/opt/crew/releases/{commit}',
        'runtime': f'/opt/crew/runtime/{commit}/bin',
        'tools': tools,
        'managedFiles': dict(managed_digests),
        'servicesActivated': services_activated,
        'runtimeQualified': runtime_qualified,
    }


def write_runtime_marker(runtime: Path, release: Path, commit: str) -> dict:
    """Record SHA-256 digests of every expected runtime binary in `.runtime.json`."""
    binaries = {name: file_digest(runtime / name) for name in expected_runtime_binaries(release)}
    marker = {'version': 1, 'commit': commit, 'binaries': binaries}
    write_atomic(runtime / '.runtime.json', (json.dumps(marker, sort_keys=True, indent=2) + '\n').encode())
    sync_dir(runtime)
    return marker


def validate_deployment_manifest(data: object) -> dict:
    """Validate deployment.json structure, managed-file path containment, tool/lockfile digests, and commit/release/runtime agreement."""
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
    validate_hostname(data.get('hostname'))
    lockfile_sha = data.get('lockfileSha256')
    if not isinstance(lockfile_sha, str) or not re.fullmatch(r'[a-f0-9]{64}', lockfile_sha):
        raise ValueError('Invalid lockfileSha256 in deployment manifest')
    tools = data.get('tools')
    if not isinstance(tools, dict) or not tools:
        raise ValueError('Deployment manifest is missing tools')
    for tool_name, tool_digest in tools.items():
        if not isinstance(tool_name, str) or not tool_name or '/' in tool_name or not isinstance(tool_digest, str) or not re.fullmatch(r'[a-f0-9]{64}', tool_digest):
            raise ValueError('Deployment manifest contains invalid tools entry')
    expected_release = f'/opt/crew/releases/{commit}'
    expected_runtime = f'/opt/crew/runtime/{commit}/bin'
    if data.get('release') != expected_release or data.get('runtime') != expected_runtime:
        raise ValueError('Deployment release/runtime paths do not match applicationCommit')
    managed = data.get('managedFiles')
    if not isinstance(managed, dict) or not managed:
        raise ValueError('Deployment manifest is missing managedFiles')
    for rel, digest_hex in managed.items():
        validate_managed_relative_path(rel)
        if not isinstance(digest_hex, str) or not re.fullmatch(r'[a-f0-9]{64}', digest_hex):
            raise ValueError('Deployment manifest contains invalid managedFiles digest')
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
    elif len(sys.argv) == 3 and sys.argv[1] == '--runtime-binaries':
        print(json.dumps(expected_runtime_binaries(Path(sys.argv[2]))))
    elif len(sys.argv) == 4 and sys.argv[1] == '--write-release-marker':
        release_dir = Path(sys.argv[2])
        commit = sys.argv[3]
        marker = {'version': 1, 'commit': commit, 'tree': release_records(release_dir)}
        write_atomic(release_dir / '.release.json', (json.dumps(marker, sort_keys=True, indent=2) + '\n').encode())
    elif len(sys.argv) == 5 and sys.argv[1] == '--write-runtime-marker':
        write_runtime_marker(Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4])
    else:
        raise SystemExit('Usage: release_layout.py {--print-paths DEPLOYMENT_JSON|--runtime-binaries RELEASE|--write-release-marker RELEASE COMMIT|--write-runtime-marker RUNTIME RELEASE COMMIT}')
