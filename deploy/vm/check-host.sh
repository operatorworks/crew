#!/usr/bin/env bash
# Non-destructive Crew reference VM host verification.
# Proves kernel confinement prerequisites, dedicated accounts, rootless Docker,
# loopback-only internal bindings, Caddy TLS/route allowlist, and file ownership.
set -Eeuo pipefail

ROOT="${CREW_CHECK_ROOT:-/}"
MODE="${1:---live}"
if [[ "$#" -gt 1 || ( "$MODE" != "--live" && "$MODE" != "--staged" ) ]]; then
  echo '{"ok":false,"error":"Usage: check-host.sh [--live|--staged]"}' >&2
  exit 2
fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

exec /usr/bin/python3 - "$ROOT" "$MODE" "$SCRIPT_DIR" <<'PY'
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys

root = Path(sys.argv[1]).resolve()
mode = sys.argv[2]
script_dir = Path(sys.argv[3]).resolve()
checks = {}
failures = []

def record(name, ok, detail=None):
    checks[name] = {'ok': bool(ok), **({'detail': detail} if detail is not None else {})}
    if not ok:
        failures.append(name)

# 1. Deployment manifest schema validation and secret-free public files
deployment_path = root / 'var/lib/crew/deployment.json'
deployment = None
if deployment_path.is_file() and not deployment_path.is_symlink():
    try:
        parsed = json.loads(deployment_path.read_text())
        valid = (
            isinstance(parsed, dict)
            and parsed.get('version') == 1
            and isinstance(parsed.get('installationId'), str) and len(parsed['installationId']) >= 32
            and isinstance(parsed.get('hostname'), str) and '.' in parsed['hostname']
            and isinstance(parsed.get('applicationCommit'), str) and bool(re.fullmatch(r'[a-f0-9]{40}', parsed['applicationCommit']))
            and isinstance(parsed.get('release'), str) and parsed['release'].startswith('/opt/crew/releases/')
            and isinstance(parsed.get('runtime'), str) and parsed['runtime'].startswith('/opt/crew/runtime/')
            and isinstance(parsed.get('managedFiles'), dict) and len(parsed['managedFiles']) > 0
        )
        if valid:
            deployment = parsed
            record('deployment_manifest', True, {'commit': deployment['applicationCommit'], 'installationId': deployment['installationId']})
        else:
            record('deployment_manifest', False, 'invalid_schema')
    except Exception:
        record('deployment_manifest', False, 'unreadable')
else:
    record('deployment_manifest', False, 'missing')

# 2. Kernel Landlock, cgroup v2, and AppArmor
lsm_path = Path('/sys/kernel/security/lsm')
lsm = lsm_path.read_text().strip() if lsm_path.is_file() else ''
record('kernel_landlock', 'landlock' in lsm.split(','), {'lsm': lsm})
cgroup_controllers = Path('/sys/fs/cgroup/cgroup.controllers')
record('kernel_cgroup_v2', cgroup_controllers.is_file())
apparmor_enabled = Path('/sys/module/apparmor/parameters/enabled')
record('kernel_apparmor', apparmor_enabled.is_file() and apparmor_enabled.read_text().strip() == 'Y')

# 3. Managed Caddyfile checks (/v1/* allowlist, respond 404 fallback, admin off, SSE flush_interval -1, digest match)
caddyfile = root / 'etc/crew/public/Caddyfile'
if caddyfile.is_file() and not caddyfile.is_symlink():
    raw_text = caddyfile.read_text()
    non_comment = '\n'.join(line for line in raw_text.splitlines() if not line.lstrip().startswith('#'))
    structural_ok = (
        'admin off' in non_comment
        and 'handle /v1/*' in non_comment
        and 'reverse_proxy 127.0.0.1:8080' in non_comment
        and 'flush_interval -1' in non_comment
        and 'respond 404' in non_comment
    )
    expected_caddy = deployment.get('managedFiles', {}).get('etc/crew/public/Caddyfile') if deployment else None
    digest_ok = True
    if expected_caddy:
        digest_ok = hashlib.file_digest(caddyfile.open('rb'), 'sha256').hexdigest() == expected_caddy
    record('caddy_config_allowlist_and_sse', structural_ok and digest_ok,
           {'structural': structural_ok, 'digestMatched': digest_ok})
else:
    record('caddy_config_allowlist_and_sse', False, 'missing')

# 4. Managed /usr/bin/gh digest verification (always recorded even if deployment is invalid)
gh_path = root / 'usr/bin/gh'
expected_gh = deployment.get('managedFiles', {}).get('usr/bin/gh') if deployment else None
if gh_path.is_file() and not gh_path.is_symlink() and expected_gh:
    actual_gh = hashlib.file_digest(gh_path.open('rb'), 'sha256').hexdigest()
    record('pinned_gh_binary', actual_gh == expected_gh)
else:
    record('pinned_gh_binary', False)

# 5. Live host checks (skipped in --staged mode)
if mode == '--live':
    acct = subprocess.run(['/usr/bin/python3', str(script_dir / 'accounts.py'), '--root', str(root)], capture_output=True, text=True)
    record('dedicated_accounts', acct.returncode == 0)

    # Check rootless Docker under UID 2001 and worker socket denial under UID 2002
    sock = Path('/run/user/2001/docker.sock')
    if sock.exists():
        st = sock.stat()
        record('rootless_docker_socket', stat.S_ISSOCK(st.st_mode) and st.st_uid == 2001 and (st.st_mode & 0o007) == 0)
        worker_denied = subprocess.run(
            ['/usr/sbin/runuser', '--user', 'crew-worker', '--', '/usr/bin/python3', '-c',
             'import socket,sys\ns=socket.socket(socket.AF_UNIX)\ntry:\n s.connect("/run/user/2001/docker.sock");sys.exit(2)\nexcept PermissionError:\n sys.exit(0)'],
            capture_output=True, text=True, timeout=15,
        )
        record('worker_denied_docker_socket', worker_denied.returncode == 0)
        info = subprocess.run(
            ['/usr/sbin/runuser', '--user', 'crew-execution', '--', deployment['runtime'] + '/docker',
             '-H', 'unix:///run/user/2001/docker.sock', 'info', '--format', '{{json .}}'],
            capture_output=True, text=True, timeout=30,
        ) if deployment else None
        if info and info.returncode == 0:
            parsed = json.loads(info.stdout)
            sec = parsed.get('SecurityOptions', [])
            record('rootless_docker_cgroup_and_rootless',
                   any('rootless' in s for s in sec) and parsed.get('CgroupDriver') == 'systemd' and str(parsed.get('CgroupVersion')) == '2',
                   {'cgroupDriver': parsed.get('CgroupDriver'), 'cgroupVersion': parsed.get('CgroupVersion')})
        else:
            record('rootless_docker_cgroup_and_rootless', False, 'docker_info_failed')
    else:
        record('rootless_docker_socket', False, 'socket_missing')
        record('worker_denied_docker_socket', False, 'socket_missing')
        record('rootless_docker_cgroup_and_rootless', False, 'socket_missing')

    # Verify PostgreSQL (5432), Temporal (7233), and Gateway (8080) are NOT bound on wildcard/public interfaces
    ss = subprocess.run(['/usr/bin/ss', '-H', '-lnt'], capture_output=True, text=True, timeout=15)
    if ss.returncode == 0:
        public_exposed = []
        for line in ss.stdout.splitlines():
            parts = line.split()
            if len(parts) < 4:
                continue
            local = parts[3]
            for port in ('5432', '7233', '8080'):
                if local.endswith(':' + port):
                    host = local[:-(len(port) + 1)]
                    if host not in {'127.0.0.1', '[::1]', '::1'}:
                        public_exposed.append(local)
        record('internal_ports_loopback_only', len(public_exposed) == 0, {'exposed': public_exposed})
    else:
        record('internal_ports_loopback_only', False, 'ss_unavailable')

    # Recursively verify /etc/crew private file ownership and modes (excluding /etc/crew/public)
    etc_crew = root / 'etc/crew'
    bad_files = []
    try:
        worker_uid = pwd.getpwnam('crew-worker').pw_uid
    except KeyError:
        worker_uid = None
    try:
        exec_gid = grp.getgrnam('crew-execution').gr_gid
    except KeyError:
        exec_gid = None
    if etc_crew.is_dir():
        for dirpath, dirnames, filenames in os.walk(etc_crew, followlinks=False):
            current_dir = Path(dirpath)
            if current_dir == etc_crew:
                dirnames[:] = [d for d in dirnames if d != 'public']
            for name in [*dirnames, *filenames]:
                entry = current_dir / name
                rel = entry.relative_to(etc_crew).as_posix()
                st = entry.lstat()
                if stat.S_ISLNK(st.st_mode):
                    bad_files.append(f'{rel}:symlink')
                    continue
                if st.st_mode & 0o007:
                    bad_files.append(f'{rel}:world')
                    continue
                in_worker_dir = rel == 'worker' or rel.startswith('worker/')
                allowed_uid = (st.st_uid == 0) or (in_worker_dir and worker_uid is not None and st.st_uid == worker_uid)
                if not allowed_uid:
                    bad_files.append(f'{rel}:owner')
                    continue
                if stat.S_ISREG(st.st_mode) and (st.st_mode & 0o070):
                    # Only root:crew-execution mode 0640 runtime config is allowed group read.
                    if not (st.st_uid == 0 and exec_gid is not None and st.st_gid == exec_gid and (st.st_mode & 0o777) == 0o640 and rel == 'runtime.json'):
                        bad_files.append(f'{rel}:group')
    record('private_config_permissions', len(bad_files) == 0, {'violations': bad_files})

    # Verify systemd cgroup delegation on user@2001.service
    deleg = subprocess.run(['/usr/bin/systemctl', 'show', 'user@2001.service', '--property=DelegateControllers', '--value'],
                           capture_output=True, text=True, timeout=15)
    controllers = set(deleg.stdout.split()) if deleg.returncode == 0 else set()
    record('execution_cgroup_delegation', {'cpu', 'memory', 'pids'}.issubset(controllers), {'controllers': sorted(controllers)})

output = {'ok': len(failures) == 0, 'mode': mode, 'failures': failures, 'checks': checks}
print(json.dumps(output, sort_keys=True))
sys.exit(0 if output['ok'] else 1)
PY
