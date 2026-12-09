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
import socket
import stat
import subprocess
import sys
import time
from urllib.parse import parse_qs, unquote, urlparse
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_layout import (
    CADDY_HTTPS_PORT,
    CADDY_SERVICE_UNIT,
    GATEWAY_PORT,
    GATEWAY_SERVICE_UNIT,
    ROLLBACK_ACTIVE_REL as ACTIVE_REL,
    ROLLBACK_INHIBIT_DROPIN,
    ROLLBACK_INHIBIT_REL as INHIBIT_REL,
    assert_gh_owned,
    assert_no_active_rollback,
    attest_legacy_runtime,
    build_deployment_manifest,
    ensure_protected_directory,
    expected_owner_uid,
    file_digest,
    read_deployment_manifest,
    release_paths,
    render_managed_files,
    sync_dir,
    validate_managed_destination,
    validate_managed_relative_path,
    verify_release_node,
    verify_release_tree,
    verify_runtime_binaries,
    write_atomic,
    write_deployment_manifest,
    write_managed_file,
)
from service_inventory import installed_inventory, stopped_units

SYSTEM_BIN_DIRS = {Path('/bin').resolve(), Path('/usr/bin').resolve(), Path('/sbin').resolve(), Path('/usr/sbin').resolve()}
NON_RESTARTABLE_ROLES = {'maintenance', 'operator'}
ALLOWED_PG_QUERY_PARAMS = {'host', 'port', 'user', 'dbname', 'sslmode'}
# Single phase table governing commit binding, abortability, and execute dispatch.
PHASE_META = {
    'prepared': {'commit': 'from', 'abortable': True, 'execute_step': 'cutover'},
    'abort_restarted': {'commit': 'from', 'abortable': True, 'execute_step': None},
    'aborted': {'commit': 'from', 'abortable': False, 'execute_step': None},
    'cutover_started': {'commit': 'either', 'abortable': False, 'execute_step': 'cutover'},
    'cutover_published': {'commit': 'to', 'abortable': False, 'execute_step': 'activate'},
    'services_activated': {'commit': 'to', 'abortable': False, 'execute_step': 'finalize'},
    'completed': {'commit': 'to', 'abortable': False, 'execute_step': None},
}


def companion_timer(unit: str) -> str | None:
    """Derive the systemd companion timer name for a .service unit."""
    return f'{unit[:-8]}.timer' if unit.endswith('.service') else None


class RollbackExecutionError(RuntimeError):
    """Structured error carrying rollback resume metadata once a record exists."""

    def __init__(self, message: str, *, rollback_id: str | None = None, hold_id: str | None = None, manifest: str | None = None):
        super().__init__(message)
        self.rollback_id = rollback_id
        self.hold_id = hold_id
        self.manifest = manifest


class RollbackRefused(Exception):
    """Structured refusal printed on stdout with exit code 2."""

    def __init__(self, payload: dict) -> None:
        super().__init__(str(payload.get('reason') or payload.get('status') or 'refused'))
        self.payload = payload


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


def query_applied_schemas_psql(psql: Path, database_url: str) -> dict:
    parsed = urlparse(database_url)
    if parsed.scheme not in {'postgres', 'postgresql'}:
        raise ValueError('Database URL must use postgres:// or postgresql://')
    query_params = parse_qs(parsed.query, keep_blank_values=True)
    unknown = sorted(set(query_params.keys()) - ALLOWED_PG_QUERY_PARAMS)
    if unknown:
        raise ValueError(f'Unsupported PostgreSQL URI query parameters: {", ".join(unknown)}')
    for key, values in query_params.items():
        if len(values) != 1 or not values[0]:
            raise ValueError(f'Invalid PostgreSQL URI query parameter: {key}')
    env = {k: v for k, v in os.environ.items() if not k.startswith('PG')}
    host = query_params.get('host', [None])[0] or parsed.hostname
    if host:
        env['PGHOST'] = host
    port = query_params.get('port', [None])[0] or (str(parsed.port) if parsed.port else None)
    if port:
        env['PGPORT'] = port
    user = query_params.get('user', [None])[0] or (unquote(parsed.username) if parsed.username else None)
    if user:
        env['PGUSER'] = user
    if parsed.password is not None:
        env['PGPASSWORD'] = unquote(parsed.password)
    dbname = query_params.get('dbname', [None])[0] or (unquote(parsed.path.lstrip('/')) if parsed.path and parsed.path != '/' else None)
    if dbname:
        env['PGDATABASE'] = dbname
    sslmode = query_params.get('sslmode', [None])[0]
    if sslmode:
        env['PGSSLMODE'] = sslmode
    sql = (
        "SELECT json_build_object("
        "'installationId',(SELECT installation_id FROM birbcrew_ts.recovery_control WHERE singleton),"
        "'instanceId',(SELECT instance_id FROM birbcrew_ts.recovery_control WHERE singleton),"
        "'recoveryPhase',(SELECT phase FROM birbcrew_ts.recovery_control WHERE singleton),"
        "'systemIdentifier',(SELECT system_identifier::text FROM pg_control_system()),"
        "'versions',COALESCE((SELECT json_agg(version ORDER BY version) FROM birbcrew_ts.schema_versions),'[]'::json)"
        ")::text"
    )
    result = subprocess.run(
        [str(psql), '-X', '-At', '-c', sql],
        env=env, check=True, capture_output=True, text=True, timeout=30,
    )
    payload = json.loads(result.stdout.strip())
    return payload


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


def inventory_services_and_timers(inventory: dict, managed_files: dict[str, str]) -> tuple[list[str], list[str], set[str]]:
    """Derive authoritative stop set, timers, and non-restartable oneshot roles from service-inventory.json."""
    timers = sorted(
        Path(rel).name for rel in managed_files
        if rel.startswith('etc/systemd/system/') and rel.endswith('.timer')
    )
    timer_set = set(timers)
    services: list[str] = []
    non_restartable: set[str] = set()
    for unit in [CADDY_SERVICE_UNIT, *stopped_units(inventory)]:
        if unit not in services:
            services.append(unit)
    for item in inventory.get('services', []):
        unit = item.get('unit')
        role = item.get('role')
        if not isinstance(unit, str) or not isinstance(role, str):
            continue
        timer_name = companion_timer(unit)
        is_timer_triggered = timer_name is not None and timer_name in timer_set
        if role in NON_RESTARTABLE_ROLES or (role == 'auxiliary' and is_timer_triggered):
            non_restartable.add(unit)
            if unit not in services:
                services.append(unit)
    return services, timers, non_restartable


def render_target_plan(root: Path, deployment: dict, target_commit: str, target_release: Path, target_runtime: Path,
                       previous_managed: dict[str, str]) -> tuple[dict[str, tuple[bytes, int]], dict, dict]:
    """Render every managed file in memory via release_layout before mutating disk."""
    release_path, runtime_path = release_paths(target_commit)
    gh_bytes = (target_runtime / 'gh').read_bytes()
    gh_target_digest = hashlib.sha256(gh_bytes).hexdigest()
    assert_gh_owned(root, {previous_managed.get('usr/bin/gh'), deployment.get('managedFiles', {}).get('usr/bin/gh'), gh_target_digest})

    planned, managed_digests, target_inventory = render_managed_files(
        target_release / 'deploy/vm', release_path, runtime_path,
        deployment['installationId'], deployment['hostname'], gh_bytes,
    )
    next_manifest = build_deployment_manifest(
        deployment['installationId'], deployment['hostname'], target_commit,
        target_release, target_runtime, managed_digests,
    )
    return planned, next_manifest, target_inventory


def preflight_cutover_paths(root: Path, planned: dict, next_manifest: dict, source_managed: dict[str, str]) -> list[tuple[str, str]]:
    """Read-only preflight of every target destination and source-only orphan BEFORE stopping writers or mutating disk."""
    for relative, (content, mode) in planned.items():
        validate_managed_destination(root, relative, content, mode, create_parents=False)
    orphan_candidates: list[tuple[str, str]] = []
    for relative, recorded_digest in sorted(source_managed.items()):
        rel = validate_managed_relative_path(relative)
        if rel in next_manifest['managedFiles']:
            continue
        parent = Path(rel).parent
        if parent != Path('.'):
            ensure_protected_directory(root, parent, create=False)
        orphan = root / rel
        if orphan.is_symlink():
            raise ValueError(f'Source-only managed file cannot be a symbolic link: {rel}')
        if orphan.exists() and orphan.is_file() and file_digest(orphan) != recorded_digest:
            if rel.startswith('etc/systemd/'):
                raise ValueError(f'Source-only managed unit has local drift and cannot be retired safely: {rel}')
        orphan_candidates.append((rel, recorded_digest))
    return orphan_candidates


def _cutover_write_priority(relative: str) -> tuple[int, str]:
    """Write systemd drop-in conditions (including rollback-inhibit.conf) BEFORE unit files."""
    if relative.startswith('etc/systemd/system/') and '.d/' in relative:
        return (0, relative)
    if relative.startswith('etc/systemd/system/'):
        return (2, relative)
    return (1, relative)


def switch_staged_units(root: Path, planned: dict[str, tuple[bytes, int]], next_manifest: dict,
                        orphan_candidates: list[tuple[str, str]]) -> list[str]:
    dirs_to_sync: set[Path] = set()
    ordered = sorted(planned.items(), key=lambda item: _cutover_write_priority(item[0]))
    dropin_dirs: set[Path] = set()
    flushed_dropins = False
    for relative, (content, mode) in ordered:
        priority = _cutover_write_priority(relative)[0]
        if priority >= 2 and not flushed_dropins:
            for directory in sorted(dropin_dirs, key=lambda p: len(p.parts), reverse=True):
                if directory.is_dir() and not directory.is_symlink():
                    sync_dir(directory)
            flushed_dropins = True
        parent = Path(relative).parent
        if parent != Path('.'):
            cur = root
            for component in parent.parts:
                nxt = cur / component
                if not nxt.exists():
                    dirs_to_sync.add(cur)
                    if priority == 0:
                        dropin_dirs.add(cur)
                cur = nxt
        written_parent = write_managed_file(root, relative, content, mode)
        dirs_to_sync.add(written_parent)
        if priority == 0:
            dropin_dirs.add(written_parent)

    removed_orphans: list[str] = []
    for rel, recorded_digest in orphan_candidates:
        orphan = root / rel
        if orphan.exists() and not orphan.is_symlink() and orphan.is_file():
            if file_digest(orphan) == recorded_digest:
                orphan.unlink()
                dirs_to_sync.add(orphan.parent)
                removed_orphans.append(rel)

    for directory in sorted(dirs_to_sync, key=lambda p: len(p.parts), reverse=True):
        if directory.is_dir() and not directory.is_symlink():
            sync_dir(directory)

    write_deployment_manifest(root, next_manifest)
    return removed_orphans


def operator_paths(root: Path, commit: str, expected_node_sha: str | None = None) -> tuple[Path, Path]:
    """Resolve and verify the source release tree and runtime node binary for an installed commit under root."""
    rel_abs, _ = release_paths(commit)
    operator_release = root / rel_abs.relative_to('/')
    verify_release_tree(operator_release, commit)
    operator_node = verify_release_node(root, commit, expected_node_sha)
    return operator_release, operator_node


def _rollback_base(root: Path) -> Path:
    ensure_protected_directory(root, 'var/lib/crew', create=True)
    rollback_base = root / 'var/lib/crew/rollback'
    if rollback_base.is_symlink():
        raise ValueError('Rollback record directory cannot be a symbolic link')
    rollback_base.mkdir(exist_ok=True, mode=0o700)
    return rollback_base


def _read_owner_marker(root: Path, rel: str, label: str) -> str | None:
    marker = root / rel
    if marker.is_symlink():
        raise ValueError(f'{label} cannot be a symbolic link')
    if not marker.exists():
        return None
    if not marker.is_file():
        raise ValueError(f'{label} is not a regular file')
    return marker.read_text().strip()


def _set_owner_marker(root: Path, rel: str, rollback_id: str, label: str) -> None:
    existing_owner = _read_owner_marker(root, rel, label)
    if existing_owner is not None and existing_owner != rollback_id:
        raise ValueError(f'{label} is already owned by another rollback ({existing_owner})')
    rollback_base = _rollback_base(root)
    write_atomic(root / rel, (rollback_id + '\n').encode(), 0o600)
    sync_dir(rollback_base)
    sync_dir(root / 'var/lib/crew')


def _clear_owner_marker(root: Path, rel: str, rollback_id: str, label: str) -> None:
    existing_owner = _read_owner_marker(root, rel, label)
    if existing_owner is None:
        return
    if existing_owner != rollback_id:
        raise ValueError(f'{label} is owned by another rollback ({existing_owner})')
    marker = root / rel
    marker.unlink()
    sync_dir(marker.parent)


def set_rollback_active(root: Path, rollback_id: str) -> None:
    """Persist durable installer-blocking rollback ownership marker BEFORE attempting maintenance-begin."""
    _set_owner_marker(root, ACTIVE_REL, rollback_id, 'Rollback ownership marker')


def set_rollback_inhibit(root: Path, rollback_id: str) -> None:
    """Persist durable reboot-safe startup inhibit guard AFTER confirming ACTIVE_REL and the maintenance hold."""
    if _read_owner_marker(root, ACTIVE_REL, 'Rollback ownership marker') != rollback_id:
        raise ValueError('Rollback inhibit requires active rollback ownership marker')
    _set_owner_marker(root, INHIBIT_REL, rollback_id, 'Rollback inhibit marker')


def clear_rollback_inhibit(root: Path, rollback_id: str) -> None:
    """Clear startup inhibit right before starting target/source units (ownership marker stays until terminal)."""
    _clear_owner_marker(root, INHIBIT_REL, rollback_id, 'Rollback inhibit marker')


def clear_rollback_active(root: Path, rollback_id: str) -> None:
    """Release installer-blocking rollback ownership marker only after hold release reaches terminal state."""
    _clear_owner_marker(root, ACTIVE_REL, rollback_id, 'Rollback ownership marker')


def run_recovery_cli(node: Path, release: Path, command: str, operator_module: Path, *cli_args: str) -> dict:
    result = subprocess.run(
        [str(node), str(release / 'src/service/recovery-cli.ts'), command, str(operator_module), *cli_args],
        check=True, capture_output=True, text=True, timeout=60,
    )
    return json.loads(result.stdout)


def default_local_system_identifier(root: Path, expected_installation_id: str) -> str | None:
    """When checking a live host, bind to protected /etc/crew/backup-capture.json's systemIdentifier if present."""
    if root != Path('/'):
        return None
    cfg_path = root / 'etc/crew/backup-capture.json'
    if cfg_path.is_symlink() or not cfg_path.is_file():
        return None
    info = cfg_path.stat()
    if info.st_uid != 0 or (info.st_mode & 0o7777) != 0o600:
        return None
    try:
        cfg = json.loads(cfg_path.read_text())
    except Exception:
        return None
    if cfg.get('installationId') != expected_installation_id:
        return None
    sys_id = cfg.get('postgres', {}).get('systemIdentifier')
    return str(sys_id) if isinstance(sys_id, str) and sys_id else None


def verify_operator_installation(
    payload: dict,
    expected_installation_id: str,
    *,
    expected_instance_id: str | None = None,
    expected_system_identifier: str | None = None,
) -> tuple[str | None, str | None]:
    """Ensure the queried database is the active timeline of this exact installation/instance/cluster."""
    actual = payload.get('installationId')
    if actual != expected_installation_id:
        raise ValueError(f'Operator database installationId ({actual}) does not match host deployment ({expected_installation_id})')
    phase = payload.get('recoveryPhase')
    if phase is not None and phase != 'active':
        raise ValueError(f'Operator database is not on an active recovery timeline (phase={phase})')
    instance_id = payload.get('instanceId')
    if expected_instance_id is not None and instance_id != expected_instance_id:
        raise ValueError(f'Operator database instanceId ({instance_id}) does not match expected instance ({expected_instance_id})')
    system_id = payload.get('systemIdentifier')
    if expected_system_identifier is not None and system_id != expected_system_identifier:
        raise ValueError(f'Operator database systemIdentifier ({system_id}) does not match expected cluster ({expected_system_identifier})')
    return (str(instance_id) if instance_id else None), (str(system_id) if system_id else None)


def parse_verified_schema_versions(
    payload: dict,
    expected_installation_id: str,
    *,
    expected_instance_id: str | None = None,
    expected_system_identifier: str | None = None,
) -> tuple[list[int], str | None, str | None]:
    """Bind queried schema versions to the active timeline and exact deployed installation/instance/cluster."""
    instance_id, system_id = verify_operator_installation(
        payload,
        expected_installation_id,
        expected_instance_id=expected_instance_id,
        expected_system_identifier=expected_system_identifier,
    )
    versions = payload.get('versions')
    if not isinstance(versions, list) or not all(isinstance(v, int) for v in versions):
        raise ValueError('Schema version query returned invalid schema versions')
    return sorted(versions), instance_id, system_id


def query_applied_schemas_operator(
    node: Path,
    release: Path,
    operator_module: Path,
    expected_installation_id: str,
    *,
    expected_instance_id: str | None = None,
    expected_system_identifier: str | None = None,
) -> tuple[list[int], str | None, str | None]:
    payload = run_recovery_cli(node, release, 'schema-versions', operator_module)
    return parse_verified_schema_versions(
        payload,
        expected_installation_id,
        expected_instance_id=expected_instance_id,
        expected_system_identifier=expected_system_identifier,
    )


def write_rollback_record(manifest_path: Path, record: dict) -> None:
    write_atomic(manifest_path, (json.dumps(record, sort_keys=True, indent=2) + '\n').encode(), 0o600)
    sync_dir(manifest_path.parent)


def load_existing_rollback_record(root: Path, rollback_id: str, deployment: dict, target_commit: str | None, mode: str) -> tuple[Path, dict] | None:
    manifest_path = root / 'var/lib/crew/rollback' / rollback_id / 'manifest.json'
    if not manifest_path.exists():
        return None
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError('Existing rollback manifest is invalid')
    existing = json.loads(manifest_path.read_text())
    from_commit = existing.get('fromCommit')
    to_commit = existing.get('toCommit')
    phase = existing.get('phase')
    if (existing.get('rollbackId') != rollback_id
            or existing.get('installationId') != deployment['installationId']
            or existing.get('mode') != mode
            or (target_commit is not None and to_commit != target_commit)
            or not isinstance(from_commit, str)
            or not re.fullmatch(r'[a-f0-9]{40}', from_commit)):
        raise ValueError('Existing rollback ID belongs to a different operation')
    current_commit = deployment['applicationCommit']
    if mode == 'stage':
        if current_commit not in {from_commit, to_commit}:
            raise ValueError('Existing rollback ID does not match installed deployment')
        return manifest_path, existing
    stop_services = existing.get('sourceStopServices')
    if not isinstance(stop_services, list) or not stop_services:
        raise ValueError('Existing execute rollback record is missing sourceStopServices')
    for list_key in ('sourceNonRestartable', 'sourceTimers', 'extraUnits', 'extraTimers', 'extraInhibitDropins',
                     'activeServicesBeforeStop', 'activeTimersBeforeStop'):
        if not isinstance(existing.get(list_key), list):
            raise ValueError(f'Existing execute rollback record is missing {list_key}')
    if not isinstance(existing.get('sourceManagedFiles'), dict) or not existing['sourceManagedFiles']:
        raise ValueError('Existing execute rollback record is missing sourceManagedFiles')
    if not isinstance(existing.get('sourceNodeSha256'), str) or not re.fullmatch(r'[a-f0-9]{64}', existing['sourceNodeSha256']):
        raise ValueError('Existing execute rollback record is missing sourceNodeSha256')
    if not isinstance(existing.get('maintenanceHoldId'), str) or not existing['maintenanceHoldId']:
        raise ValueError('Existing execute rollback record is missing maintenanceHoldId')
    meta = PHASE_META.get(phase)
    if meta is None:
        raise ValueError(f'Unknown rollback phase in manifest: {phase}')
    allowed_commits = {
        'from': {from_commit},
        'to': {to_commit},
        'either': {from_commit, to_commit},
    }[meta['commit']]
    if current_commit not in allowed_commits:
        raise ValueError('Existing rollback phase does not match installed deployment commit')
    return manifest_path, existing


def _init_rollback_dir(root: Path, rollback_id: str) -> Path:
    rollback_base = _rollback_base(root)
    manifest_dir = rollback_base / rollback_id
    if manifest_dir.is_symlink():
        raise ValueError('Rollback manifest directory cannot be a symbolic link')
    manifest_dir.mkdir(exist_ok=True, mode=0o700)
    sync_dir(rollback_base)
    sync_dir(root / 'var/lib/crew')
    return manifest_dir / 'manifest.json'


def _base_rollback_record(rollback_id: str, deployment: dict, target_commit: str, compat: dict, mode: str) -> dict:
    return {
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


def create_stage_record(root: Path, rollback_id: str, deployment: dict, target_commit: str, compat: dict) -> tuple[Path, dict]:
    manifest_path = _init_rollback_dir(root, rollback_id)
    record = _base_rollback_record(rollback_id, deployment, target_commit, compat, 'stage')
    write_rollback_record(manifest_path, record)
    return manifest_path, record


def create_execute_record(root: Path, rollback_id: str, deployment: dict, target_commit: str, compat: dict,
                          *, stop_services: list[str], non_restartable: set[str], extra_units: list[str], source_timers: list[str],
                          extra_timers: list[str], active_services: list[str], active_timers: list[str],
                          instance_id: str | None = None, system_identifier: str | None = None) -> tuple[Path, dict]:
    if not stop_services:
        raise ValueError('Rollback execute record requires a non-empty sourceStopServices list')
    manifest_path = _init_rollback_dir(root, rollback_id)
    record = {
        **_base_rollback_record(rollback_id, deployment, target_commit, compat, 'execute'),
        'phase': 'prepared',
        'maintenanceHoldId': str(uuid.uuid4()),
        'sourceNodeSha256': deployment['tools']['node'],
        'instanceId': instance_id,
        'systemIdentifier': system_identifier,
        'sourceStopServices': list(stop_services),
        'sourceNonRestartable': sorted(non_restartable),
        'extraUnits': list(extra_units),
        'extraInhibitDropins': [],
        'sourceTimers': list(source_timers),
        'extraTimers': list(extra_timers),
        'activeServicesBeforeStop': list(active_services),
        'activeTimersBeforeStop': list(active_timers),
        'sourceManagedFiles': dict(deployment['managedFiles']),
    }
    write_rollback_record(manifest_path, record)
    return manifest_path, record


def install_extra_unit_inhibits(root: Path, manifest_path: Path, record: dict, rollback_id: str) -> list[str]:
    """Persist rollback-ID-scoped drop-in paths before writing and refuse overwriting pre-existing foreign files."""
    source_managed = record.get('sourceManagedFiles') or {}
    existing_planned = set(record.get('extraInhibitDropins', []))
    planned = list(record.get('extraInhibitDropins', []))
    for unit in record.get('extraUnits', []):
        if not unit.endswith('.service'):
            continue
        if f'etc/systemd/system/{unit}.d/rollback-inhibit.conf' in source_managed:
            continue
        rel = f'etc/systemd/system/{unit}.d/99-crew-rollback-inhibit-{rollback_id}.conf'
        if rel not in existing_planned:
            candidate = root / rel
            if candidate.exists() or candidate.is_symlink():
                raise ValueError(f'Pre-existing operator drop-in blocks temporary rollback inhibit: {rel}')
            planned.append(rel)
    if planned != record.get('extraInhibitDropins', []):
        record['extraInhibitDropins'] = planned
        write_rollback_record(manifest_path, record)
    for rel in planned:
        parent = write_managed_file(root, rel, ROLLBACK_INHIBIT_DROPIN, 0o644)
        sync_dir(parent)
    return planned


def remove_extra_unit_inhibits(root: Path, record: dict) -> bool:
    """Remove only temporary rollback inhibit drop-ins matching our exact generated bytes (caller clears record after daemon-reload)."""
    recorded = list(record.get('extraInhibitDropins', []))
    for rel in recorded:
        rel_norm = validate_managed_relative_path(rel)
        target = root / rel_norm
        if target.exists() and not target.is_symlink() and target.is_file():
            if target.read_bytes() != ROLLBACK_INHIBIT_DROPIN:
                raise ValueError(f'Temporary rollback inhibit drop-in was modified externally: {rel_norm}')
            target.unlink()
            sync_dir(target.parent)
            try:
                target.parent.rmdir()
                sync_dir(target.parent.parent)
            except OSError:
                pass
    return bool(recorded)


def release_startup_inhibit(root: Path, systemctl: Path, manifest_path: Path, record: dict, rollback_id: str, *, force_reload: bool = False) -> None:
    """Remove extra inhibit drop-ins, reload systemd while inhibit is still active, clear recorded paths only after reload succeeds, then clear inhibit."""
    had_extra = remove_extra_unit_inhibits(root, record)
    if force_reload or had_extra:
        subprocess.run([str(systemctl), 'daemon-reload'], check=True, timeout=60)
    if had_extra:
        record['extraInhibitDropins'] = []
        write_rollback_record(manifest_path, record)
    clear_rollback_inhibit(root, rollback_id)


def hold_state(operator_node: Path, operator_release: Path, operator_module: Path, record: dict) -> str:
    """Verify operator DB identity and classify the maintenance hold as 'ours', 'foreign', or 'open'."""
    status = run_recovery_cli(operator_node, operator_release, 'maintenance-status', operator_module)
    verify_operator_installation(
        status,
        record['installationId'],
        expected_instance_id=record.get('instanceId'),
        expected_system_identifier=record.get('systemIdentifier'),
    )
    if status.get('phase') != 'held':
        return 'open'
    return 'ours' if status.get('holdId') == record['maintenanceHoldId'] else 'foreign'


def reconcile_hold_release(
    operator_node: Path,
    operator_release: Path,
    operator_module: Path,
    record: dict,
    *,
    before_release=None,
) -> str:
    """Release this rollback's hold only if it still owns the DB hold, optionally running a pre-release hook first."""
    state = hold_state(operator_node, operator_release, operator_module, record)
    if state == 'ours':
        if before_release is not None:
            before_release()
        run_recovery_cli(operator_node, operator_release, 'maintenance-release', operator_module, record['maintenanceHoldId'])
    return state


def show_unit_properties(systemctl: Path, unit: str, *properties: str) -> dict[str, str]:
    """Query named systemd properties as Key=Value pairs without relying on --value output order."""
    args = [str(systemctl), 'show', unit, *(f'--property={prop}' for prop in properties)]
    out = subprocess.check_output(args, text=True, timeout=30)
    parsed: dict[str, str] = {}
    for line in out.splitlines():
        if '=' in line:
            key, val = line.split('=', 1)
            parsed[key.strip()] = val.strip()
    return parsed


def _verify_cgroup_empty(unit: str, cgroup: str) -> None:
    if not cgroup.startswith('/') or '..' in cgroup.split('/'):
        raise RuntimeError(f'Writer unit {unit} reported invalid ControlGroup ({cgroup})')
    cg_dir = Path('/sys/fs/cgroup') / cgroup.lstrip('/')
    # Prefer cgroup.events (populated 0/1) because it reflects the entire
    # delegated subtree, not just processes in the parent cgroup itself.
    events_path = cg_dir / 'cgroup.events'
    try:
        events_text = events_path.read_text()
    except FileNotFoundError:
        events_text = None
    except OSError as exc:
        raise RuntimeError(f'Unable to verify empty cgroup subtree for stopped writer {unit}: {exc}') from exc
    if events_text is not None:
        populated = None
        for line in events_text.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0] == 'populated':
                populated = parts[1]
                break
        if populated != '0':
            raise RuntimeError(f'Writer unit {unit} still has live processes in cgroup subtree {cgroup} (populated={populated})')
    procs = cg_dir / 'cgroup.procs'
    try:
        pids = [line.strip() for line in procs.read_text().splitlines() if line.strip()]
    except FileNotFoundError:
        pids = []
    except OSError as exc:
        raise RuntimeError(f'Unable to verify empty cgroup for stopped writer {unit}: {exc}') from exc
    if pids:
        raise RuntimeError(f'Writer unit {unit} still has {len(pids)} live process(es) in cgroup {cgroup}')


def verify_unit_stopped_clean(root: Path, systemctl: Path, unit: str, *, pre_stop_cgroup: str = '') -> None:
    """Verify unit is inactive/failed with zero remaining main PID, tasks, or live cgroup subtree processes."""
    props = show_unit_properties(systemctl, unit, 'ActiveState', 'MainPID', 'TasksCurrent', 'ControlGroup')
    active = props.get('ActiveState', '')
    if active not in {'inactive', 'failed'}:
        raise RuntimeError(f'Writer unit {unit} did not stop before rollback cutover (state={active})')
    main_pid = props.get('MainPID', '0')
    if main_pid not in {'', '0'}:
        raise RuntimeError(f'Writer unit {unit} still has MainPID={main_pid} after stop')
    tasks = props.get('TasksCurrent', '')
    if tasks not in {'', '0', '[not set]', 'infinity'}:
        if not tasks.isdigit() or int(tasks) != 0:
            raise RuntimeError(f'Writer unit {unit} still has live tasks ({tasks}) after stop')
    if root == Path('/'):
        cgroups = {cg for cg in (pre_stop_cgroup, props.get('ControlGroup', '')) if cg}
        for cgroup in sorted(cgroups):
            _verify_cgroup_empty(unit, cgroup)


def snapshot_active_units(systemctl: Path, stop_services: list[str], non_restartable: set[str], tracked_timers: list[str]) -> tuple[list[str], list[str]]:
    active_services = [
        svc for svc in stop_services
        if svc not in non_restartable
        and subprocess.run([str(systemctl), 'is-active', '--quiet', svc], timeout=15).returncode == 0
    ]
    active_timers = [
        timer for timer in tracked_timers
        if subprocess.run([str(systemctl), 'is-active', '--quiet', timer], timeout=15).returncode == 0
    ]
    return active_services, active_timers


def stop_and_verify_writers(root: Path, systemctl: Path, operator_node: Path, operator_release: Path,
                            operator_module: Path, target_release: Path, rollback_id: str,
                            hold_id: str, manifest_path: Path, record: dict,
                            extra_units: list[str] | None = None) -> None:
    """Acquire/confirm maintenance hold, publish reboot inhibit, stop all writers, and re-verify live schemas."""
    stop_all: list[str] = []
    for unit in [*record['sourceTimers'], *record.get('extraTimers', []), *record['sourceStopServices'], *(extra_units or [])]:
        if unit not in stop_all:
            stop_all.append(unit)
    # Verify operator database identity and confirm no foreign hold owns maintenance
    # BEFORE reserving durable host ownership so a foreign hold never strands ACTIVE_REL.
    if hold_state(operator_node, operator_release, operator_module, record) == 'foreign':
        raise RuntimeError('Another maintenance hold owns the installation; retry after it is released')
    set_rollback_active(root, rollback_id)
    run_recovery_cli(operator_node, operator_release, 'maintenance-begin', operator_module, hold_id, 'rollback')
    set_rollback_inhibit(root, rollback_id)
    # Always reload systemd before stopping writers whenever temporary extra
    # drop-ins exist so a prior failed daemon-reload is never skipped on retry.
    if install_extra_unit_inhibits(root, manifest_path, record, rollback_id):
        subprocess.run([str(systemctl), 'daemon-reload'], check=True, timeout=60)
    to_stop: list[str] = []
    pre_stop_cgroups: dict[str, str] = {}
    for unit in stop_all:
        props = show_unit_properties(systemctl, unit, 'LoadState', 'ActiveState', 'ControlGroup')
        load_state = props.get('LoadState', '')
        active_state = props.get('ActiveState', '')
        if load_state == 'not-found' and active_state == 'inactive':
            continue
        to_stop.append(unit)
        pre_stop_cgroups[unit] = props.get('ControlGroup', '')
    if to_stop:
        subprocess.run([str(systemctl), 'stop', *to_stop], check=True, timeout=180)
    for unit in to_stop:
        verify_unit_stopped_clean(root, systemctl, unit, pre_stop_cgroup=pre_stop_cgroups.get(unit, ''))

    post_stop_applied, _, _ = query_applied_schemas_operator(
        operator_node, operator_release, operator_module, record['installationId'],
        expected_instance_id=record.get('instanceId'),
        expected_system_identifier=record.get('systemIdentifier'),
    )
    post_stop_compat = check_compatibility(operator_release, target_release, post_stop_applied)
    if not post_stop_compat['compatible']:
        raise RollbackRefused({
            'status': 'held_refused_after_stop',
            'rollbackId': rollback_id,
            'maintenanceHoldId': hold_id,
            'manifest': str(manifest_path),
            'fromCommit': record['fromCommit'],
            'toCommit': record['toCommit'],
            **post_stop_compat,
        })


def verify_published_managed_files(root: Path, deployment: dict, target_commit: str, target_release: Path, target_runtime: Path, source_managed: dict[str, str]) -> None:
    """Verify every managed file recorded in deployment.json matches rendered bytes, exact mode, owner, and digest before resuming activation."""
    planned, expected_deployment, _ = render_target_plan(root, deployment, target_commit, target_release, target_runtime, source_managed)
    if deployment.get('managedFiles') != expected_deployment['managedFiles']:
        raise ValueError('Published deployment manifest managedFiles differs from target release plan')
    for relative, (content, mode) in planned.items():
        _, needs_write = validate_managed_destination(root, relative, content, mode, create_parents=False)
        if needs_write:
            raise ValueError(f'Published managed file drifted from target deployment manifest: {relative}')


def verify_ingress_readiness(root: Path, systemctl: Path, start_units: list[str]) -> None:
    """On a live host, confirm restarted gateway/ingress listeners accept TCP connections before releasing maintenance."""
    if root != Path('/'):
        return
    checks = [(unit, port) for unit, port in ((GATEWAY_SERVICE_UNIT, GATEWAY_PORT), (CADDY_SERVICE_UNIT, CADDY_HTTPS_PORT)) if unit in start_units]
    if not checks:
        return
    deadline = time.monotonic() + 15.0
    while True:
        unready: list[str] = []
        for unit, port in checks:
            if subprocess.run([str(systemctl), 'is-active', '--quiet', unit], timeout=15).returncode != 0:
                unready.append(f'{unit}:inactive')
                continue
            try:
                with socket.create_connection(('127.0.0.1', port), timeout=1.0):
                    pass
            except OSError:
                unready.append(f'{unit}:127.0.0.1:{port}')
        if not unready:
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(f'Restarted ingress/gateway listeners did not become ready: {", ".join(unready)}')
        time.sleep(0.5)


def start_and_verify_target_units(root: Path, systemctl: Path, start_units: list[str]) -> None:
    """Start target units, wait for systemd active state, and verify live ingress/gateway listeners."""
    start_and_verify_units(systemctl, start_units)
    verify_ingress_readiness(root, systemctl, start_units)


def start_and_verify_units(systemctl: Path, start_units: list[str]) -> None:
    if not start_units:
        return
    subprocess.run([str(systemctl), 'start', *start_units], check=True, timeout=180)
    deadline = time.monotonic() + 30.0
    while True:
        inactive = [
            unit for unit in start_units
            if subprocess.run([str(systemctl), 'is-active', '--quiet', unit], timeout=15).returncode != 0
        ]
        if not inactive:
            break
        if time.monotonic() >= deadline:
            raise RuntimeError(f'Units did not become active after start: {", ".join(inactive)}')
        time.sleep(0.5)


def activate_target(
    root: Path,
    systemctl: Path,
    apparmor_parser: Path,
    operator_node: Path,
    operator_release: Path,
    operator_module: Path,
    manifest_path: Path,
    record: dict,
    rollback_id: str,
    next_deployment: dict,
    target_inventory: dict,
) -> tuple[list[str], list[str]]:
    """Activate target services and timers from cutover_published after verifying hold ownership."""
    if hold_state(operator_node, operator_release, operator_module, record) != 'ours':
        raise RuntimeError('Rollback maintenance hold is no longer active; cannot activate target services')
    apparmor_profile = root / 'etc/apparmor.d/crew-rootlesskit'
    if apparmor_parser.is_file() and apparmor_profile.is_file():
        subprocess.run([str(apparmor_parser), '-r', str(apparmor_profile)], check=True, timeout=60)
    # Reload systemd units WHILE the reboot-safe inhibit still blocks
    # service startup; clear inhibit only right before starting targets.
    release_startup_inhibit(root, systemctl, manifest_path, record, rollback_id, force_reload=True)

    target_services, target_timers, target_non_restartable = inventory_services_and_timers(target_inventory, next_deployment['managedFiles'])
    active_service_set = set(record.get('activeServicesBeforeStop', []))
    source_service_set = set(record.get('sourceStopServices', []))
    target_service_set = set(target_services)
    explicit_extra_set = set(record.get('extraUnits', []))
    retired_source_units = {
        Path(rel).name for rel in (record.get('sourceManagedFiles') or {})
        if rel.startswith('etc/systemd/system/') and rel not in next_deployment['managedFiles']
    }
    source_non_restartable = set(record.get('sourceNonRestartable', []))
    extra_active_services = [
        u for u in record.get('activeServicesBeforeStop', [])
        if u in explicit_extra_set
        and u not in target_service_set
        and u not in target_non_restartable
        and u not in source_non_restartable
        and u not in retired_source_units
    ]
    # Restart target services that were active before stop, plus any
    # restartable target-only service absent from the source release
    # when services were running before rollback.
    start_services = [
        unit for unit in reversed(target_services)
        if unit not in target_non_restartable
        and (unit in active_service_set or (bool(active_service_set) and unit not in source_service_set))
    ] + extra_active_services
    extra_timer_set = set(record.get('extraTimers', []))
    active_timer_set = set(record.get('activeTimersBeforeStop', []))
    source_timer_set = set(record.get('sourceTimers', []))
    timers_to_restart = [
        t for t in target_timers
        if t in active_timer_set or (bool(active_timer_set) and t not in source_timer_set)
    ] + [
        t for t in record.get('activeTimersBeforeStop', [])
        if t not in target_timers and t in extra_timer_set and t not in retired_source_units
    ]
    start_units = [*start_services, *timers_to_restart]
    start_and_verify_target_units(root, systemctl, start_units)

    activated = bool(start_units)
    next_deployment['servicesActivated'] = activated
    write_deployment_manifest(root, next_deployment)
    record['phase'] = 'services_activated'
    record['restartedServices'] = start_services
    record['restartedTimers'] = timers_to_restart
    record['servicesActivated'] = activated
    write_rollback_record(manifest_path, record)
    return start_services, timers_to_restart


def run_abort(root: Path, deployment: dict, args: argparse.Namespace) -> None:
    """Abort an abortable execute rollback, restoring source units only when this rollback took host ownership."""
    rollback_id = str(args.rollback_id)
    existing = load_existing_rollback_record(root, rollback_id, deployment, None, 'execute')
    if existing is None:
        raise ValueError('Rollback manifest does not exist')
    manifest_path, record = existing
    if record['phase'] == 'aborted':
        print(json.dumps({'status': 'already_aborted', 'rollbackId': rollback_id, 'manifest': str(manifest_path)}))
        return
    if not PHASE_META[record['phase']]['abortable']:
        raise ValueError(f'Cannot abort rollback after cutover started (phase={record["phase"]})')
    operator_release, operator_node = operator_paths(root, record['fromCommit'], record['sourceNodeSha256'])
    start_units = [*reversed(record.get('activeServicesBeforeStop', [])), *record.get('activeTimersBeforeStop', [])]
    resumed_from_abort_restarted = (record['phase'] == 'abort_restarted')
    if record['phase'] == 'prepared':
        active_owner = _read_owner_marker(root, ACTIVE_REL, 'Rollback ownership marker')
        inhibit_owner = _read_owner_marker(root, INHIBIT_REL, 'Rollback inhibit marker')
        if (active_owner is not None and active_owner != rollback_id) or (inhibit_owner is not None and inhibit_owner != rollback_id):
            raise ValueError('Cannot abort while another rollback owns host markers')
        current_hold = hold_state(operator_node, operator_release, args.operator_module, record)
        if active_owner is None and inhibit_owner is None and current_hold != 'ours':
            # Preflight failed before this rollback reserved host ownership,
            # acquired a hold, or stopped any service; never replay stale starts.
            record['restartedUnits'] = []
            record['phase'] = 'aborted'
            write_rollback_record(manifest_path, record)
            print(json.dumps({
                'status': 'aborted',
                'rollbackId': rollback_id,
                'manifest': str(manifest_path),
                'restartedUnits': [],
            }))
            return
        if current_hold == 'foreign':
            raise ValueError('Cannot abort while another maintenance hold owns the installation')
        release_startup_inhibit(root, args.systemctl, manifest_path, record, rollback_id)
        start_and_verify_units(args.systemctl, start_units)
        record['phase'] = 'abort_restarted'
        record['restartedUnits'] = start_units
        write_rollback_record(manifest_path, record)
    reconcile_hold_release(
        operator_node, operator_release, args.operator_module, record,
        before_release=(lambda: (
            release_startup_inhibit(root, args.systemctl, manifest_path, record, rollback_id),
            start_and_verify_units(args.systemctl, record.get('restartedUnits', start_units)),
        )) if resumed_from_abort_restarted else None,
    )
    release_startup_inhibit(root, args.systemctl, manifest_path, record, rollback_id)
    clear_rollback_active(root, rollback_id)
    record['phase'] = 'aborted'
    write_rollback_record(manifest_path, record)
    print(json.dumps({
        'status': 'aborted',
        'rollbackId': rollback_id,
        'manifest': str(manifest_path),
        'restartedUnits': record.get('restartedUnits', start_units),
    }))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    for name in ('check', 'stage', 'execute', 'abort', 'attest-runtime'):
        cmd = sub.add_parser(name)
        cmd.add_argument('--root', required=True, type=Path)
        if name != 'abort':
            cmd.add_argument('--target-commit', required=True)
        if name in ('check', 'stage', 'execute'):
            cmd.add_argument('--expected-instance-id', type=uuid.UUID, default=None, help='Optional expected active recovery_control.instance_id')
            cmd.add_argument('--expected-system-identifier', default=None, help='Optional expected PostgreSQL system_identifier')
        if name == 'attest-runtime':
            cmd.add_argument('--tools', required=True, type=Path, help='Verified install-tools.py prefix containing .pin.json tool trees')
        if name in ('check', 'stage'):
            cmd.add_argument('--applied-schemas', help='Comma-separated applied SQL schema versions (offline/staged checks only)')
            cmd.add_argument('--operator-module', type=Path, help='Operator recovery module for live installation-bound schema inspection')
            cmd.add_argument('--database-url-file', type=Path, help='Owner-only file containing the PostgreSQL connection string for live schema inspection')
            cmd.add_argument('--psql', type=Path, default=Path('/usr/bin/psql'))
        if name in ('stage', 'execute'):
            cmd.add_argument('--rollback-id', type=uuid.UUID, default=None)
        if name == 'abort':
            cmd.add_argument('--rollback-id', required=True, type=uuid.UUID)
        if name in ('execute', 'abort'):
            cmd.add_argument('--operator-module', required=True, type=Path)
            cmd.add_argument('--systemctl', type=Path, default=Path('/usr/bin/systemctl'))
            cmd.add_argument('--apparmor-parser', type=Path, default=Path('/usr/sbin/apparmor_parser'))
            cmd.add_argument('--test-root-override', action='store_true', help=argparse.SUPPRESS)
        if name == 'execute':
            cmd.add_argument('--units', help='Optional superset of authoritative inventory units to stop')
    args = parser.parse_args()
    if args.command != 'abort' and not re.fullmatch(r'[a-f0-9]{40}', args.target_commit):
        parser.error('--target-commit must be a full 40-hex commit SHA')
    root = args.root.absolute()
    if root.resolve() != root or root.stat().st_uid != os.geteuid() or (root.stat().st_mode & 0o022):
        raise SystemExit(json.dumps({'status': 'refused', 'reason': 'unprotected_root'}))
    if args.command == 'stage' and root == Path('/'):
        raise RollbackRefused({'status': 'refused', 'reason': 'stage_requires_offline_root'})
    if args.command in ('execute', 'abort') and root != Path('/'):
        systemctl_dir = args.systemctl.resolve().parent
        apparmor_dir = args.apparmor_parser.resolve().parent
        if not args.test_root_override or systemctl_dir in SYSTEM_BIN_DIRS or apparmor_dir in SYSTEM_BIN_DIRS:
            raise RollbackRefused({'status': 'refused', 'reason': 'execute_requires_host_root'})

    lock_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        deployment = read_deployment_manifest(root)
        from_commit = deployment['applicationCommit']
        current_release = root / deployment['release'].lstrip('/')

        if args.command == 'abort':
            run_abort(root, deployment, args)
            return

        target_release_abs, target_runtime_abs = release_paths(args.target_commit)
        target_release = root / target_release_abs.relative_to('/')
        target_runtime = root / target_runtime_abs.relative_to('/')
        if args.command == 'attest-runtime':
            marker = attest_legacy_runtime(target_release, target_runtime, args.target_commit, args.tools.resolve())
            print(json.dumps({'status': 'attested', 'targetCommit': args.target_commit, 'binaries': len(marker.get('binaries', {}))}))
            return
        # Verify release tree first so schema/Temporal incompatibility always
        # exits 2 even when targeting a pre-branch runtime lacking .runtime.json.
        verify_release_tree(target_release, args.target_commit)

        expected_instance_id = str(args.expected_instance_id) if args.expected_instance_id else None
        expected_system_identifier = args.expected_system_identifier or default_local_system_identifier(root, deployment['installationId'])

        if args.command in ('check', 'stage'):
            if args.applied_schemas is not None:
                if root == Path('/'):
                    raise ValueError('--applied-schemas is only permitted for offline/staged roots; live check requires --operator-module, --database-url-file, or BIRBCREW_DATABASE_URL')
                applied = [int(item.strip()) for item in args.applied_schemas.split(',') if item.strip()]
            elif args.operator_module is not None:
                operator_release, operator_node = operator_paths(root, from_commit, deployment['tools'].get('node'))
                applied, _, _ = query_applied_schemas_operator(
                    operator_node, operator_release, args.operator_module, deployment['installationId'],
                    expected_instance_id=expected_instance_id,
                    expected_system_identifier=expected_system_identifier,
                )
            else:
                db_url = read_private_database_url(args.database_url_file) if args.database_url_file is not None else os.environ.get('BIRBCREW_DATABASE_URL')
                if not db_url:
                    raise ValueError('Live check/stage requires --operator-module, --database-url-file, BIRBCREW_DATABASE_URL, or --applied-schemas')
                psql_payload = query_applied_schemas_psql(args.psql, db_url)
                applied, _, _ = parse_verified_schema_versions(
                    psql_payload, deployment['installationId'],
                    expected_instance_id=expected_instance_id,
                    expected_system_identifier=expected_system_identifier,
                )
            verify_release_tree(current_release, from_commit)
            compat = check_compatibility(current_release, target_release, applied)
            if not compat['compatible']:
                raise RollbackRefused({'status': 'refused', 'fromCommit': from_commit, 'toCommit': args.target_commit, **compat})
            verify_runtime_binaries(target_release, target_runtime, args.target_commit)
            if args.command == 'check':
                print(json.dumps({'status': 'compatible', 'fromCommit': from_commit, 'toCommit': args.target_commit, **compat}))
                return
            assert_no_active_rollback(root, 'Cannot stage another release while an execute rollback is active; finish or abort it first')
            rollback_id = str(args.rollback_id or uuid.uuid4())
            existing = load_existing_rollback_record(root, rollback_id, deployment, args.target_commit, 'stage')
            if existing is None:
                manifest_path, stage_record = create_stage_record(root, rollback_id, deployment, args.target_commit, compat)
            else:
                manifest_path, stage_record = existing
            source_managed = deployment.get('managedFiles', {})
            planned, next_deployment, _ = render_target_plan(root, deployment, args.target_commit, target_release, target_runtime, source_managed)
            orphan_candidates = preflight_cutover_paths(root, planned, next_deployment, source_managed)
            removed = switch_staged_units(root, planned, next_deployment, orphan_candidates)
            print(json.dumps({'status': 'staged', 'rollbackId': rollback_id, 'manifest': str(manifest_path),
                'fromCommit': stage_record['fromCommit'], 'toCommit': stage_record['toCommit'],
                'removedOrphans': removed, 'servicesActivated': False}))
            return

        if root == Path('/') and expected_system_identifier is None and expected_instance_id is None:
            raise ValueError('Live rollback execute requires a host cluster binding (/etc/crew/backup-capture.json systemIdentifier, --expected-system-identifier, or --expected-instance-id)')

        rollback_id = str(args.rollback_id or uuid.uuid4())
        existing = load_existing_rollback_record(root, rollback_id, deployment, args.target_commit, 'execute')
        if existing is not None:
            manifest_path, record = existing
            if expected_instance_id is not None and record.get('instanceId') is not None and record.get('instanceId') != expected_instance_id:
                raise ValueError(f'Explicit --expected-instance-id ({expected_instance_id}) conflicts with saved rollback instance ({record.get("instanceId")})')
            if expected_system_identifier is not None and record.get('systemIdentifier') is not None and record.get('systemIdentifier') != expected_system_identifier:
                raise ValueError(f'Explicit expected systemIdentifier ({expected_system_identifier}) conflicts with saved rollback cluster ({record.get("systemIdentifier")})')
            original_from_commit = record['fromCommit']
            operator_release, operator_node = operator_paths(root, original_from_commit, record['sourceNodeSha256'])
        else:
            original_from_commit = from_commit
            operator_release, operator_node = operator_paths(root, original_from_commit, deployment['tools'].get('node'))
            applied, observed_instance_id, observed_system_id = query_applied_schemas_operator(
                operator_node, operator_release, args.operator_module, deployment['installationId'],
                expected_instance_id=expected_instance_id,
                expected_system_identifier=expected_system_identifier,
            )
            compat = check_compatibility(operator_release, target_release, applied)
            if not compat['compatible']:
                raise RollbackRefused({'status': 'refused', 'fromCommit': original_from_commit, 'toCommit': args.target_commit, **compat})
            verify_runtime_binaries(target_release, target_runtime, args.target_commit)
            source_inventory = installed_inventory(deployment, root=root)
            required_services, source_timers, non_restartable = inventory_services_and_timers(source_inventory, deployment['managedFiles'])
            if args.units:
                requested = [u.strip() for u in args.units.split(',') if u.strip()]
                for unit in requested:
                    if not re.fullmatch(r'[A-Za-z0-9@._-]+\.(?:service|timer)', unit):
                        raise ValueError(f'Invalid systemd unit name in --units: {unit}')
                missing = [u for u in required_services if u not in requested]
                if missing:
                    raise ValueError(f'Requested --units omits required inventory writers: {", ".join(missing)}')
                stop_services = [u for u in requested if not u.endswith('.timer')]
                explicit_extra_units = [u for u in stop_services if u not in required_services]
                explicit_extra_timers = [u for u in requested if u.endswith('.timer') and u not in source_timers]
            else:
                stop_services = required_services
                explicit_extra_units = []
                explicit_extra_timers = []
            extra_companion_timers = list(explicit_extra_timers)
            for unit in explicit_extra_units:
                timer = companion_timer(unit)
                if timer and timer not in source_timers and timer not in extra_companion_timers:
                    extra_companion_timers.append(timer)
            all_tracked_timers = [*source_timers, *extra_companion_timers]
            # Resolve every loaded tracked timer (including inferred companion
            # timers) to its triggered service so a timer targeting a differently
            # named service cannot leave an active writer running during cutover,
            # and mark timer-triggered extra services non-restartable so oneshots
            # are never spuriously started synchronously during cutover/abort.
            for timer in all_tracked_timers:
                timer_props = show_unit_properties(args.systemctl, timer, 'LoadState', 'Unit')
                if timer_props.get('LoadState') == 'not-found':
                    continue
                triggered = timer_props.get('Unit', '') or f'{timer[:-6]}.service'
                if re.fullmatch(r'[A-Za-z0-9@._-]+\.service', triggered):
                    if triggered not in stop_services:
                        stop_services.append(triggered)
                    if triggered not in required_services:
                        if triggered not in explicit_extra_units:
                            explicit_extra_units.append(triggered)
                        non_restartable.add(triggered)
            active_services_now, active_timers_now = snapshot_active_units(
                args.systemctl, stop_services, non_restartable, all_tracked_timers,
            )
            manifest_path, record = create_execute_record(
                root, rollback_id, deployment, args.target_commit, compat,
                stop_services=stop_services, non_restartable=non_restartable, extra_units=explicit_extra_units, source_timers=source_timers,
                extra_timers=extra_companion_timers, active_services=active_services_now, active_timers=active_timers_now,
                instance_id=observed_instance_id, system_identifier=observed_system_id,
            )

        hold_id = record['maintenanceHoldId']
        if record['phase'] == 'completed':
            print(json.dumps({
                'status': 'already_rolled_back',
                'rollbackId': rollback_id,
                'manifest': str(manifest_path),
                'fromCommit': original_from_commit,
                'toCommit': deployment['applicationCommit'],
                'maintenanceHoldId': hold_id,
                'removedOrphans': [],
                'restartedServices': [],
                'restartedTimers': [],
                'servicesActivated': bool(deployment.get('servicesActivated', False)),
                'runtimeQualified': bool(deployment.get('runtimeQualified', False)),
            }))
            return
        step = PHASE_META[record['phase']]['execute_step']
        if step is None:
            raise ValueError('Cannot execute an aborting or aborted rollback ID; finish abort or choose a fresh --rollback-id')

        removed: list[str] = []
        start_services: list[str] = []
        timers_to_restart: list[str] = []
        resumed_from_activated = (step == 'finalize')
        try:
            if step == 'cutover':
                verify_runtime_binaries(target_release, target_runtime, args.target_commit)
                source_managed = record['sourceManagedFiles']
                planned, next_deployment, target_inventory = render_target_plan(
                    root, deployment, args.target_commit, target_release, target_runtime, source_managed,
                )
                # Run read-only path and orphan-drift preflight ONCE BEFORE stopping
                # writers or advancing phase out of `prepared`.
                orphan_candidates = preflight_cutover_paths(root, planned, next_deployment, source_managed)
                # While still unowned in `prepared` (e.g. retrying after an earlier
                # preflight refusal), refresh the active-unit snapshot right before
                # stopping writers so services started in the meantime are preserved.
                if record['phase'] == 'prepared' and _read_owner_marker(root, ACTIVE_REL, 'Rollback ownership marker') is None:
                    refreshed_services, refreshed_timers = snapshot_active_units(
                        args.systemctl,
                        record['sourceStopServices'],
                        set(record.get('sourceNonRestartable', [])),
                        [*record['sourceTimers'], *record.get('extraTimers', [])],
                    )
                    if (refreshed_services != record.get('activeServicesBeforeStop')
                            or refreshed_timers != record.get('activeTimersBeforeStop')):
                        record['activeServicesBeforeStop'] = refreshed_services
                        record['activeTimersBeforeStop'] = refreshed_timers
                        write_rollback_record(manifest_path, record)
                extra_target_units: list[str] = []
                if record['phase'] == 'cutover_started':
                    t_svcs, t_timers, _ = inventory_services_and_timers(target_inventory, next_deployment['managedFiles'])
                    extra_target_units = [*t_timers, *t_svcs]
                stop_and_verify_writers(
                    root, args.systemctl, operator_node, operator_release, args.operator_module,
                    target_release, rollback_id, hold_id, manifest_path, record,
                    extra_units=extra_target_units,
                )
                if record['phase'] == 'prepared':
                    record['phase'] = 'cutover_started'
                    write_rollback_record(manifest_path, record)

                removed = switch_staged_units(root, planned, next_deployment, orphan_candidates)
                record['phase'] = 'cutover_published'
                write_rollback_record(manifest_path, record)
                start_services, timers_to_restart = activate_target(
                    root, args.systemctl, args.apparmor_parser, operator_node, operator_release,
                    args.operator_module, manifest_path, record, rollback_id, next_deployment, target_inventory,
                )
            elif step == 'activate':
                next_deployment = deployment
                verify_runtime_binaries(target_release, target_runtime, args.target_commit, expected_tools=next_deployment['tools'])
                verify_published_managed_files(root, next_deployment, args.target_commit, target_release, target_runtime, record['sourceManagedFiles'])
                target_inventory = installed_inventory(next_deployment, root=root)
                start_services, timers_to_restart = activate_target(
                    root, args.systemctl, args.apparmor_parser, operator_node, operator_release,
                    args.operator_module, manifest_path, record, rollback_id, next_deployment, target_inventory,
                )
            else:
                next_deployment = deployment

            # When resuming from a persisted `services_activated` checkpoint while
            # this rollback STILL owns the maintenance hold (e.g. after a reboot
            # before hold release), reconcile the recorded restart set before
            # releasing the hold so disabled-at-boot services are guaranteed active.
            # On a clean first run that just verified startup in activate_target,
            # skip redundant systemctl starts and release the hold directly.
            reconcile_hold_release(
                operator_node, operator_release, args.operator_module, record,
                before_release=(lambda: (
                    release_startup_inhibit(root, args.systemctl, manifest_path, record, rollback_id),
                    start_and_verify_target_units(root, args.systemctl, [*record.get('restartedServices', []), *record.get('restartedTimers', [])]),
                )) if resumed_from_activated else None,
            )
            clear_rollback_active(root, rollback_id)
            record['phase'] = 'completed'
            write_rollback_record(manifest_path, record)
            print(json.dumps({
                'status': 'rolled_back',
                'rollbackId': rollback_id,
                'manifest': str(manifest_path),
                'fromCommit': original_from_commit,
                'toCommit': next_deployment['applicationCommit'],
                'maintenanceHoldId': hold_id,
                'removedOrphans': removed,
                'restartedServices': record.get('restartedServices', start_services),
                'restartedTimers': record.get('restartedTimers', timers_to_restart),
                'servicesActivated': bool(record.get('servicesActivated', False)),
                'runtimeQualified': bool(next_deployment.get('runtimeQualified', False)),
            }))
        except RollbackRefused:
            raise
        except Exception as exc:
            raise RollbackExecutionError(str(exc), rollback_id=rollback_id, hold_id=hold_id, manifest=str(manifest_path)) from exc
    finally:
        os.close(lock_fd)


if __name__ == '__main__':
    try:
        main()
    except RollbackRefused as refused:
        print(json.dumps(refused.payload))
        sys.exit(2)
    except RollbackExecutionError as error:
        print(json.dumps({
            'status': 'failed',
            'rollbackId': error.rollback_id,
            'maintenanceHoldId': error.hold_id,
            'manifest': error.manifest,
            'message': str(error)[:256],
        }), file=sys.stderr)
        sys.exit(1)
    except Exception as error:
        print(json.dumps({'status': 'failed', 'message': str(error)[:256]}), file=sys.stderr)
        sys.exit(1)
