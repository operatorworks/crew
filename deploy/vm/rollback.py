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
from urllib.parse import parse_qs, unquote, urlparse
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from service_inventory import service_roles, rendered_inventory, stopped_units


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


def switch_staged_units(root: Path, deployment: dict, target_commit: str) -> dict:
    release_path = Path('/opt/crew/releases') / target_commit
    runtime_path = Path('/opt/crew/runtime') / target_commit / 'bin'
    release = root / release_path.relative_to('/')
    runtime = root / runtime_path.relative_to('/')
    verify_immutable_release(release, runtime, target_commit)
    templates = release / 'deploy/vm'
    managed = {}

    def put(relative: str, content: bytes, mode: int = 0o644) -> None:
        managed[relative] = write_atomic(root / relative, content, mode)

    # Refresh managed /usr/bin/gh only if already owned by this installation.
    gh_dst = root / 'usr/bin/gh'
    gh_src = runtime / 'gh'
    if gh_dst.exists():
        if gh_dst.is_symlink() or deployment.get('managedFiles', {}).get('usr/bin/gh') != digest(gh_dst):
            raise ValueError('Existing /usr/bin/gh is not owned by this installation')
    put('usr/bin/gh', gh_src.read_bytes(), 0o555)
    broker_pins = json.loads((templates / 'pins.json').read_text())
    put('etc/crew/public/broker-tools.json', (json.dumps({
        'systemPackages': broker_pins['systemPackages'],
        'githubCliVersion': broker_pins['tools']['github']['version']}, sort_keys=True) + '\n').encode())

    roles, _ = service_roles(templates)
    for template in sorted([*templates.glob('*.service'), *templates.glob('*.timer')]):
        content = template.read_text().replace('/opt/crew/current', str(release_path)).replace('/opt/crew/runtime/bin', str(runtime_path))
        put('etc/systemd/system/' + template.name, content.encode())
    inventory = rendered_inventory(templates, deployment['installationId'], managed)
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
    put('etc/crew/public/Caddyfile', caddy.encode())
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
        'managedFiles': managed,
        'servicesActivated': False,
        'runtimeQualified': False,
    }
    write_atomic(root / 'var/lib/crew/deployment.json', (json.dumps(next_manifest, sort_keys=True, indent=2) + '\n').encode())
    sync_dir(root / 'var/lib/crew')
    return next_manifest


def run_recovery_cli(node: Path, release: Path, operator_module: Path, *cli_args: str) -> dict:
    result = subprocess.run(
        [str(node), str(release / 'src/service/recovery-cli.ts'), *cli_args[:1], str(operator_module), *cli_args[1:]],
        check=True, capture_output=True, text=True, timeout=60,
    )
    return json.loads(result.stdout)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    for name in ('check', 'stage', 'execute'):
        cmd = sub.add_parser(name)
        cmd.add_argument('--root', required=True, type=Path)
        cmd.add_argument('--target-commit', required=True)
        cmd.add_argument('--applied-schemas', help='Comma-separated applied SQL schema versions (for offline/staged checks)')
        cmd.add_argument('--database-url-file', type=Path, help='Owner-only file containing the PostgreSQL connection string for live schema inspection')
        cmd.add_argument('--psql', type=Path, default=Path('/usr/bin/psql'))
        if name in ('stage', 'execute'):
            cmd.add_argument('--rollback-id', type=uuid.UUID, default=None)
        if name == 'execute':
            cmd.add_argument('--operator-module', required=True, type=Path)
            cmd.add_argument('--units', default='crew-caddy.service,crew-coding.service,crew-gateway.service,crew-notifications.service,crew-broker.service,crew-runtime.service,crew-workspace-allocator.service,crew-temporal.service')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-f0-9]{40}', args.target_commit):
        parser.error('--target-commit must be a full 40-hex commit SHA')
    root = args.root.absolute()
    if root.resolve() != root or root.stat().st_uid != os.geteuid() or (root.stat().st_mode & 0o022):
        raise SystemExit(json.dumps({'status': 'refused', 'reason': 'unprotected_root'}))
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
        if args.applied_schemas is not None:
            applied = [int(item.strip()) for item in args.applied_schemas.split(',') if item.strip()]
        elif args.database_url_file is not None:
            applied = query_applied_schemas(args.psql, read_private_database_url(args.database_url_file))
        elif os.environ.get('BIRBCREW_DATABASE_URL'):
            applied = query_applied_schemas(args.psql, os.environ['BIRBCREW_DATABASE_URL'])
        else:
            raise ValueError('Provide --applied-schemas, --database-url-file, or BIRBCREW_DATABASE_URL')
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
        hold_id = str(uuid.uuid4())
        manifest_dir = root / 'var/lib/crew/rollback' / rollback_id
        manifest_dir.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        manifest_dir.mkdir(mode=0o700, exist_ok=False)
        record = {
            'version': 1,
            'rollbackId': rollback_id,
            'installationId': deployment['installationId'],
            'hostname': deployment['hostname'],
            'fromCommit': from_commit,
            'toCommit': args.target_commit,
            'maintenanceHoldId': hold_id,
            'appliedSchemas': compat['appliedSchemas'],
            'targetSchemas': compat['targetSchemas'],
            'operatorAccessPreserved': True,
            'mode': args.command,
        }
        write_atomic(manifest_dir / 'manifest.json', (json.dumps(record, sort_keys=True, indent=2) + '\n').encode(), 0o600)
        sync_dir(manifest_dir)
        if args.command == 'stage':
            next_deployment = switch_staged_units(root, deployment, args.target_commit)
            print(json.dumps({'status': 'staged', 'rollbackId': rollback_id, 'manifest': str(manifest_dir / 'manifest.json'),
                'fromCommit': from_commit, 'toCommit': next_deployment['applicationCommit'], 'servicesActivated': False}))
            return
        # Live host rollback: hold admission, stop all writers before switching,
        # switch immutable units, start services, and release only after readiness.
        current_node = root / deployment['runtime'].lstrip('/') / 'node'
        units = [u.strip() for u in args.units.split(',') if u.strip()]
        run_recovery_cli(current_node, current_release, args.operator_module, 'maintenance-begin', hold_id, 'rollback')
        subprocess.run(['/usr/bin/systemctl', 'stop', *units], check=True, timeout=180)
        for unit in units:
            active = subprocess.check_output(['/usr/bin/systemctl', 'show', unit, '--property=ActiveState', '--value'], text=True).strip()
            if active not in {'inactive', 'failed'}:
                raise RuntimeError(f'Writer unit {unit} did not stop before rollback cutover')
        next_deployment = switch_staged_units(root, deployment, args.target_commit)
        subprocess.run(['/usr/bin/systemctl', 'daemon-reload'], check=True, timeout=60)
        subprocess.run(['/usr/bin/systemctl', 'start', *reversed(units)], check=True, timeout=180)
        target_node = root / next_deployment['runtime'].lstrip('/') / 'node'
        run_recovery_cli(target_node, target_release, args.operator_module, 'maintenance-release', hold_id)
        print(json.dumps({'status': 'rolled_back', 'rollbackId': rollback_id, 'manifest': str(manifest_dir / 'manifest.json'),
            'fromCommit': from_commit, 'toCommit': next_deployment['applicationCommit'], 'maintenanceHoldId': hold_id}))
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
