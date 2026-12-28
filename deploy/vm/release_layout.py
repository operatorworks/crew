#!/usr/bin/env python3
"""Shared immutable release tree, host-mutation primitives, managed-file rendering, and deployment manifest validation."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import sys
import tempfile
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from service_inventory import expected_owner_uid, rendered_inventory, service_roles, stopped_units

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
DELEGATED_CONTROLLERS = ('cpu', 'cpuset', 'io', 'memory', 'pids')
ROLLBACK_INHIBIT_REL = 'var/lib/crew/rollback/inhibit'
ROLLBACK_ACTIVE_REL = 'var/lib/crew/rollback/active'
ROLLBACK_INHIBIT_DROPIN = f'[Unit]\nConditionPathExists=!/{ROLLBACK_INHIBIT_REL}\n'.encode()
CADDY_SERVICE_UNIT = 'crew-caddy.service'
CADDY_HTTPS_PORT = 443
GATEWAY_SERVICE_UNIT = 'crew-gateway.service'
GATEWAY_PORT = 8080


def release_paths(commit: str) -> tuple[Path, Path]:
    """Canonical immutable release and runtime paths for a 40-hex commit SHA."""
    if not isinstance(commit, str) or not re.fullmatch(r'[a-f0-9]{40}', commit):
        raise ValueError('Commit must be a 40-hex SHA')
    return Path('/opt/crew/releases') / commit, Path('/opt/crew/runtime') / commit / 'bin'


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


def copy_file_atomic(source: Path, destination: Path, mode: int = 0o555) -> None:
    """Stream-copy a regular file to a sibling temp file, fsync, chmod, and replace atomically."""
    if destination.is_symlink():
        raise ValueError('Managed installation file cannot be a symbolic link')
    with source.open('rb') as src, tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            while chunk := src.read(1024 * 1024):
                output.write(chunk)
            output.flush()
            os.fsync(output.fileno())
            temporary.chmod(mode)
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
    sync_dir(destination.parent)


def sync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def expected_runtime_binaries(release: Path) -> list[str]:
    """Exact full set of pinned tool and native helper binaries expected in /opt/crew/runtime/<commit>/bin.

    Verifies that every architecture declared for a tool in pins.json exposes
    the same command set so per-arch command drift cannot pass silently.
    """
    pins = json.loads((release / 'deploy/vm/pins.json').read_text())
    names: set[str] = set(NATIVE_HELPER_BINARIES)
    for tool_name, tool in pins.get('tools', {}).items():
        archives = tool.get('archives', {})
        if not archives:
            continue
        arch_sets = [
            {cmd for cmd in arch_spec.get('commands', {}) if cmd != 'npm'}
            for arch_spec in archives.values()
        ]
        first = arch_sets[0]
        if any(other != first for other in arch_sets[1:]):
            raise ValueError(f'Tool {tool_name} in pins.json has mismatched commands across architectures')
        names.update(first)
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


def ensure_protected_directory(root: Path, relative: str | Path, *, create: bool = True, owner_uid: int | None = None) -> Path:
    """Walk every path component beneath root without following symlinks and verify owner/mode."""
    expected_uid = os.geteuid() if owner_uid is None else owner_uid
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
        if not current.is_dir() or info.st_uid != expected_uid or info.st_mode & 0o022:
            raise ValueError('Managed installation directories require protected ownership')
    return current


def validate_managed_destination(root: Path, relative: str, content: bytes, mode: int = 0o644, *, create_parents: bool = False) -> tuple[Path, bool]:
    """Validate parent directories, non-symlink destination, and identical-content permission invariant.

    Returns (destination_path, needs_write).
    """
    rel = validate_managed_relative_path(relative)
    destination = root / rel
    parent = Path(rel).parent
    if parent != Path('.'):
        ensure_protected_directory(root, parent, create=create_parents)
    if destination.is_symlink():
        raise ValueError('A managed installation file cannot be a symbolic link')
    if not destination.exists():
        return destination, True
    if not destination.is_file():
        raise ValueError('A managed installation file is not a regular file')
    if destination.read_bytes() != content:
        return destination, True
    info = destination.stat()
    if (info.st_mode & 0o7777) != mode or info.st_uid != os.geteuid():
        raise ValueError('A managed installation file has unexpected permissions or ownership')
    return destination, False


def write_managed_file(root: Path, relative: str, content: bytes, mode: int = 0o644) -> Path:
    """Shared managed-file write policy for install.py and rollback.py."""
    destination, needs_write = validate_managed_destination(root, relative, content, mode, create_parents=True)
    if needs_write:
        write_atomic(destination, content, mode)
    return destination.parent


def assert_gh_owned(root: Path, allowed_digests: set[str | None]) -> None:
    """Ensure /usr/bin/gh under root is either absent or an owner-owned regular file matching this installation."""
    ensure_protected_directory(root, 'usr/bin', create=False)
    github = root / 'usr/bin/gh'
    if github.is_symlink():
        raise ValueError('The GitHub executable path is not owned by this installation')
    if github.exists():
        info = github.stat()
        if not github.is_file() or info.st_uid != os.geteuid() or file_digest(github) not in allowed_digests:
            raise ValueError('The GitHub executable path is not owned by this installation')


def _assert_protected_entry(path: Path, expected_uid: int, label: str, *, expect_dir: bool = False) -> None:
    if path.is_symlink():
        raise ValueError(f'{label} cannot be a symbolic link')
    if expect_dir:
        if not path.is_dir():
            raise ValueError(f'{label} must be a directory')
    elif not path.is_file():
        raise ValueError(f'{label} must be a regular file')
    info = path.lstat()
    if info.st_uid != expected_uid or (info.st_mode & 0o022):
        raise ValueError(f'{label} has unprotected ownership or permissions')


def assert_runtime_binary(path: Path, owner_uid: int, label: str) -> str:
    """Verify a runtime executable is a non-symlink regular file owned by owner_uid with exact mode 0o555, returning its SHA-256."""
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'{label} is missing or invalid')
    info = path.stat()
    if (info.st_mode & 0o7777) != 0o555 or info.st_uid != owner_uid:
        raise ValueError(f'{label} has invalid permissions or ownership')
    return file_digest(path)


def verify_release_tree(release: Path, commit: str, *, owner_uid: int | None = None) -> dict:
    """Single `.release.json` integrity and ownership verifier shared by install.py, rollback.py, and check_host.py."""
    expected_uid = os.geteuid() if owner_uid is None else owner_uid
    _assert_protected_entry(release.parent, expected_uid, 'Immutable releases parent directory', expect_dir=True)
    _assert_protected_entry(release, expected_uid, 'Target immutable release directory', expect_dir=True)
    marker_path = release / '.release.json'
    _assert_protected_entry(marker_path, expected_uid, 'Target release integrity marker', expect_dir=False)
    marker = json.loads(marker_path.read_text())
    if marker.get('version') != 1 or marker.get('commit') != commit:
        raise ValueError('Target release marker does not match requested commit')
    if marker.get('tree') != release_records(release, require_owner_uid=expected_uid):
        raise ValueError('Target immutable release failed integrity verification')
    return marker


def verify_runtime_binaries(release: Path, runtime: Path, commit: str, expected_tools: dict[str, str] | None = None, *, owner_uid: int | None = None) -> None:
    """Single runtime binary verifier shared by rollback.py and check_host.py."""
    expected_uid = os.geteuid() if owner_uid is None else owner_uid
    _assert_protected_entry(runtime.parent, expected_uid, 'Target runtime parent directory', expect_dir=True)
    _assert_protected_entry(runtime, expected_uid, 'Target immutable runtime directory', expect_dir=True)
    expected_bins = expected_runtime_binaries(release)
    runtime_marker_path = runtime / '.runtime.json'
    if runtime_marker_path.is_symlink() or not runtime_marker_path.is_file():
        raise ValueError('Target runtime integrity marker (.runtime.json) is missing; run rollback.sh attest-runtime to verify and attest the legacy runtime')
    _assert_protected_entry(runtime_marker_path, expected_uid, 'Target runtime integrity marker', expect_dir=False)
    runtime_marker = json.loads(runtime_marker_path.read_text())
    recorded_bins = runtime_marker.get('binaries')
    if (runtime_marker.get('version') != 1
            or runtime_marker.get('commit') != commit
            or not isinstance(recorded_bins, dict)
            or sorted(recorded_bins.keys()) != expected_bins):
        raise ValueError('Target runtime integrity marker does not match expected runtime inventory')
    if expected_tools is not None and sorted(expected_tools.keys()) != expected_bins:
        raise ValueError('Deployment manifest tools inventory does not match target runtime')
    for required_bin in expected_bins:
        actual_sha = assert_runtime_binary(runtime / required_bin, expected_uid, f'Target runtime binary {required_bin}')
        if actual_sha != recorded_bins[required_bin]:
            raise ValueError(f'Target runtime binary {required_bin} failed integrity verification')
        if expected_tools is not None and actual_sha != expected_tools[required_bin]:
            raise ValueError(f'Target runtime binary {required_bin} differs from published deployment manifest')
        if required_bin in NATIVE_HELPER_BINARIES:
            release_helper = release / '.proof/bin' / required_bin
            if release_helper.is_symlink() or not release_helper.is_file() or file_digest(release_helper) != actual_sha:
                raise ValueError(f'Target native helper {required_bin} is missing or differs from immutable release tree')


def host_arch() -> str:
    """Map supported Linux host architectures to pins.json archive keys."""
    machine = {'x86_64': 'amd64', 'aarch64': 'arm64'}.get(platform.machine())
    if platform.system() != 'Linux' or machine is None:
        raise ValueError('The VM tool bundle supports Linux x64 and ARM64')
    return machine


def pinned_tool_dir(prefix: Path, tool_name: str, tool: dict, machine: str) -> Path:
    """Canonical versioned directory for an extracted pinned tool archive."""
    return prefix / f'{tool_name}-{tool["version"]}-{machine}'


def write_pin_marker(directory: Path, archive_sha256: str) -> dict:
    """Write `.pin.json` for a newly extracted tool tree."""
    marker = {'archiveSha256': archive_sha256, 'tree': release_records(directory, exclude=('.pin.json',))}
    write_atomic(directory / '.pin.json', (json.dumps(marker, sort_keys=True) + '\n').encode(), 0o644)
    return marker


def verify_pin_marker(tool_dir: Path, artifact: dict, *, require_owner_uid: int | None = None, label: str = 'Pinned tool') -> dict:
    """Verify a cached versioned tool directory, its `.pin.json` marker, ownership, permissions, and full file tree."""
    owner_uid = os.geteuid() if require_owner_uid is None else require_owner_uid
    _assert_protected_entry(tool_dir, owner_uid, f'{label} directory', expect_dir=True)
    pin_marker_path = tool_dir / '.pin.json'
    _assert_protected_entry(pin_marker_path, owner_uid, f'{label} marker', expect_dir=False)
    pin_marker = json.loads(pin_marker_path.read_text())
    if (pin_marker.get('archiveSha256') != artifact['sha256']
            or pin_marker.get('tree') != release_records(tool_dir, exclude=('.pin.json',), require_owner_uid=owner_uid)):
        raise ValueError(f'{label} directory failed integrity verification')
    return pin_marker


def assert_no_active_rollback(root: Path, message: str = 'Installation is held by an active rollback; finish or abort the rollback first') -> None:
    """Refuse release installation or offline staging while rollback ownership or inhibit markers exist."""
    for guard_rel in (ROLLBACK_ACTIVE_REL, ROLLBACK_INHIBIT_REL):
        guard = root / guard_rel
        if guard.exists() or guard.is_symlink():
            raise ValueError(message)


def attest_legacy_runtime(release: Path, runtime: Path, commit: str, tools_prefix: Path) -> dict:
    """Verify a markerless pre-branch runtime against the verified release helpers and `.pin.json`-verified tools, then write `.runtime.json`."""
    expected_uid = os.geteuid()
    verify_release_tree(release, commit)
    _assert_protected_entry(runtime.parent, expected_uid, 'Target runtime parent directory', expect_dir=True)
    _assert_protected_entry(runtime, expected_uid, 'Target immutable runtime directory', expect_dir=True)
    marker_path = runtime / '.runtime.json'
    if marker_path.is_symlink():
        raise ValueError('Target runtime integrity marker cannot be a symbolic link')
    if marker_path.exists():
        verify_runtime_binaries(release, runtime, commit)
        return json.loads(marker_path.read_text())
    machine = host_arch()
    pins = json.loads((release / 'deploy/vm/pins.json').read_text())
    sources: dict[str, Path] = {}
    for helper in NATIVE_HELPER_BINARIES:
        sources[helper] = release / '.proof/bin' / helper
    for tool_name, tool in pins.get('tools', {}).items():
        artifact = tool['archives'][machine]
        tool_dir = pinned_tool_dir(tools_prefix, tool_name, tool, machine)
        verify_pin_marker(tool_dir, artifact, require_owner_uid=expected_uid, label=f'Pinned tool {tool_name}')
        for cmd, rel in artifact.get('commands', {}).items():
            if cmd != 'npm':
                sources[cmd] = tool_dir / rel
    expected_bins = expected_runtime_binaries(release)
    if sorted(sources.keys()) != expected_bins:
        raise ValueError('Attestation source binary set does not match release pins')
    for name in expected_bins:
        src = sources[name]
        if src.is_symlink() or not src.is_file():
            raise ValueError(f'Runtime binary {name} verified source is missing')
        actual_sha = assert_runtime_binary(runtime / name, expected_uid, f'Runtime binary {name}')
        if actual_sha != file_digest(src):
            raise ValueError(f'Runtime binary {name} does not match pinned/release source')
    return write_runtime_marker(runtime, release, commit)


def release_records(directory: Path, exclude: tuple[str, ...] = ('.release.json',), *, require_owner_uid: int | None = None) -> dict:
    """Canonical tree inventory shared by install.py, install-tools.py, rollback.py, and check_host.py."""
    excluded = set(exclude)
    result = {}
    for path in sorted(directory.rglob('*')):
        name = path.relative_to(directory).as_posix()
        if name in excluded:
            continue
        if path.is_symlink():
            result[name] = {'link': os.readlink(path)}
        elif path.is_file():
            info = path.lstat()
            if require_owner_uid is not None and (info.st_uid != require_owner_uid or (info.st_mode & 0o022)):
                raise ValueError(f'Unprotected release file ownership or permissions: {name}')
            result[name] = {'sha256': file_digest(path), 'mode': info.st_mode & 0o777}
        elif path.is_dir():
            info = path.lstat()
            if require_owner_uid is not None and (info.st_uid != require_owner_uid or (info.st_mode & 0o022)):
                raise ValueError(f'Unprotected release directory ownership or permissions: {name}')
            result[name] = {'directoryMode': info.st_mode & 0o777}
        else:
            raise ValueError('Unexpected release entry')
    return result


def write_release_marker(release_dir: Path, commit: str) -> dict:
    """Single `.release.json` writer shared by install.py and fixtures."""
    marker = {'version': 1, 'commit': commit, 'tree': release_records(release_dir)}
    write_atomic(release_dir / '.release.json', (json.dumps(marker, sort_keys=True, indent=2) + '\n').encode())
    sync_dir(release_dir)
    return marker


def write_runtime_marker(runtime: Path, release: Path, commit: str) -> dict:
    """Record SHA-256 digests of every expected runtime binary in `.runtime.json`."""
    binaries = {name: file_digest(runtime / name) for name in expected_runtime_binaries(release)}
    marker = {'version': 1, 'commit': commit, 'binaries': binaries}
    write_atomic(runtime / '.runtime.json', (json.dumps(marker, sort_keys=True, indent=2) + '\n').encode())
    sync_dir(runtime)
    return marker


def render_caddyfile(hostname: str) -> bytes:
    """Public, non-secret Caddy configuration: /v1/* allowlist + immediate SSE flushing."""
    return f'''{{
    admin off
}}
{hostname} {{
    @providerSettings path /v1/provider-settings /v1/provider-settings/*
    request_body @providerSettings {{
        max_size 98304
    }}
    handle /v1/* {{
        reverse_proxy 127.0.0.1:{GATEWAY_PORT} {{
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
    exec_uid = inventory['execution']['uid']
    exec_unit = inventory['execution']['systemUnit']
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
        if role['role'] != 'storage':
            put('etc/systemd/system/' + name + '.d/rollback-inhibit.conf', ROLLBACK_INHIBIT_DROPIN)
        if role['role'] == 'storage':
            put('etc/systemd/system/' + name + '.d/consumer-order.conf',
                ('[Unit]\nBefore=' + ' '.join(stopped_units(inventory)) + '\n').encode())

    put('usr/lib/sysusers.d/crew.conf', (templates / 'crew-accounts.conf').read_bytes())
    put('usr/lib/tmpfiles.d/crew.conf', (templates / 'crew-directories.conf').read_bytes())
    put('usr/lib/tmpfiles.d/crew-broker-scopes.conf', (templates / 'crew-broker-scopes.conf').read_bytes())
    put('etc/systemd/user/crew-docker.service',
        (templates / 'crew-docker.user-unit').read_text().replace('/opt/crew/runtime/bin', str(runtime_path)).encode())
    put(f'etc/systemd/system/{exec_unit}.d/crew-delegate.conf',
        capture_backend_conditions + f'[Service]\nDelegate={" ".join(DELEGATED_CONTROLLERS)}\n'.encode())
    put(f'etc/systemd/system/{exec_unit}.d/rollback-inhibit.conf', ROLLBACK_INHIBIT_DROPIN)
    put('etc/crew/public/service-inventory.json', (json.dumps(inventory, sort_keys=True, indent=2) + '\n').encode())
    put('etc/apparmor.d/crew-rootlesskit', f'''abi <abi/4.0>,
include <tunables/global>
"{runtime_path}/rootlesskit" flags=(unconfined) {{
  userns,
}}
'''.encode())
    put('etc/crew/public/docker.json', (json.dumps({
        'hosts': [f'unix:///run/user/{exec_uid}/docker.sock'],
        'data-root': '/var/lib/crew/execution/docker',
        'exec-root': f'/run/user/{exec_uid}/docker-exec',
        'exec-opts': ['native.cgroupdriver=systemd'],
        'features': {'containerd-snapshotter': False},
        'log-driver': 'local', 'log-opts': {'max-size': '10m', 'max-file': '3'},
        'live-restore': False}, sort_keys=True) + '\n').encode())
    put('etc/crew/public/Caddyfile', render_caddyfile(hostname))
    return planned, managed, inventory


def build_deployment_manifest(installation_id: str, hostname: str, commit: str, release: Path, runtime: Path,
                              managed_digests: dict[str, str]) -> dict:
    """Single deployment.json builder shared by install.py and rollback.py."""
    release_path, runtime_path = release_paths(commit)
    tools = {name: file_digest(runtime / name) for name in expected_runtime_binaries(release)}
    return {
        'version': 1,
        'installationId': installation_id,
        'hostname': validate_hostname(hostname),
        'applicationCommit': commit,
        'lockfileSha256': file_digest(release / 'package-lock.json'),
        'release': str(release_path),
        'runtime': str(runtime_path),
        'tools': tools,
        'managedFiles': dict(managed_digests),
        'servicesActivated': False,
        'runtimeQualified': False,
    }


def write_deployment_manifest(root: Path, manifest: dict) -> None:
    """Validate and atomically persist var/lib/crew/deployment.json with parent directory fsync."""
    validated = validate_deployment_manifest(manifest)
    ensure_protected_directory(root, 'var/lib/crew', create=True)
    write_atomic(root / 'var/lib/crew/deployment.json', (json.dumps(validated, sort_keys=True, indent=2) + '\n').encode())
    sync_dir(root / 'var/lib/crew')


def validate_deployment_manifest(data: object) -> dict:
    """Validate deployment.json structure, managed-file path containment, tool/lockfile digests, and commit/release/runtime agreement."""
    if not isinstance(data, dict) or data.get('version') != 1:
        raise ValueError('Invalid deployment manifest version')
    commit = data.get('applicationCommit')
    expected_release, expected_runtime = release_paths(commit)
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
    if data.get('release') != str(expected_release) or data.get('runtime') != str(expected_runtime):
        raise ValueError('Deployment release/runtime paths do not match applicationCommit')
    managed = data.get('managedFiles')
    if not isinstance(managed, dict) or not managed:
        raise ValueError('Deployment manifest is missing managedFiles')
    for rel, digest_hex in managed.items():
        validate_managed_relative_path(rel)
        if not isinstance(digest_hex, str) or not re.fullmatch(r'[a-f0-9]{64}', digest_hex):
            raise ValueError('Deployment manifest contains invalid managedFiles digest')
    return data


def verify_release_node(root: Path, commit: str, expected_node_sha: str | None) -> Path:
    """Verify the pinned Node runtime binary for a commit matches expected ownership, mode 0555, and SHA-256."""
    _, runtime_abs = release_paths(commit)
    node_bin = root / runtime_abs.relative_to('/') / 'node'
    actual_sha = assert_runtime_binary(node_bin, expected_owner_uid(root), 'Runtime node binary')
    if not isinstance(expected_node_sha, str) or not re.fullmatch(r'[a-f0-9]{64}', expected_node_sha):
        raise ValueError('Expected runtime node digest is missing or invalid')
    if actual_sha != expected_node_sha:
        raise ValueError('Runtime node binary failed integrity verification')
    return node_bin


def read_deployment_manifest(root: Path, deployment_path: Path | None = None) -> dict:
    """Verify protected parent directories, ownership, non-writable permissions, and schema of deployment.json."""
    resolved_root = Path(root).resolve()
    owner_uid = expected_owner_uid(resolved_root)
    if deployment_path is None:
        ensure_protected_directory(resolved_root, 'var/lib/crew', create=False, owner_uid=owner_uid)
        path = resolved_root / 'var/lib/crew/deployment.json'
    else:
        path = Path(deployment_path)
        if path.is_symlink():
            raise ValueError('Crew deployment manifest cannot be a symbolic link')
        if path.is_absolute():
            parent_rel = path.parent.relative_to('/')
            if parent_rel != Path('.'):
                ensure_protected_directory(Path('/'), parent_rel, create=False, owner_uid=expected_owner_uid(Path('/')))
        else:
            ensure_protected_directory(resolved_root, path.parent, create=False, owner_uid=owner_uid)
            path = resolved_root / path
    _assert_protected_entry(path, owner_uid, 'Crew deployment manifest', expect_dir=False)
    return validate_deployment_manifest(json.loads(path.read_text()))


def load_deployment_paths(deployment_path: Path, root: Path = Path('/')) -> tuple[str, str]:
    manifest = read_deployment_manifest(root, deployment_path)
    owner_uid = expected_owner_uid(root)
    rel_dir = root / manifest['release'].lstrip('/')
    rt_dir = root / manifest['runtime'].lstrip('/')
    if rel_dir.is_symlink() or not rel_dir.is_dir() or rt_dir.is_symlink() or not rt_dir.is_dir():
        raise ValueError('Crew release or runtime directory is missing')
    verify_release_tree(rel_dir, manifest['applicationCommit'], owner_uid=owner_uid)
    verify_release_node(root, manifest['applicationCommit'], manifest['tools'].get('node'))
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
    elif len(sys.argv) == 2 and sys.argv[1] == '--native-helpers':
        print(json.dumps(list(NATIVE_HELPER_BINARIES)))
    elif len(sys.argv) == 4 and sys.argv[1] == '--write-release-marker':
        write_release_marker(Path(sys.argv[2]), sys.argv[3])
    elif len(sys.argv) == 5 and sys.argv[1] == '--write-runtime-marker':
        write_runtime_marker(Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4])
    else:
        raise SystemExit('Usage: release_layout.py {--print-paths DEPLOYMENT_JSON|--runtime-binaries RELEASE|--native-helpers|--write-release-marker RELEASE COMMIT|--write-runtime-marker RUNTIME RELEASE COMMIT}')
