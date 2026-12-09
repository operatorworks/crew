#!/usr/bin/env python3
"""Non-destructive Crew reference VM host verification."""
import grp
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import pwd
import socket
import ssl
import stat
import subprocess
import sys

sys.dont_write_bytecode = True
SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from release_layout import (
    CADDY_SERVICE_UNIT,
    DELEGATED_CONTROLLERS,
    GATEWAY_PORT,
    expected_owner_uid,
    file_digest,
    read_deployment_manifest,
    render_caddyfile,
    verify_release_tree,
    verify_runtime_binaries,
)
from service_inventory import installed_inventory

PUBLIC_ALLOWED_TCP_PORTS = {'22', '80', '443'}


class LoopbackSNIHTTPSConnection(http.client.HTTPSConnection):
    """Connect to loopback Caddy (127.0.0.1:443) using the public hostname for SNI and Host."""

    def connect(self) -> None:
        raw = socket.create_connection(('127.0.0.1', self.port), self.timeout)
        self.sock = self._context.wrap_socket(raw, server_hostname=self.host)


def probe_live_caddy(hostname: str) -> dict:
    """Read-only loopback HTTPS probes distinguishing Caddy's 404 from upstream proxy and checking gateway /v1/devices."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    non_v1_caddy_404 = False
    v1_gateway_401 = False
    try:
        conn = LoopbackSNIHTTPSConnection(hostname, 443, timeout=5, context=ctx)
        try:
            conn.request('GET', '/', headers={'Host': hostname})
            resp = conn.getresponse()
            body = resp.read(64)
            server_hdr = (resp.getheader('Server') or '').lower()
            # Caddy's `respond 404` emits empty body + Server: Caddy (not an Express/JSON upstream 404).
            non_v1_caddy_404 = (resp.status == 404 and 'caddy' in server_hdr and body == b'')
        finally:
            conn.close()
        conn2 = LoopbackSNIHTTPSConnection(hostname, 443, timeout=5, context=ctx)
        try:
            conn2.request('GET', '/v1/devices', headers={'Host': hostname})
            resp2 = conn2.getresponse()
            resp2.read(256)
            v1_gateway_401 = (resp2.status == 401)
        finally:
            conn2.close()
    except Exception:
        pass
    return {'nonV1Caddy404': non_v1_caddy_404, 'v1GatewayReached401': v1_gateway_401}


def verify_manifest_on_disk(root: Path, deployment: dict) -> tuple[bool, str | dict]:
    """Verify .release.json tree, lockfileSha256, and complete runtime binary/helper integrity."""
    owner_uid = expected_owner_uid(root)
    rel_dir = root / deployment['release'].lstrip('/')
    rt_dir = root / deployment['runtime'].lstrip('/')
    lockfile = rel_dir / 'package-lock.json'
    if rel_dir.is_symlink() or not rel_dir.is_dir() or rt_dir.is_symlink() or not rt_dir.is_dir():
        return False, 'release_or_runtime_missing'
    try:
        verify_release_tree(rel_dir, deployment['applicationCommit'], owner_uid=owner_uid)
    except Exception:
        return False, 'release_tree_mismatch'
    if lockfile.is_symlink() or not lockfile.is_file() or file_digest(lockfile) != deployment['lockfileSha256']:
        return False, 'lockfile_digest_mismatch'
    try:
        verify_runtime_binaries(rel_dir, rt_dir, deployment['applicationCommit'], expected_tools=deployment['tools'], owner_uid=owner_uid)
    except Exception as exc:
        return False, str(exc)
    return True, {'commit': deployment['applicationCommit'], 'installationId': deployment['installationId']}


def main() -> None:
    if len(sys.argv) > 2 or (len(sys.argv) == 2 and sys.argv[1] not in {'--live', '--staged'}):
        print('{"ok":false,"error":"Usage: check-host.sh [--live|--staged]"}', file=sys.stderr)
        sys.exit(2)
    mode = sys.argv[1] if len(sys.argv) == 2 else '--live'
    root = Path(os.environ.get('CREW_CHECK_ROOT', '/')).resolve()
    if mode == '--live' and root != Path('/'):
        print('{"ok":false,"error":"--live requires root / (CREW_CHECK_ROOT is only permitted with --staged)"}', file=sys.stderr)
        sys.exit(2)

    checks = {}
    failures = []

    def record(name, ok, detail=None):
        checks[name] = {'ok': bool(ok), **({'detail': detail} if detail is not None else {})}
        if not ok:
            failures.append(name)

    def safe_probe(name, fn):
        try:
            ok, detail = fn()
            record(name, ok, detail)
        except Exception as exc:
            record(name, False, type(exc).__name__)

    # 1. Deployment manifest ownership/permissions, schema, and on-disk lockfile/runtime binary verification
    deployment_path = root / 'var/lib/crew/deployment.json'
    deployment = None
    manifest_verified = False
    if deployment_path.exists() or deployment_path.is_symlink():
        try:
            deployment = read_deployment_manifest(root)
            ok_disk, detail = verify_manifest_on_disk(root, deployment)
            manifest_verified = bool(ok_disk)
            record('deployment_manifest', ok_disk, detail)
        except Exception:
            record('deployment_manifest', False, 'invalid_schema_or_permissions')
    else:
        record('deployment_manifest', False, 'missing')

    # 2. On-disk managed Caddyfile check (bytes, digest, exact mode 0o644, protected parent/owner)
    caddyfile = root / 'etc/crew/public/Caddyfile'
    expected_caddy_digest = deployment.get('managedFiles', {}).get('etc/crew/public/Caddyfile') if deployment else None
    owner_uid = expected_owner_uid(root)
    if caddyfile.is_file() and not caddyfile.is_symlink() and deployment and isinstance(expected_caddy_digest, str):
        caddy_st = caddyfile.stat()
        parent_st = caddyfile.parent.lstat()
        perms_ok = (
            not caddyfile.parent.is_symlink()
            and parent_st.st_uid == owner_uid
            and (parent_st.st_mode & 0o022) == 0
            and caddy_st.st_uid == owner_uid
            and (caddy_st.st_mode & 0o7777) == 0o644
        )
        actual_bytes = caddyfile.read_bytes()
        actual_text = actual_bytes.decode('utf-8', errors='replace')
        actual_digest = hashlib.sha256(actual_bytes).hexdigest()
        expected_bytes = render_caddyfile(deployment['hostname'])
        digest_ok = (actual_digest == expected_caddy_digest)
        rendered_ok = (actual_bytes == expected_bytes)
        # Independently verify required allowlist, SSE immediate-flush, and
        # admin-off directives so a renderer regression cannot silently pass.
        active_lines = [line.strip() for line in actual_text.splitlines() if line.strip() and not line.lstrip().startswith('#')]
        directives_ok = all(
            req in active_lines
            for req in ('admin off', 'handle /v1/* {', f'reverse_proxy 127.0.0.1:{GATEWAY_PORT} {{', 'flush_interval -1', 'respond 404')
        )
        record('caddy_config_allowlist_and_sse', perms_ok and digest_ok and rendered_ok and directives_ok,
               {'renderedMatched': rendered_ok, 'digestMatched': digest_ok, 'permissionsMatched': perms_ok, 'directivesMatched': directives_ok})
    else:
        record('caddy_config_allowlist_and_sse', False, 'missing_or_unrecorded')

    # 3. Managed /usr/bin/gh digest + exact immutable mode (0o555, no special bits) + expected owner
    gh_path = root / 'usr/bin/gh'
    expected_gh = deployment.get('managedFiles', {}).get('usr/bin/gh') if deployment else None
    runtime_gh_digest = deployment.get('tools', {}).get('gh') if deployment else None
    if gh_path.is_file() and not gh_path.is_symlink() and expected_gh and runtime_gh_digest:
        gh_st = gh_path.stat()
        mode_and_owner_ok = ((gh_st.st_mode & 0o7777) == 0o555 and gh_st.st_uid == owner_uid)
        actual_gh = file_digest(gh_path)
        record('pinned_gh_binary', mode_and_owner_ok and actual_gh == expected_gh and actual_gh == runtime_gh_digest)
    else:
        record('pinned_gh_binary', False)

    # 4. Live host checks (skipped in --staged mode so offline root checks are kernel-independent)
    if mode == '--live':
        def live_caddy_probe():
            if not deployment or not manifest_verified:
                return False, 'runtime_unverified'
            active = subprocess.run(['/usr/bin/systemctl', 'is-active', '--quiet', CADDY_SERVICE_UNIT], timeout=15).returncode == 0
            if not active:
                return False, {'serviceActive': False}
            pid_proc = subprocess.run(
                ['/usr/bin/systemctl', 'show', CADDY_SERVICE_UNIT, '--property=MainPID', '--value'],
                capture_output=True, text=True, timeout=15,
            )
            try:
                main_pid = int(pid_proc.stdout.strip()) if pid_proc.returncode == 0 else 0
            except ValueError:
                main_pid = 0
            if main_pid <= 0:
                return False, {'serviceActive': True, 'processVerified': False}
            expected_exe = (Path(deployment['runtime']) / 'caddy').resolve()
            try:
                actual_exe = Path(f'/proc/{main_pid}/exe').resolve()
                argv = [arg for arg in Path(f'/proc/{main_pid}/cmdline').read_bytes().split(b'\x00') if arg]
            except OSError:
                return False, {'serviceActive': True, 'processVerified': False}
            config_arg_ok = any(
                argv[i] == b'--config' and i + 1 < len(argv) and argv[i + 1] == b'/etc/crew/public/Caddyfile'
                for i in range(len(argv))
            )
            if actual_exe != expected_exe or not config_arg_ok:
                return False, {'serviceActive': True, 'processVerified': False}
            ts_proc = subprocess.run(
                ['/usr/bin/systemctl', 'show', '--timestamp=unix', CADDY_SERVICE_UNIT, '--property=ExecMainStartTimestamp', '--value'],
                capture_output=True, text=True, timeout=15,
            )
            config_loaded = False
            if ts_proc.returncode == 0 and caddyfile.is_file() and not caddyfile.is_symlink():
                raw_ts = ts_proc.stdout.strip()
                if raw_ts.startswith('@'):
                    try:
                        ts_body = raw_ts[1:]
                        if '.' in ts_body:
                            sec_s, frac_s = ts_body.split('.', 1)
                            service_us = int(sec_s) * 1_000_000 + int((frac_s + '000000')[:6])
                        else:
                            service_us = int(ts_body) * 1_000_000
                        caddy_mtime_us = caddyfile.stat().st_mtime_ns // 1000
                        # Strict comparison prevents same-second post-start edits from passing.
                        config_loaded = service_us > caddy_mtime_us
                    except ValueError:
                        config_loaded = False
            if not config_loaded:
                return False, {'serviceActive': True, 'processVerified': True, 'configLoadedSinceEdit': False}
            probed = probe_live_caddy(deployment['hostname'])
            return probed['nonV1Caddy404'] and probed['v1GatewayReached401'], {
                'serviceActive': True, 'processVerified': True, 'configLoadedSinceEdit': True, **probed,
            }

        safe_probe('caddy_live_allowlist_and_gateway', live_caddy_probe)

        exec_info: dict | None = None
        if not deployment:
            record('service_inventory', False, 'deployment_missing')
        else:
            try:
                inv = installed_inventory(deployment, root=root)
                exec_info = {
                    'uid': int(inv['execution']['uid']),
                    'account': str(inv['execution']['account']),
                    'unit': str(inv['execution']['systemUnit']),
                }
                record('service_inventory', True, {
                    'executionAccount': exec_info['account'],
                    'executionUid': exec_info['uid'],
                    'executionUnit': exec_info['unit'],
                })
            except Exception as exc:
                record('service_inventory', False, type(exc).__name__)

        safe_probe('kernel_landlock', lambda: (
            'landlock' in (lsm := Path('/sys/kernel/security/lsm').read_text().strip()).split(','),
            {'lsm': lsm},
        ))
        safe_probe('kernel_cgroup_v2', lambda: (Path('/sys/fs/cgroup/cgroup.controllers').is_file(), None))
        safe_probe('kernel_apparmor', lambda: (
            Path('/sys/module/apparmor/parameters/enabled').is_file()
            and Path('/sys/module/apparmor/parameters/enabled').read_text().strip() == 'Y',
            None,
        ))
        def dedicated_accounts_probe():
            if not deployment:
                return False, 'deployment_missing'
            sysusers = root / 'usr/lib/sysusers.d/crew.conf'
            expected_sysusers = deployment.get('managedFiles', {}).get('usr/lib/sysusers.d/crew.conf')
            if (not expected_sysusers or sysusers.is_symlink() or not sysusers.is_file()
                    or file_digest(sysusers) != expected_sysusers):
                return False, 'sysusers_digest_mismatch'
            res = subprocess.run(['/usr/bin/python3', '-I', str(SCRIPT_DIR / 'accounts.py'), '--root', str(root), '--verify-installed'],
                                 capture_output=True, text=True, timeout=30)
            return res.returncode == 0, None

        safe_probe('dedicated_accounts', dedicated_accounts_probe)

        # Check rootless Docker under inventory-declared execution UID and worker socket denial
        if exec_info is None:
            record('rootless_docker_socket', False, 'inventory_unavailable')
            record('worker_denied_docker_socket', False, 'inventory_unavailable')
            record('rootless_docker_cgroup_and_rootless', False, 'inventory_unavailable')
        else:
            exec_uid = exec_info['uid']
            exec_account = exec_info['account']
            sock_path = f'/run/user/{exec_uid}/docker.sock'
            sock = Path(sock_path)
            if sock.exists():
                safe_probe('rootless_docker_socket', lambda: (
                    stat.S_ISSOCK((st := sock.stat()).st_mode) and st.st_uid == exec_uid and (st.st_mode & 0o007) == 0,
                    None,
                ))
                safe_probe('worker_denied_docker_socket', lambda: (
                    subprocess.run(
                        ['/usr/sbin/runuser', '--user', 'crew-worker', '--', '/usr/bin/python3', '-I', '-c',
                         f'import socket,sys\ns=socket.socket(socket.AF_UNIX)\ntry:\n s.connect({sock_path!r});sys.exit(2)\nexcept PermissionError:\n sys.exit(0)'],
                        capture_output=True, text=True, timeout=15,
                    ).returncode == 0,
                    None,
                ))

                def docker_info_probe():
                    if not deployment or not manifest_verified:
                        return False, 'runtime_unverified'
                    info = subprocess.run(
                        ['/usr/sbin/runuser', '--user', exec_account, '--', deployment['runtime'] + '/docker',
                         '-H', f'unix://{sock_path}', 'info', '--format', '{{json .}}'],
                        capture_output=True, text=True, timeout=30,
                    )
                    if info.returncode != 0:
                        return False, 'docker_info_failed'
                    parsed = json.loads(info.stdout)
                    sec = parsed.get('SecurityOptions', [])
                    ok = (any('rootless' in s for s in sec)
                          and parsed.get('CgroupDriver') == 'systemd'
                          and str(parsed.get('CgroupVersion')) == '2')
                    return ok, {'cgroupDriver': parsed.get('CgroupDriver'), 'cgroupVersion': parsed.get('CgroupVersion')}

                safe_probe('rootless_docker_cgroup_and_rootless', docker_info_probe)
            else:
                record('rootless_docker_socket', False, 'socket_missing')
                record('worker_denied_docker_socket', False, 'socket_missing')
                record('rootless_docker_cgroup_and_rootless', False, 'socket_missing')

        # Fail on ANY non-loopback TCP listener outside explicitly public ports (22, 80, 443)
        # so PostgreSQL (5432), Gateway (8080), and all Temporal service/membership ports stay loopback-only.
        def ports_probe():
            ss = subprocess.run(['/usr/bin/ss', '-H', '-lnt'], capture_output=True, text=True, timeout=15)
            if ss.returncode != 0:
                return False, 'ss_unavailable'
            public_exposed = []
            for line in ss.stdout.splitlines():
                parts = line.split()
                if len(parts) < 4:
                    continue
                local = parts[3]
                if ':' not in local:
                    continue
                host, port = local.rsplit(':', 1)
                if port in PUBLIC_ALLOWED_TCP_PORTS:
                    continue
                addr_text = host.strip('[]').split('%', 1)[0]
                try:
                    is_loopback = ipaddress.ip_address(addr_text).is_loopback
                except ValueError:
                    is_loopback = False
                if not is_loopback:
                    public_exposed.append(local)
            return len(public_exposed) == 0, {'exposed': public_exposed}

        safe_probe('internal_ports_loopback_only', ports_probe)

        # Recursively verify /etc/crew and private file ownership and modes (excluding /etc/crew/public)
        def private_config_probe(info: dict | None):
            if info is None:
                return False, 'inventory_unavailable'
            etc_crew = root / 'etc/crew'
            bad_files = []
            try:
                worker_uid = pwd.getpwnam('crew-worker').pw_uid
            except KeyError:
                worker_uid = None
            try:
                exec_gid = grp.getgrnam(info['account']).gr_gid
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
                        # /etc/crew/bootstrap.json is non-secret Terraform cloud-init metadata (root:root 0644).
                        if rel == 'bootstrap.json' and stat.S_ISREG(st.st_mode) and st.st_uid == 0 and (st.st_mode & 0o777) == 0o644:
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
            return len(bad_files) == 0, {'violations': bad_files}

        safe_probe('private_config_permissions', lambda: private_config_probe(exec_info))

        def delegation_probe(info: dict | None):
            if info is None:
                return False, 'inventory_unavailable'
            deleg = subprocess.run(['/usr/bin/systemctl', 'show', info['unit'], '--property=DelegateControllers', '--value'],
                                   capture_output=True, text=True, timeout=15)
            controllers = set(deleg.stdout.split()) if deleg.returncode == 0 else set()
            required = set(DELEGATED_CONTROLLERS)
            return required.issubset(controllers), {'controllers': sorted(controllers), 'required': sorted(required)}

        safe_probe('execution_cgroup_delegation', lambda: delegation_probe(exec_info))

    output = {'ok': len(failures) == 0, 'mode': mode, 'failures': failures, 'checks': checks}
    print(json.dumps(output, sort_keys=True))
    sys.exit(0 if output['ok'] else 1)


if __name__ == '__main__':
    main()
