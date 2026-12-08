"""Real account, ACL and readonly-mount checks for Temporal credentials."""
import json
import os
from pathlib import Path
import struct
import subprocess

base = Path('/opt/crew-owned-proof')
assert os.geteuid() == 0 and Path('/proc/1/comm').read_text().strip() == 'systemd'
deployment = json.loads(Path('/var/lib/crew/deployment.json').read_text())
program = Path(deployment['release']) / 'deploy/vm/temporal.py'
value = {'version': 1, 'port': 5432, 'user': 'crew_temporal',
         'password': 'owned_fixture_never_a_live_password_123',
         'persistenceDatabase': 'temporal_owned', 'visibilityDatabase': 'visibility_owned'}
probe = base / 'temporal-credential-reader.py'
probe.write_text('import importlib.util,sys\nfrom pathlib import Path\n'
    'spec=importlib.util.spec_from_file_location("owned_temporal",sys.argv[1]);'
    'module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)\n'
    'try:module.credentials(Path(sys.argv[2]))\n'
    'except Exception:raise SystemExit(2)\n')
probe.chmod(0o644)
environment = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'}


def run(arguments):
    return subprocess.run(arguments, capture_output=True, text=True, timeout=30, env=environment)


def read(path, accepted, directory=None):
    result = run(['/usr/sbin/runuser', '--user', 'crew-temporal', '--', '/usr/bin/env', '-i',
        'PATH=' + environment['PATH'], *(['CREDENTIALS_DIRECTORY=' + str(directory)] if directory else []),
        '/usr/bin/python3', str(probe), str(program), str(path)])
    assert (result.returncode == 0) == accepted, (accepted, result.returncode, result.stderr)


private = Path('/var/lib/crew/temporal/owned-credential.json')
private.write_text(json.dumps(value)); os.chown(private, 2004, 2004); private.chmod(0o600)
read(private, True)
for mode in (0o640, 0o644):
    private.chmod(mode); read(private, False)
private.unlink()

# Systemd constructs the genuine credential mount under the same account and
# namespace protections as the installed Temporal service.
source = Path('/etc/crew/owned-credential.json')
source.write_text(json.dumps(value)); source.chmod(0o600)
properties = ['User=crew-temporal', 'Group=crew-temporal',
    'LoadCredential=postgres.json:' + str(source), 'UMask=0077', 'NoNewPrivileges=true',
    'ProtectSystem=strict', 'ProtectHome=true', 'PrivateTmp=true', 'PrivateDevices=true',
    'ProtectKernelTunables=true', 'ProtectControlGroups=true', 'CapabilityBoundingSet=']
arguments = ['/usr/bin/systemd-run', '--unit', 'crew-owned-credential', '--collect', '--wait', '--pipe']
for entry in properties:
    arguments.extend(['--property', entry])
arguments.extend(['/bin/sh', '-c', 'exec /usr/bin/python3 "$1" "$2" "$CREDENTIALS_DIRECTORY/postgres.json"',
                  'owned-reader', str(probe), str(program)])
result = run(arguments)
assert result.returncode == 0, result.stderr

directory = Path('/run/credentials/crew-owned-credential-cases')
directory.mkdir(mode=0o700)


def acl(permission, extra=False):
    entries = [(1, permission, 0xffffffff)]
    if extra:
        entries.append((2, permission, 2002))
    entries.extend([(2, permission, 2004), (4, 0, 0xffffffff),
                    (16, permission, 0xffffffff), (32, 0, 0xffffffff)])
    return struct.pack('<I', 2) + b''.join(struct.pack('<HHI', *entry) for entry in entries)


for case in ('sealed', 'missing-context', 'writable', 'extra-user'):
    result = run(['/bin/mount', '-t', 'tmpfs', '-o', 'mode=0700,nosuid,nodev,noexec', 'tmpfs', str(directory)])
    assert result.returncode == 0, result.stderr
    try:
        path = directory / 'postgres.json'; path.write_text(json.dumps(value))
        os.setxattr(directory, 'system.posix_acl_access', acl(5, case == 'extra-user'))
        os.setxattr(path, 'system.posix_acl_access', acl(4, case == 'extra-user'))
        if case != 'writable':
            result = run(['/bin/mount', '-o', 'remount,ro,nosuid,nodev,noexec', str(directory)])
            assert result.returncode == 0, result.stderr
        if case == 'extra-user':
            # Show that this ACL really grants the other service access. The
            # credential parser must reject this broader access, even sealed.
            result = run(['/usr/sbin/runuser', '--user', 'crew-worker', '--', '/usr/bin/test', '-r', str(path)])
            assert result.returncode == 0
        read(path, case == 'sealed', None if case == 'missing-context' else directory)
    finally:
        result = run(['/bin/umount', str(directory)]); assert result.returncode == 0, result.stderr
directory.rmdir(); source.unlink()
(base / 'temporal-credential-evidence.json').write_text(json.dumps({
    'actualSystemdServiceCredentialAccepted': True, 'ordinaryPrivateFileAccepted': True,
    'ordinaryGroupAndWorldReadableRejected': True, 'sealedReadonlyAclAccepted': True,
    'missingServiceContextRejected': True, 'writableCredentialMountRejected': True,
    'aclGrantingAnotherServiceRejected': True}))
