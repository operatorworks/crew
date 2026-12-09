#!/usr/bin/env python3
"""Non-destructive Crew reference VM host verification."""
import grp
import hashlib
import http.client
import json
import os
from pathlib import Path
import pwd
import ssl
import stat
import subprocess
import sys

sys.dont_write_bytecode = True
SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from release_layout import render_caddyfile, validate_deployment_manifest


def main() -> None:
    if len(sys.argv) > 2 or (len(sys.argv) == 2 and sys.argv[1] not in {'--live', '--staged'}):
        print('{"ok":false,"error":"Usage: check-host.sh [--live|--staged]"}', file=sys.stderr)
        sys.exit(2)
    mode = sys.argv[1] if len(sys.argv) == 2 else '--live'
    root = Path(os.environ.get('CREW_CHECK_ROOT', '/')).resolve()

    checks = {}
    failures = []

    def record(name, ok, detail=None):
        checks[name] = {'ok': bool(ok), **({'detail': detail} if detail is not None else {})}
        if not ok:
            failures.append(name)

    # 1. Deployment manifest schema + commit/release/runtime agreement via shared validator
    deployment_path = root / 'var/lib/crew/deployment.json'
    deployment = None
    if deployment_path.is_file() and not deployment_path.is_symlink():
        try:
            deployment = validate_deployment_manifest(json.loads(deployment_path.read_text()))
            record('deployment_manifest', True, {'commit': deployment['applicationCommit'], 'installationId': deployment['installationId']})
        except Exception:
            record('deployment_manifest', False, 'invalid_schema')
    else:
        record('deployment_manifest', False, 'missing')

    # 2. Managed Caddyfile check: require exact recorded manifest digest, exact match to render_caddyfile(hostname),
    #    and in --live mode confirm crew-caddy.service is active and rejects non-/v1/* routes with 404.
    caddyfile = root / 'etc/crew/public/Caddyfile'
    expected_caddy_digest = deployment.get('managedFiles', {}).get('etc/crew/public/Caddyfile') if deployment else None
    if caddyfile.is_file() and not caddyfile.is_symlink() and deployment and isinstance(expected_caddy_digest, str):
        actual_bytes = caddyfile.read_bytes()
        actual_digest = hashlib.sha256(actual_bytes).hexdigest()
        expected_bytes = render_caddyfile(deployment['hostname'])
        digest_ok = (actual_digest == expected_caddy_digest)
        rendered_ok = (actual_bytes == expected_bytes)
        service_active = True
        live_404_ok = True
        if mode == '--live':
            service_active = subprocess.run(['/usr/bin/systemctl', 'is-active', '--quiet', 'crew-caddy.service'], timeout=15).returncode == 0
            live_404_ok = False
            if service_active:
                try:
                    ctx = ssl.create_default_context()
                    ctx.check_hostname = False
                    ctx.verify_mode = ssl.CERT_NONE
                    conn = http.client.HTTPSConnection('127.0.0.1', 443, timeout=5, context=ctx)
                    # Override SNI via server_hostname so Caddy selects the hostname vhost on loopback.
                    import socket
                    raw_sock = socket.create_connection(('127.0.0.1', 443), timeout=5)
                    conn.sock = ctx.wrap_socket(raw_sock, server_hostname=deployment['hostname'])
                    conn.request('GET', '/', headers={'Host': deployment['hostname']})
                    resp = conn.getresponse()
                    resp.read(64)
                    live_404_ok = (resp.status == 404)
                    conn.close()
                except Exception:
                    live_404_ok = False
        record('caddy_config_allowlist_and_sse', digest_ok and rendered_ok and service_active and live_404_ok,
               {'renderedMatched': rendered_ok, 'digestMatched': digest_ok,
                **({'serviceActive': service_active, 'nonV1Route404': live_404_ok} if mode == '--live' else {})})
    else:
        record('caddy_config_allowlist_and_sse', False, 'missing_or_unrecorded')

    # 3. Managed /usr/bin/gh digest verification (always recorded even if deployment is invalid)
    gh_path = root / 'usr/bin/gh'
    expected_gh = deployment.get('managedFiles', {}).get('usr/bin/gh') if deployment else None
    if gh_path.is_file() and not gh_path.is_symlink() and expected_gh:
        with gh_path.open('rb') as stream:
            actual_gh = hashlib.file_digest(stream, 'sha256').hexdigest()
        record('pinned_gh_binary', actual_gh == expected_gh)
    else:
        record('pinned_gh_binary', False)

    # 4. Live host checks (skipped in --staged mode so offline root checks are kernel-independent)
    if mode == '--live':
        lsm_path = Path('/sys/kernel/security/lsm')
        lsm = lsm_path.read_text().strip() if lsm_path.is_file() else ''
        record('kernel_landlock', 'landlock' in lsm.split(','), {'lsm': lsm})
        cgroup_controllers = Path('/sys/fs/cgroup/cgroup.controllers')
        record('kernel_cgroup_v2', cgroup_controllers.is_file())
        apparmor_enabled = Path('/sys/module/apparmor/parameters/enabled')
        record('kernel_apparmor', apparmor_enabled.is_file() and apparmor_enabled.read_text().strip() == 'Y')
        acct = subprocess.run(['/usr/bin/python3', '-I', str(SCRIPT_DIR / 'accounts.py'), '--root', str(root)], capture_output=True, text=True)
        record('dedicated_accounts', acct.returncode == 0)

        # Check rootless Docker under UID 2001 and worker socket denial under UID 2002
        sock = Path('/run/user/2001/docker.sock')
        if sock.exists():
            st = sock.stat()
            record('rootless_docker_socket', stat.S_ISSOCK(st.st_mode) and st.st_uid == 2001 and (st.st_mode & 0o007) == 0)
            worker_denied = subprocess.run(
                ['/usr/sbin/runuser', '--user', 'crew-worker', '--', '/usr/bin/python3', '-I', '-c',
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

        # Recursively verify /etc/crew and private file ownership and modes (excluding /etc/crew/public)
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
        if etc_crew.is_symlink():
            bad_files.append('.:symlink')
        elif etc_crew.is_dir():
            root_st = etc_crew.lstat()
            if root_st.st_uid != 0:
                bad_files.append('.:owner')
            if root_st.st_mode & 0o022:
                bad_files.append('.:writable')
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
                    if stat.S_ISDIR(st.st_mode) and (st.st_mode & 0o022):
                        bad_files.append(f'{rel}:dir_writable')
                        continue
                    if stat.S_ISREG(st.st_mode) and (st.st_mode & 0o070):
                        if not (st.st_uid == 0 and exec_gid is not None and st.st_gid == exec_gid and (st.st_mode & 0o777) == 0o640 and rel == 'runtime.json'):
                            bad_files.append(f'{rel}:group')
        else:
            bad_files.append('.:missing')
        record('private_config_permissions', len(bad_files) == 0, {'violations': bad_files})

        # Verify systemd cgroup delegation on user@2001.service
        deleg = subprocess.run(['/usr/bin/systemctl', 'show', 'user@2001.service', '--property=DelegateControllers', '--value'],
                               capture_output=True, text=True, timeout=15)
        controllers = set(deleg.stdout.split()) if deleg.returncode == 0 else set()
        record('execution_cgroup_delegation', {'cpu', 'memory', 'pids'}.issubset(controllers), {'controllers': sorted(controllers)})

    output = {'ok': len(failures) == 0, 'mode': mode, 'failures': failures, 'checks': checks}
    print(json.dumps(output, sort_keys=True))
    sys.exit(0 if output['ok'] else 1)


if __name__ == '__main__':
    main()
