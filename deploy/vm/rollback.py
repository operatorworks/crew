#!/usr/bin/env python3
"""Safely roll back an installed Crew release when schema and runtime versions are compatible.

A previous binary that cannot understand applied database schema versions is NOT a
safe rollback: this coordinator refuses cutover and directs the operator to restore
a matched backup into an isolated instance instead.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qs, unquote, urlparse
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from service_inventory import service_roles, rendered_inventory, stopped_units

REQUIRED_RUNTIME_BINARIES = ('node', 'gh', 'caddy', 'age', 'rootlesskit', 'docker')


def digest(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def release_schemas(release: Path) -> list[int]:
    sql_dir = release / 'src/service/sql'
    if not sql_dir.is_dir() or sql_dir.is_symlink():
        raise ValueError('Target release SQL directory is missing')
    versions = []
    for path in sorted(sql_dir.iterdir()):
        match = re.fullmatch(r'([0-9]{3})-[a-z0-9-]+\.sql', path.name)
        if match and path.is_file() and not path.is_symlink():
            versions.append(int(match.group(1)))
    if not versions:
        raise ValueError('Target release declares no SQL migrations')
    return sorted(set(versions))


def release_temporal_version(release: Path) -> str:
    pins = json.loads((release / 'deploy/vm/pins.json').read_text())
    return str(pins['tools']['temporal']['version'])


def verify_immutable_release(release: Path, runtime: Path, commit: str) -> dict:
    if release.is_symlink() or not release.is_dir():
        raise ValueError('Target immutable release directory does not exist')
    if runtime.is_symlink() or not runtime.is_dir():
        raise ValueError('Target immutable runtime directory does not exist')
    marker_path = release / '.release.json'
    if marker_path.is_symlink() or not marker_path.is_file():
        raise ValueError('Target release integrity marker is missing')
    marker = json.loads(marker_path.read_text())
    if marker.get('version') != 1 or marker.get('commit') != commit:
        raise ValueError('Target release marker does not match requested commit')
    actual = {}
    for path in sorted(release.rglob('*')):
        name = path.relative_to(release).as_posix()
        if name == '.release.json':
            continue
        if path.is_symlink():
            actual[name] = {'link': os.readlink(path)}
        elif path.is_file():
            actual[name] = {'sha256': digest(path), 'mode': path.stat().st_mode & 0o777}
        elif path.is_dir():
            actual[name] = {'directoryMode': path.stat().st_mode & 0o777}
        else:
            raise ValueError('Unexpected entry inside immutable release')
    if marker.get('tree') != actual:
        raise ValueError('Target immutable release failed integrity verification')
    for required_bin in REQUIRED_RUNTIME_BINARIES:
        candidate = runtime / required_bin
        if candidate.is_symlink() or not candidate.is_file() or (candidate.stat().st_mode & 0o777) != 0o555:
            raise ValueError(f'Target runtime binary {required_bin} is missing or has invalid permissions')
    return marker


def query_applied_schemas(psql: Path, database_url: str) -> list[int]:
    parsed = urlparse(database_url)
    if parsed.scheme not in {'postgres', 'postgresql'}:
        raise ValueError('Database URL must use postgres:// or postgresql://')
    env = {k: v for k, v in os.environ.items() if not k.startswith('PG')}
    if parsed.hostname:
        env['PGHOST'] = parsed.hostname
    if parsed.port:
        env['PGPORT'] = str(parsed.port)
    if parsed.username:
        env['PGUSER'] = unquote(parsed.username)
    if parsed.password is not None:
        env['PGPASSWORD'] = unquote(parsed.password)
    if parsed.path and parsed.path != '/':
        env['PGDATABASE'] = unquote(parsed.path.lstrip('/'))
    sslmode = parse_qs(parsed.query).get('sslmode')
    if sslmode:
        env['PGSSLMODE'] = sslmode[0]
    result = subprocess.run(
        [str(psql), '-X', '-At', '-c', 'SELECT version FROM birbcrew_ts.schema_versions ORDER BY version'],
        env=env, check=True, capture_output=True, text=True, timeout=30,
    )
    return [int(line.strip()) for line in result.stdout.splitlines() if line.strip()]


def read_private_database_url(path: Path) -> str:
    if path.is_symlink():
        raise ValueError('Database URL file cannot be a symbolic link')
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid()) or (info.st_mode & 0o077):
        raise ValueError('Database URL file must be an owner-only regular file')
    url = path.read_text().strip()
    if not url:
        raise ValueError('Database URL file is empty')
    return url


def check_compatibility(current_release: Path, target_release: Path, applied_schemas: list[int]) -> dict:
    target_schemas = release_schemas(target_release)
    target_set = set(target_schemas)
    unknown = sorted(version for version in applied_schemas if version not in target_set)
    current_temporal = release_temporal_version(current_release)
    target_temporal = release_temporal_version(target_release)
    temporal_match = current_temporal == target_temporal
    compatible = (len(unknown) == 0) and temporal_match
    result = {
        'compatible': compatible,
        'appliedSchemas': sorted(applied_schemas),
        'targetSchemas': target_schemas,
        'unknownSchemas': unknown,
        'currentTemporalVersion': current_temporal,
        'targetTemporalVersion': target_temporal,
    }
    if not compatible:
        result['reason'] = 'incompatible_schema_versions' if unknown else 'incompatible_temporal_version'
        result['action'] = 'restore_matched_backup_isolated'
    return result


def write_atomic(destination: Path, content: bytes, mode: int = 0o644) -> str:
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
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


def authoritative_stop_units(root: Path, current_release: Path, deployment: dict) -> tuple[list[str], list[str]]:
    """Derive the authoritative writer/ingress stop set and timers from installed inventory."""
    inv_path = root / 'etc/crew/public/service-inventory.json'
    if inv_path.is_file() and not inv_path.is_symlink():
        inventory = json.loads(inv_path.read_text())
    else:
        templates = current_release / 'deploy/vm'
        managed_stub = {}
        for template in sorted([*templates.glob('*.service'), *templates.glob('*.timer')]):
            managed_stub['etc/systemd/system/' + template.name] = hashlib.sha256(template.read_bytes()).hexdigest()
        inventory = rendered_inventory(templates, deployment['installationId'], managed_stub)
    stop_services: list[str] = []
    for unit in ['crew-caddy.service', *stopped_units(inventory)]:
        if unit not in stop_services:
            stop_services.append(unit)
    timers = sorted(
        Path(rel).name for rel in deployment.get('managedFiles', {})
        if rel.startswith('etc/systemd/system/') and rel.endswith('.timer')
    )
    for timer in sorted(p.name for p in (current_release / 'deploy/vm').glob('*.timer')):
        if timer not in timers:
            timers.append(timer)
    return stop_services, timers


def render_target_plan(root: Path, deployment: dict, target_commit: str) -> tuple[dict[str, tuple[bytes, int]], dict]:
    """Render every managed file in memory before mutating disk so partial failures never wedge the host."""
    release_path = Path('/opt/crew/releases') / target_commit
    runtime_path = Path('/opt/crew/runtime') / target_commit / 'bin'
    release = root / release_path.relative_to('/')
    runtime = root / runtime_path.relative_to('/')
    verify_immutable_release(release, runtime, target_commit)
    templates = release / 'deploy/vm'
    planned: dict[str, tuple[bytes, int]] = {}
    managed_digests: dict[str, str] = {}

    def stage_file(relative: str, content: bytes, mode: int = 0o644) -> None:
        planned[relative] = (content, mode)
        managed_digests[relative] = hashlib.sha256(content).hexdigest()

    gh_bytes = (runtime / 'gh').read_bytes()
    gh_target_digest = hashlib.sha256(gh_bytes).hexdigest()
    gh_dst = root / 'usr/bin/gh'
    if gh_dst.exists():
        if gh_dst.is_symlink() or not gh_dst.is_file():
            raise ValueError('Existing /usr/bin/gh is not an owned regular file')
        existing_gh = digest(gh_dst)
        allowed_gh = {deployment.get('managedFiles', {}).get('usr/bin/gh'), gh_target_digest}
        if existing_gh not in allowed_gh:
            raise ValueError('Existing /usr/bin/gh is not owned by this installation')
    stage_file('usr/bin/gh', gh_bytes, 0o555)

    broker_pins = json.loads((templates / 'pins.json').read_text())
    stage_file('etc/crew/public/broker-tools.json', (json.dumps({
        'systemPackages': broker_pins['systemPackages'],
        'githubCliVersion': broker_pins['tools']['github']['version']}, sort_keys=True) + '\n').encode())

    roles, _ = service_roles(templates)
    for template in sorted([*templates.glob('*.service'), *templates.glob('*.timer')]):
        content = template.read_text().replace('/opt/crew/current', str(release_path)).replace('/opt/crew/runtime/bin', str(runtime_path))
        stage_file('etc/systemd/system/' + template.name, content.encode())
    inventory = rendered_inventory(templates, deployment['installationId'], managed_digests)
    capture_backend_conditions = (b'[Unit]\nConditionPathExists=|!/var/lib/crew/backup-capture/inhibit\n'
                                  b'ConditionPathExists=|/run/crew-backup-capture/hold.env\n')
    for name, role in roles['services'].items():
        if role['workspace']:
            stage_file('etc/systemd/system/' + name + '.d/workspace-filesystem.conf',
                b'[Unit]\nRequires=crew-workspace-filesystem.service\nAfter=crew-workspace-filesystem.service\n')
        if role['role'] not in {'auxiliary', 'operator', 'maintenance'}:
            stage_file('etc/systemd/system/' + name + '.d/capture-inhibit.conf',
                capture_backend_conditions if role['role'] in {'backend', 'temporal', 'execution', 'storage'}
                else b'[Unit]\nConditionPathExists=!/var/lib/crew/backup-capture/inhibit\n')
        if role['role'] == 'storage':
            stage_file('etc/systemd/system/' + name + '.d/consumer-order.conf',
                ('[Unit]\nBefore=' + ' '.join(stopped_units(inventory)) + '\n').encode())
    stage_file('usr/lib/sysusers.d/crew.conf', (templates / 'crew-accounts.conf').read_bytes())
    stage_file('usr/lib/tmpfiles.d/crew.conf', (templates / 'crew-directories.conf').read_bytes())
    stage_file('usr/lib/tmpfiles.d/crew-broker-scopes.conf', (templates / 'crew-broker-scopes.conf').read_bytes())
    stage_file('etc/systemd/user/crew-docker.service',
        (templates / 'crew-docker.user-unit').read_text().replace('/opt/crew/runtime/bin', str(runtime_path)).encode())
    stage_file('etc/systemd/system/user@2001.service.d/crew-delegate.conf',
        capture_backend_conditions + b'[Service]\nDelegate=cpu cpuset io memory pids\n')
    stage_file('etc/crew/public/service-inventory.json', (json.dumps(inventory, sort_keys=True, indent=2) + '\n').encode())
    stage_file('etc/apparmor.d/crew-rootlesskit', f'''abi <abi/4.0>,
include <tunables/global>
"{runtime_path}/rootlesskit" flags=(unconfined) {{
  userns,
}}
'''.encode())
    stage_file('etc/crew/public/docker.json', (json.dumps({
        'hosts': ['unix:///run/user/2001/docker.sock'],
        'data-root': '/var/lib/crew/execution/docker',
        'exec-root': '/run/user/2001/docker-exec',
        'exec-opts': ['native.cgroupdriver=systemd'],
        'features': {'containerd-snapshotter': False},
        'log-driver': 'local', 'log-opts': {'max-size': '10m', 'max-file': '3'},
        'live-restore': False}, sort_keys=True) + '\n').encode())
    caddy = f'''{{
    admin off
}}
{deployment['hostname']} {{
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
'''
    stage_file('etc/crew/public/Caddyfile', caddy.encode())

    tools = {}
    for entry in sorted(runtime.iterdir()):
        if entry.is_file() and not entry.is_symlink():
            tools[entry.name] = digest(entry)
    next_manifest = {
        'version': 1,
        'installationId': deployment['installationId'],
        'hostname': deployment['hostname'],
        'applicationCommit': target_commit,
        'lockfileSha256': digest(release / 'package-lock.json'),
        'release': str(release_path),
        'runtime': str(runtime_path),
        'tools': tools,
        'managedFiles': managed_digests,
        'servicesActivated': False,
        'runtimeQualified': False,
    }
    return planned, next_manifest


def switch_staged_units(root: Path, deployment: dict, target_commit: str) -> tuple[dict, list[str]]:
    planned, next_manifest = render_target_plan(root, deployment, target_commit)
    for relative, (content, mode) in planned.items():
        write_atomic(root / relative, content, mode)
    # Remove managed files that existed only in the newer current release after
    # confirming their on-disk bytes still match the recorded digest.
    removed_orphans: list[str] = []
    previous_managed = deployment.get('managedFiles', {})
    for relative, recorded_digest in sorted(previous_managed.items()):
        if relative in next_manifest['managedFiles']:
            continue
        orphan = root / relative
        if orphan.exists() and not orphan.is_symlink() and orphan.is_file():
            if digest(orphan) == recorded_digest:
                orphan.unlink()
                removed_orphans.append(relative)
    write_atomic(root / 'var/lib/crew/deployment.json', (json.dumps(next_manifest, sort_keys=True, indent=2) + '\n').encode())
    sync_dir(root / 'var/lib/crew')
    return next_manifest, removed_orphans


def run_recovery_cli(node: Path, release: Path, operator_module: Path, *cli_args: str) -> dict:
    result = subprocess.run(
        [str(node), str(release / 'src/service/recovery-cli.ts'), *cli_args[:1], str(operator_module), *cli_args[1:]],
        check=True, capture_output=True, text=True, timeout=60,
    )
    return json.loads(result.stdout)


def load_or_create_rollback_record(root: Path, rollback_id: str, deployment: dict, target_commit: str,
                                   compat: dict, mode: str) -> tuple[Path, dict]:
    manifest_dir = root / 'var/lib/crew/rollback' / rollback_id
    manifest_path = manifest_dir / 'manifest.json'
    if manifest_path.exists():
        if manifest_path.is_symlink() or not manifest_path.is_file():
            raise ValueError('Existing rollback manifest is invalid')
        existing = json.loads(manifest_path.read_text())
        if (existing.get('rollbackId') != rollback_id
                or existing.get('installationId') != deployment['installationId']
                or existing.get('fromCommit') != deployment['applicationCommit']
                or existing.get('toCommit') != target_commit
                or existing.get('mode') != mode):
            raise ValueError('Existing rollback ID belongs to a different operation')
        return manifest_path, existing
    manifest_dir.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    manifest_dir.mkdir(mode=0o700, exist_ok=True)
    record = {
        'version': 1,
        'rollbackId': rollback_id,
        'installationId': deployment['installationId'],
        'hostname': deployment['hostname'],
        'fromCommit': deployment['applicationCommit'],
        'toCommit': target_commit,
        'appliedSchemas': compat['appliedSchemas'],
        'targetSchemas': compat['targetSchemas'],
        'operatorAccessPreserved': True,
        'mode': mode,
    }
    if mode == 'execute':
        record['maintenanceHoldId'] = str(uuid.uuid4())
    write_atomic(manifest_path, (json.dumps(record, sort_keys=True, indent=2) + '\n').encode(), 0o600)
    sync_dir(manifest_dir)
    return manifest_path, record


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    for name in ('check', 'stage', 'execute'):
        cmd = sub.add_parser(name)
        cmd.add_argument('--root', required=True, type=Path)
        cmd.add_argument('--target-commit', required=True)
        if name in ('check', 'stage'):
            cmd.add_argument('--applied-schemas', help='Comma-separated applied SQL schema versions (offline/staged checks only)')
        cmd.add_argument('--database-url-file', type=Path, help='Owner-only file containing the PostgreSQL connection string for live schema inspection')
        cmd.add_argument('--psql', type=Path, default=Path('/usr/bin/psql'))
        if name in ('stage', 'execute'):
            cmd.add_argument('--rollback-id', type=uuid.UUID, default=None)
        if name == 'execute':
            cmd.add_argument('--operator-module', required=True, type=Path)
            cmd.add_argument('--systemctl', type=Path, default=Path('/usr/bin/systemctl'))
            cmd.add_argument('--apparmor-parser', type=Path, default=Path('/usr/sbin/apparmor_parser'))
            cmd.add_argument('--units', help='Optional superset of authoritative inventory units to stop/start')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-f0-9]{40}', args.target_commit):
        parser.error('--target-commit must be a full 40-hex commit SHA')
    root = args.root.absolute()
    if root.resolve() != root or root.stat().st_uid != os.geteuid() or (root.stat().st_mode & 0o022):
        raise SystemExit(json.dumps({'status': 'refused', 'reason': 'unprotected_root'}))
    if args.command == 'stage' and root == Path('/'):
        print(json.dumps({'status': 'refused', 'reason': 'stage_requires_offline_root'}))
        sys.exit(2)
    if args.command == 'execute' and root != Path('/') and args.systemctl == Path('/usr/bin/systemctl'):
        print(json.dumps({'status': 'refused', 'reason': 'execute_requires_host_root'}))
        sys.exit(2)

    lock_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        deployment_path = root / 'var/lib/crew/deployment.json'
        if deployment_path.is_symlink() or not deployment_path.is_file():
            raise ValueError('Deployment manifest is missing')
        deployment = json.loads(deployment_path.read_text())
        from_commit = deployment['applicationCommit']
        current_release = root / deployment['release'].lstrip('/')
        target_release = root / 'opt/crew/releases' / args.target_commit
        target_runtime = root / 'opt/crew/runtime' / args.target_commit / 'bin'
        verify_immutable_release(target_release, target_runtime, args.target_commit)

        def read_live_schemas() -> list[int]:
            if args.database_url_file is not None:
                return query_applied_schemas(args.psql, read_private_database_url(args.database_url_file))
            if os.environ.get('BIRBCREW_DATABASE_URL'):
                return query_applied_schemas(args.psql, os.environ['BIRBCREW_DATABASE_URL'])
            raise ValueError('Live rollback requires --database-url-file or BIRBCREW_DATABASE_URL')

        if args.command in ('check', 'stage') and args.applied_schemas is not None:
            applied = [int(item.strip()) for item in args.applied_schemas.split(',') if item.strip()]
        else:
            applied = read_live_schemas()

        compat = check_compatibility(current_release, target_release, applied)
        if args.command == 'check':
            print(json.dumps({'status': 'compatible' if compat['compatible'] else 'refused', 'fromCommit': from_commit, 'toCommit': args.target_commit, **compat}))
            if not compat['compatible']:
                sys.exit(2)
            return
        if not compat['compatible']:
            print(json.dumps({'status': 'refused', 'fromCommit': from_commit, 'toCommit': args.target_commit, **compat}))
            sys.exit(2)

        rollback_id = str(args.rollback_id or uuid.uuid4())
        manifest_path, record = load_or_create_rollback_record(root, rollback_id, deployment, args.target_commit, compat, args.command)
        if args.command == 'stage':
            next_deployment, removed = switch_staged_units(root, deployment, args.target_commit)
            print(json.dumps({'status': 'staged', 'rollbackId': rollback_id, 'manifest': str(manifest_path),
                'fromCommit': from_commit, 'toCommit': next_deployment['applicationCommit'],
                'removedOrphans': removed, 'servicesActivated': False}))
            return

        # Live host rollback: derive authoritative stop set, hold admission,
        # stop all writers/timers, re-check live schemas, switch files & load
        # AppArmor, start services, verify active readiness, then release hold.
        hold_id = record['maintenanceHoldId']
        required_services, required_timers = authoritative_stop_units(root, current_release, deployment)
        if args.units:
            requested = [u.strip() for u in args.units.split(',') if u.strip()]
            missing = [u for u in required_services if u not in requested]
            if missing:
                raise ValueError(f'Requested --units omits required inventory writers: {", ".join(missing)}')
            stop_services = requested
        else:
            stop_services = required_services
        stop_all = [*required_timers, *stop_services]

        current_node = root / deployment['runtime'].lstrip('/') / 'node'
        run_recovery_cli(current_node, current_release, args.operator_module, 'maintenance-begin', hold_id, 'rollback')
        subprocess.run([str(args.systemctl), 'stop', *stop_all], check=True, timeout=180)
        for unit in stop_all:
            active = subprocess.check_output([str(args.systemctl), 'show', unit, '--property=ActiveState', '--value'], text=True).strip()
            if active not in {'inactive', 'failed'}:
                raise RuntimeError(f'Writer unit {unit} did not stop before rollback cutover (state={active})')

        # Re-verify live applied schemas AFTER all writers stopped before mutating managed files.
        post_stop_compat = check_compatibility(current_release, target_release, read_live_schemas())
        if not post_stop_compat['compatible']:
            print(json.dumps({'status': 'refused', 'fromCommit': from_commit, 'toCommit': args.target_commit, **post_stop_compat}))
            sys.exit(2)

        next_deployment, removed = switch_staged_units(root, deployment, args.target_commit)
        apparmor_profile = root / 'etc/apparmor.d/crew-rootlesskit'
        if args.apparmor_parser.is_file() and apparmor_profile.is_file():
            subprocess.run([str(args.apparmor_parser), '-r', str(apparmor_profile)], check=True, timeout=60)
        subprocess.run([str(args.systemctl), 'daemon-reload'], check=True, timeout=60)
        start_units = list(reversed(stop_services))
        subprocess.run([str(args.systemctl), 'start', *start_units], check=True, timeout=180)
        deadline = time.monotonic() + 30.0
        while True:
            inactive = []
            for unit in start_units:
                res = subprocess.run([str(args.systemctl), 'is-active', '--quiet', unit], timeout=15)
                if res.returncode != 0:
                    inactive.append(unit)
            if not inactive:
                break
            if time.monotonic() >= deadline:
                raise RuntimeError(f'Target units did not become active after rollback: {", ".join(inactive)}')
            time.sleep(0.5)

        next_deployment['servicesActivated'] = True
        write_atomic(root / 'var/lib/crew/deployment.json', (json.dumps(next_deployment, sort_keys=True, indent=2) + '\n').encode())
        sync_dir(root / 'var/lib/crew')
        # Use the same verified CLI matching the operator module's InstallationRecovery class.
        run_recovery_cli(current_node, current_release, args.operator_module, 'maintenance-release', hold_id)
        print(json.dumps({'status': 'rolled_back', 'rollbackId': rollback_id, 'manifest': str(manifest_path),
            'fromCommit': from_commit, 'toCommit': next_deployment['applicationCommit'],
            'maintenanceHoldId': hold_id, 'removedOrphans': removed, 'servicesActivated': True}))
    finally:
        os.close(lock_fd)


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:
        print(json.dumps({'status': 'failed', 'message': str(error)[:256]}), file=sys.stderr)
        sys.exit(1)
