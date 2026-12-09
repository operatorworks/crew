#!/usr/bin/env python3
"""Prepare and start only Crew's dedicated execution-account Docker daemon."""
import argparse
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import stat
import subprocess
import tempfile
import time

USER, UID, COUNT = 'crew-execution', 2001, 65536


class PreparationRefused(ValueError):
    pass


def subordinate_mapping(content, start):
    if not isinstance(start, int) or start < COUNT or start + COUNT > 2**32 - 1:
        raise PreparationRefused('Subordinate IDs require an explicit valid 65536-ID interval')
    found = False
    for line in content.splitlines():
        if not line or line.startswith('#'):
            continue
        owner, lower, count = line.split(':')
        lower, count = int(lower), int(count)
        if lower < 0 or count <= 0 or lower + count > 2**32 - 1:
            raise PreparationRefused('Invalid existing subordinate-ID interval')
        if owner in (USER, str(UID)):
            if owner != USER or found or (lower, count) != (start, COUNT):
                raise PreparationRefused('Existing execution subordinate IDs differ')
            found = True
        elif lower < start + COUNT and start < lower + count:
            raise PreparationRefused('Subordinate-ID interval belongs to another account')
    return content if found else content + ('' if not content or content.endswith('\n') else '\n') + f'{USER}:{start}:{COUNT}\n'


def protected(path):
    if path.resolve() != path:
        raise PreparationRefused(f'Rootless setup public path contains symbolic links: {path}')
    for parent in [path, *path.parents]:
        info = parent.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022:
            raise PreparationRefused(f'Rootless setup public path requires protected Root ownership: {parent} (uid={info.st_uid},mode={stat.S_IMODE(info.st_mode):04o})')
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise PreparationRefused(f'Rootless setup public file must be ordinary and unshared: {path}')


def replace(path, content):
    protected(path)
    if path.read_text() == content:
        return
    mode = stat.S_IMODE(path.stat().st_mode)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(content.encode()); stream.flush(); os.fsync(stream.fileno())
            temporary.chmod(mode); temporary.replace(path)
            descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        finally:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--subuid-start', type=int, required=True)
    parser.add_argument('--subgid-start', type=int, required=True)
    parser.add_argument('--apply', action='store_true', help='Apply on the explicitly selected Ubuntu VM and start its dedicated daemon')
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise PreparationRefused('Run on the selected VM as Root')
    release = dict(line.split('=', 1) for line in Path('/etc/os-release').read_text().splitlines() if '=' in line)
    if release.get('ID', '').strip('"') != 'ubuntu' or release.get('VERSION_ID', '').strip('"') != '24.04':
        raise PreparationRefused('The reference runtime targets Ubuntu 24.04')
    # Serialize Crew preparation attempts; account administration is a stopped-service operation.
    lock = os.open('/etc', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    user = pwd.getpwnam(USER)
    if (user.pw_uid, user.pw_gid, user.pw_dir, user.pw_shell) != (UID, UID, '/var/lib/crew/execution', '/usr/sbin/nologin'):
        raise PreparationRefused('Prepare the declared execution account first')
    if set(os.getgrouplist(USER, UID)) != {UID, 2101, 2102, 2103}:
        raise PreparationRefused('Execution account privileges differ from the declaration')
    mappings = {}
    for name, start, identifiers in [('subuid', args.subuid_start, [p.pw_uid for p in pwd.getpwall()]),
                                      ('subgid', args.subgid_start, [g.gr_gid for g in grp.getgrall()])]:
        path = Path('/etc') / name
        protected(path)
        if any(start <= identifier < start + COUNT for identifier in identifiers):
            raise PreparationRefused('Subordinate IDs overlap an existing account or group')
        mappings[path] = subordinate_mapping(path.read_text(), start)
    deployment_path = Path('/var/lib/crew/deployment.json')
    protected(deployment_path)
    deployment = json.loads(deployment_path.read_text())
    runtime = Path(deployment['runtime'])
    if runtime != Path('/opt/crew/runtime') / deployment['applicationCommit'] / 'bin':
        raise PreparationRefused('Unexpected immutable runtime path')
    for name, digest in deployment['tools'].items():
        path = runtime / name; protected(path)
        if hashlib.file_digest(path.open('rb'), 'sha256').hexdigest() != digest:
            raise PreparationRefused('Installed runtime differs from the deployment record')
    for name, digest in deployment['managedFiles'].items():
        path = Path('/') / name; protected(path)
        if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise PreparationRefused('Managed configuration differs from the deployment record')
    for command in ['/usr/bin/newuidmap', '/usr/bin/newgidmap', '/usr/bin/slirp4netns', '/usr/sbin/iptables', '/usr/sbin/apparmor_parser']:
        if not os.access(command, os.X_OK):
            raise PreparationRefused('Install the documented OS prerequisite packages')
    env = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'}
    def run(command, timeout=60):
        try:
            return subprocess.run(command, check=True, capture_output=True, env=env, timeout=timeout)
        except (subprocess.SubprocessError, OSError):
            raise PreparationRefused('The rootless setup command failed: ' + command[0]) from None
    def as_execution(command, timeout=60):
        return run(['/usr/sbin/runuser', '--user', USER, '--', '/usr/bin/env', '-i',
            'HOME=' + user.pw_dir, 'USER=' + USER, 'LOGNAME=' + USER,
            'PATH=' + str(runtime) + ':/usr/sbin:/usr/bin:/sbin:/bin',
            'XDG_RUNTIME_DIR=/run/user/2001', 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2001/bus',
            'DOCKER_HOST=unix:///run/user/2001/docker.sock', *command], timeout)
    if args.apply:
        for unit in ['crew-runtime.service', 'crew-coding.service']:
            active = subprocess.run(['/usr/bin/systemctl', 'is-active', '--quiet', unit], env=env, timeout=10)
            if active.returncode == 0:
                raise PreparationRefused('Stop and reconcile execution services before changing daemon preparation')
        for path, content in mappings.items():
            replace(path, content)
        run(['/usr/sbin/apparmor_parser', '-r', '/etc/apparmor.d/crew-rootlesskit'])
        run(['/usr/bin/systemctl', 'daemon-reload'])
        run(['/usr/bin/loginctl', 'enable-linger', USER])
        run(['/usr/bin/systemctl', 'start', 'user@2001.service'])
        for attempt in range(100):
            if Path('/run/user/2001/bus').is_socket():
                break
            time.sleep(0.1)
        as_execution(['/usr/bin/test', '!', '-w', '/var/run/docker.sock'])
        as_execution(['/usr/bin/systemctl', '--user', 'daemon-reload'])
        as_execution(['/usr/bin/systemctl', '--user', 'enable', '--now', 'crew-docker.service'], 120)
        info = json.loads(as_execution([str(runtime / 'docker'), 'info', '--format', '{{json .}}']).stdout)
        if (info['ServerVersion'] != '29.10.1' or info['CgroupVersion'] != '2' or info['CgroupDriver'] != 'systemd'
                or info['DockerRootDir'] != '/var/lib/crew/execution/docker'
                or not any(value.startswith('name=rootless') for value in info['SecurityOptions'])
                or not any(value.startswith('name=seccomp') for value in info['SecurityOptions'])):
            raise PreparationRefused('The daemon is not the expected resource-capable rootless daemon')
        pid = int(as_execution(['/usr/bin/systemctl', '--user', 'show', 'crew-docker.service', '--property=MainPID', '--value']).stdout)
        if pid <= 1 or Path(f'/proc/{pid}').stat().st_uid != UID:
            raise PreparationRefused('The daemon service does not belong to the execution account')
        socket = Path('/run/user/2001/docker.sock'); metadata = socket.lstat()
        if not socket.is_socket() or metadata.st_uid != UID or metadata.st_mode & 0o007:
            raise PreparationRefused('Unexpected Docker socket identity')
    print(json.dumps({'version': 1, 'subordinateIdsChecked': True,
        'daemonStarted': args.apply, 'runtimeQualified': False, 'jobAdmissionEnabled': False}))


if __name__ == '__main__':
    try:
        main()
    except PreparationRefused as error:
        raise SystemExit('Crew rootless preparation refused: ' + str(error))
    except Exception:
        raise SystemExit('Crew rootless preparation failed; inspect private service diagnostics on the selected VM')
