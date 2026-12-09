#!/usr/bin/env python3
"""Stage an immutable Crew release and render services; never start services."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from service_inventory import service_roles, rendered_inventory, stopped_units


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def records(directory):
    result = {}
    for path in sorted(directory.rglob('*')):
        name = path.relative_to(directory).as_posix()
        if name == '.release.json':
            continue
        if path.is_symlink():
            result[name] = {'link': os.readlink(path)}
        elif path.is_file():
            result[name] = {'sha256': digest(path), 'mode': path.stat().st_mode & 0o777}
        elif path.is_dir():
            result[name] = {'directoryMode': path.stat().st_mode & 0o777}
        else:
            raise ValueError('Unexpected release entry')
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True, type=Path, help='VM / or an owned temporary staging root')
    parser.add_argument('--source', required=True, type=Path, help='Checkout containing the reviewed commit')
    parser.add_argument('--commit', required=True, help='Exact reviewed commit SHA')
    parser.add_argument('--tools', required=True, type=Path, help='Verified install-tools.py prefix')
    parser.add_argument('--installation-id', required=True, type=uuid.UUID)
    parser.add_argument('--hostname', required=True)
    args = parser.parse_args()
    if not re.fullmatch(r'[a-f0-9]{40}', args.commit):
        parser.error('--commit must be a full commit SHA')
    if (not re.fullmatch(r'(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?', args.hostname)
            or '.' not in args.hostname or '..' in args.hostname):
        parser.error('A public operator-controlled hostname is required')
    root = args.root.absolute()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if (root.resolve() != root or root.stat().st_uid != os.geteuid() or root.stat().st_mode & 0o022
            or (root == Path('/') and os.geteuid() != 0)):
        raise ValueError('Installation requires a real root directory and its owner')
    # The descriptor stays open for this installer process. Builds inherit no
    # lock; after an interrupted install a retry uses a separate staging tree.
    lock_descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def directory(relative):
        current = root
        for component in Path(relative).parts:
            current = current / component
            if current.is_symlink():
                raise ValueError('Managed installation directories cannot be symbolic links')
            current.mkdir(exist_ok=True, mode=0o755)
            info = current.stat()
            if not current.is_dir() or info.st_uid != os.geteuid() or info.st_mode & 0o022:
                raise ValueError('Managed installation directories require protected ownership')
        return current

    directory('var/lib/crew')
    for relative in ('etc/systemd/system', 'etc/systemd/user', 'etc/apparmor.d',
                     'etc/crew/public', 'usr/lib/sysusers.d', 'usr/lib/tmpfiles.d'):
        directory(relative)
    public = root / 'var/lib/crew/deployment.json'
    previous = {}
    if public.is_symlink():
        raise ValueError('The deployment record cannot be a symbolic link')
    if public.exists():
        previous = json.loads(public.read_text())
        if previous['installationId'] != str(args.installation_id) or previous['hostname'] != args.hostname:
            raise ValueError('An installation identity or hostname cannot be replaced by an update')
    # Verify every downloaded tool before using it or recording its path.
    directory('var/cache/crew/tools')
    installed = subprocess.run(['/usr/bin/python3', str(Path(__file__).with_name('install-tools.py')),
        '--prefix', str(args.tools.resolve()), '--cache', str(root / 'var/cache/crew/tools')],
        check=True, capture_output=True, text=True)
    commands = dict(line.split('=', 1) for line in installed.stdout.splitlines())
    node = Path(commands['node'])
    release_path = Path('/opt/crew/releases') / args.commit
    release = root / release_path.relative_to('/')
    directory('opt/crew/releases')
    if release.is_symlink():
        raise ValueError('Immutable release directories cannot be symbolic links')
    if release.exists():
        marker = json.loads((release / '.release.json').read_text())
        if marker['commit'] != args.commit or marker['tree'] != records(release):
            raise ValueError('Existing immutable release differs; preserve it for inspection')
    else:
        with tempfile.TemporaryDirectory(dir=release.parent, prefix='.release-') as temporary:
            staging = Path(temporary) / 'source'
            staging.mkdir(mode=0o755)
            archive = Path(temporary) / 'source.tar'
            with archive.open('wb') as output:
                subprocess.run(['git', '-C', str(args.source), 'archive', '--format=tar', args.commit],
                    stdout=output, stderr=subprocess.DEVNULL, check=True)
            with tarfile.open(archive) as bundle:
                bundle.extractall(staging, filter='data')
            build_home = Path(temporary) / 'home'
            build_home.mkdir(mode=0o700)
            environment = {'PATH': str(node.parent) + ':/usr/bin:/bin', 'HOME': str(build_home),
                'LANG': 'C.UTF-8', 'npm_config_cache': str(root / 'var/cache/crew/npm')}
            npm = node.parent.parent / 'lib/node_modules/npm/bin/npm-cli.js'
            # Logs belong only to this private build directory. Shared output
            # contains version receipts, never package/provider diagnostics.
            logs = directory('var/lib/crew/install-logs')
            with tempfile.NamedTemporaryFile(dir=logs, prefix=args.commit + '-', suffix='.log', delete=False) as log:
                for command in [['ci', '--ignore-scripts', '--no-audit', '--no-fund'], ['run', 'build']]:
                    subprocess.run([node, npm, *command], cwd=staging, env=environment,
                        stdout=log, stderr=subprocess.STDOUT, check=True, timeout=900)
            # Archive modes can inherit a group-writable checkout umask.
            for path in staging.rglob('*'):
                if not path.is_symlink():
                    path.chmod(path.stat().st_mode & 0o755)
            marker = {'version': 1, 'commit': args.commit, 'tree': records(staging)}
            (staging / '.release.json').write_text(json.dumps(marker, sort_keys=True) + '\n')
            (staging / '.release.json').chmod(0o644)
            staging.rename(release)
    runtime_path = Path('/opt/crew/runtime') / args.commit / 'bin'
    runtime = root / runtime_path.relative_to('/')
    directory(runtime.relative_to(root))
    programs = {name: Path(path) for name, path in commands.items() if name != 'npm'}
    for name in ('member-launch', 'job-workspace', 'job-runtime-launch', 'job-network-guard',
                 'job-worker-lock', 'job-peer-credentials', 'job-broker-launch', 'job-broker-service-launch',
                 'job-git-push-guard', 'job-git-credential'):
        programs[name] = release / '.proof/bin' / name
    for name, source in programs.items():
        destination = runtime / name
        if destination.exists():
            if destination.is_symlink() or digest(destination) != digest(source) or destination.stat().st_mode & 0o777 != 0o555:
                raise ValueError('A versioned runtime program differs; preserve it for inspection')
        else:
            shutil.copyfile(source, destination)
            destination.chmod(0o555)
    templates = release / 'deploy/vm'
    managed = {}

    def write(relative, content, mode=0o644):
        destination = root / relative
        directory(destination.parent.relative_to(root))
        if destination.is_symlink():
            raise ValueError('A managed installation file cannot be a symbolic link')
        if not destination.exists() or destination.read_bytes() != content:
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
        elif destination.stat().st_mode & 0o777 != mode:
            raise ValueError('A managed installation file has unexpected permissions')
        managed[relative] = hashlib.sha256(content).hexdigest()

    # JobGitHub uses a fixed executable path inside the credential process.
    # Own that path explicitly, without replacing an unrelated system CLI.
    github = root / 'usr/bin/gh'
    if github.is_symlink() or github.exists() and (
            not github.is_file() or previous.get('managedFiles', {}).get('usr/bin/gh') != digest(github)):
        raise ValueError('The GitHub executable path is not owned by this installation')
    write('usr/bin/gh', (runtime / 'gh').read_bytes(), 0o555)
    broker_pins = json.loads((templates / 'pins.json').read_text())
    write('etc/crew/public/broker-tools.json', (json.dumps({
        'systemPackages': broker_pins['systemPackages'],
        'githubCliVersion': broker_pins['tools']['github']['version']}, sort_keys=True) + '\n').encode())

    roles, _ = service_roles(templates)
    for template in sorted([*templates.glob('*.service'), *templates.glob('*.timer')]):
        content = template.read_text().replace('/opt/crew/current', str(release_path)).replace('/opt/crew/runtime/bin', str(runtime_path))
        write('etc/systemd/system/' + template.name, content.encode())
    inventory = rendered_inventory(templates, str(args.installation_id), managed)
    capture_backend_conditions = (b'[Unit]\nConditionPathExists=|!/var/lib/crew/backup-capture/inhibit\n'
                                  b'ConditionPathExists=|/run/crew-backup-capture/hold.env\n')
    for name, role in roles['services'].items():
        if role['workspace']:
            write('etc/systemd/system/' + name + '.d/workspace-filesystem.conf',
                b'[Unit]\nRequires=crew-workspace-filesystem.service\nAfter=crew-workspace-filesystem.service\n')
        if role['role'] not in {'auxiliary', 'operator', 'maintenance'}:
            write('etc/systemd/system/' + name + '.d/capture-inhibit.conf',
                capture_backend_conditions if role['role'] in {'backend', 'temporal', 'execution', 'storage'}
                else b'[Unit]\nConditionPathExists=!/var/lib/crew/backup-capture/inhibit\n')
        if role['role'] == 'storage':
            write('etc/systemd/system/' + name + '.d/consumer-order.conf',
                ('[Unit]\nBefore=' + ' '.join(stopped_units(inventory)) + '\n').encode())
    write('usr/lib/sysusers.d/crew.conf', (templates / 'crew-accounts.conf').read_bytes())
    write('usr/lib/tmpfiles.d/crew.conf', (templates / 'crew-directories.conf').read_bytes())
    write('usr/lib/tmpfiles.d/crew-broker-scopes.conf', (templates / 'crew-broker-scopes.conf').read_bytes())
    write('etc/systemd/user/crew-docker.service',
        (templates / 'crew-docker.user-unit').read_text().replace('/opt/crew/runtime/bin', str(runtime_path)).encode())
    write('etc/systemd/system/user@2001.service.d/crew-delegate.conf',
        capture_backend_conditions + b'[Service]\nDelegate=cpu cpuset io memory pids\n')
    write('etc/crew/public/service-inventory.json', (json.dumps(inventory, sort_keys=True, indent=2) + '\n').encode())
    write('etc/apparmor.d/crew-rootlesskit', f'''abi <abi/4.0>,
include <tunables/global>
"{runtime_path}/rootlesskit" flags=(unconfined) {{
  userns,
}}
'''.encode())
    write('etc/crew/public/docker.json', (json.dumps({
        'hosts': ['unix:///run/user/2001/docker.sock'],
        'data-root': '/var/lib/crew/execution/docker',
        'exec-root': '/run/user/2001/docker-exec',
        'exec-opts': ['native.cgroupdriver=systemd'],
        'features': {'containerd-snapshotter': False},
        'log-driver': 'local', 'log-opts': {'max-size': '10m', 'max-file': '3'},
        'live-restore': False}, sort_keys=True) + '\n').encode())
    # Public, non-secret Caddy configuration. Immediate flushing preserves SSE;
    # no short response timeout terminates an otherwise healthy event stream.
    caddy = f'''{{
    admin off
}}
{args.hostname} {{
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
    write('etc/crew/public/Caddyfile', caddy.encode())
    manifest = {'version': 1, 'installationId': str(args.installation_id), 'hostname': args.hostname,
        'applicationCommit': args.commit, 'lockfileSha256': digest(release / 'package-lock.json'),
        'release': str(release_path), 'runtime': str(runtime_path),
        'tools': {name: digest(runtime / name) for name in programs}, 'managedFiles': managed,
        'servicesActivated': False, 'runtimeQualified': False}
    write('var/lib/crew/deployment.json', (json.dumps(manifest, sort_keys=True, indent=2) + '\n').encode())
    print(json.dumps({'applicationCommit': args.commit, 'servicesActivated': False, 'runtimeQualified': False}))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        raise SystemExit('Crew installation failed; existing credentials and retained state were preserved')
