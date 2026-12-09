#!/usr/bin/env python3
"""Stage an immutable Crew release and render services; never start services."""
import argparse
import fcntl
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
from release_layout import (
    NATIVE_HELPER_BINARIES,
    ROLLBACK_INHIBIT_REL,
    build_deployment_manifest,
    ensure_protected_directory,
    expected_runtime_binaries,
    file_digest as digest,
    release_paths,
    release_records as records,
    render_managed_files,
    sync_dir,
    validate_hostname,
    write_deployment_manifest,
    write_managed_file,
    write_release_marker,
    write_runtime_marker,
)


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
    try:
        validate_hostname(args.hostname)
    except ValueError as exc:
        parser.error(str(exc))
    root = args.root.absolute()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if (root.resolve() != root or root.stat().st_uid != os.geteuid() or root.stat().st_mode & 0o022
            or (root == Path('/') and os.geteuid() != 0)):
        raise ValueError('Installation requires a real root directory and its owner')
    # The descriptor stays open for this installer process. Builds inherit no
    # lock; after an interrupted install a retry uses a separate staging tree.
    lock_descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    inhibit = root / ROLLBACK_INHIBIT_REL
    if inhibit.exists() or inhibit.is_symlink():
        raise ValueError('Installation is held by an active rollback inhibit; finish or abort the rollback first')

    def directory(relative):
        return ensure_protected_directory(root, relative, create=True)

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
    release_path, runtime_path = release_paths(args.commit)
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
            write_release_marker(staging, args.commit)
            staging.rename(release)
    runtime = root / runtime_path.relative_to('/')
    directory(runtime.relative_to(root))
    programs = {name: Path(path) for name, path in commands.items() if name != 'npm'}
    for name in NATIVE_HELPER_BINARIES:
        programs[name] = release / '.proof/bin' / name
    if sorted(programs.keys()) != expected_runtime_binaries(release):
        raise ValueError('Installed runtime binary set does not match release pins')
    for name, source in programs.items():
        destination = runtime / name
        if destination.exists():
            if destination.is_symlink() or digest(destination) != digest(source) or destination.stat().st_mode & 0o777 != 0o555:
                raise ValueError('A versioned runtime program differs; preserve it for inspection')
        else:
            shutil.copyfile(source, destination)
            destination.chmod(0o555)
    write_runtime_marker(runtime, release, args.commit)
    templates = release / 'deploy/vm'

    # JobGitHub uses a fixed executable path inside the credential process.
    # Own that path explicitly, allowing retry after an interrupted upgrade
    # that already wrote this release's verified gh binary.
    github = root / 'usr/bin/gh'
    target_gh_digest = digest(runtime / 'gh')
    allowed_gh = {previous.get('managedFiles', {}).get('usr/bin/gh'), target_gh_digest}
    if github.is_symlink() or github.exists() and (not github.is_file() or digest(github) not in allowed_gh):
        raise ValueError('The GitHub executable path is not owned by this installation')
    planned, managed_digests, _ = render_managed_files(
        templates, release_path, runtime_path, str(args.installation_id), args.hostname, (runtime / 'gh').read_bytes()
    )
    for relative, (content, mode) in planned.items():
        write_managed_file(root, relative, content, mode)
    manifest = build_deployment_manifest(
        str(args.installation_id), args.hostname, args.commit, release, runtime, managed_digests,
    )
    write_deployment_manifest(root, manifest)
    print(json.dumps({'applicationCommit': args.commit, 'servicesActivated': False, 'runtimeQualified': False}))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        raise SystemExit('Crew installation failed; existing credentials and retained state were preserved')
