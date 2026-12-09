#!/usr/bin/env python3
"""Prepare the pinned, loopback-only PostgreSQL-backed Temporal service."""
import argparse
import json
import os
from pathlib import Path
import re
import stat
import struct
import subprocess
import tempfile


def service_credential(path, info):
    """Ubuntu systemd uses Root-owned 0440 files with a named-user ACL.
    Accept that sealed copy only; ordinary input files remain owner-only.
    """
    directory = os.environ.get('CREDENTIALS_DIRECTORY')
    if not directory:
        return False
    directory = Path(directory)
    if directory.parent != Path('/run/credentials') or path.parent != directory or directory.resolve() != directory:
        return False
    try:
        parent = directory.lstat()
        if (not stat.S_ISDIR(parent.st_mode) or (parent.st_uid, parent.st_gid) != (0, 0)
                or stat.S_IMODE(parent.st_mode) != 0o550 or (info.st_uid, info.st_gid) != (0, 0)
                or stat.S_IMODE(info.st_mode) != 0o440 or info.st_nlink != 1 or info.st_dev != parent.st_dev
                or not os.statvfs(directory).f_flag & os.ST_RDONLY):
            return False
        for target, permission in ((directory, 5), (path, 4)):
            data = os.getxattr(target, 'system.posix_acl_access', follow_symlinks=False)
            if len(data) != 44 or struct.unpack_from('<I', data)[0] != 2:
                return False
            entries = [struct.unpack_from('<HHI', data, offset) for offset in range(4, len(data), 8)]
            expected = {(1, permission, 0xffffffff), (2, permission, os.geteuid()), (4, 0, 0xffffffff),
                        (16, permission, 0xffffffff), (32, 0, 0xffffffff)}
            if len(set(entries)) != 5 or set(entries) != expected:
                return False
        named = path.lstat()
        return named.st_dev == info.st_dev and named.st_ino == info.st_ino and not stat.S_ISLNK(named.st_mode)
    except OSError:
        return False


def credentials(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        private = info.st_uid in (0, os.geteuid()) and not info.st_mode & 0o077
        if not stat.S_ISREG(info.st_mode) or info.st_size > 16384 or not (private or service_credential(path, info)):
            raise ValueError('Temporal credentials require a private file or sealed service credential')
        value = json.load(stream)
    if set(value) != {'version', 'port', 'user', 'password', 'persistenceDatabase', 'visibilityDatabase'}:
        raise ValueError('Unexpected Temporal credential fields')
    if value['version'] != 1 or type(value['port']) is not int or not 1 <= value['port'] <= 65535:
        raise ValueError('Invalid Temporal PostgreSQL configuration')
    for field in ('user', 'persistenceDatabase', 'visibilityDatabase'):
        if not isinstance(value[field], str) or not re.fullmatch(r'[a-z][a-z0-9_]{0,62}', value[field]):
            raise ValueError('Invalid PostgreSQL identifier')
    if (not isinstance(value['password'], str) or not 16 <= len(value['password']) <= 1024
            or '\x00' in value['password'] or value['persistenceDatabase'] == value['visibilityDatabase']):
        raise ValueError('Invalid Temporal database credentials')
    return value


def configuration(secret, frontend, membership):
    stores = {}
    for name, field, maximum in [('default', 'persistenceDatabase', 20), ('visibility', 'visibilityDatabase', 4)]:
        stores[name] = {'sql': {'pluginName': 'postgres12', 'databaseName': secret[field],
            'connectAddr': f'127.0.0.1:{secret["port"]}', 'connectProtocol': 'tcp',
            'user': secret['user'], 'password': secret['password'], 'maxConns': maximum,
            'maxIdleConns': maximum, 'maxConnLifetime': '1h'}}
    return {'log': {'stdout': True, 'level': 'warn'},
        'persistence': {'defaultStore': 'default', 'visibilityStore': 'visibility',
            'numHistoryShards': 512, 'datastores': stores},
        'global': {'membership': {'maxJoinDuration': '30s', 'broadcastAddress': '127.0.0.1'}},
        'services': {name: {'rpc': {'grpcPort': frontend + offset,
            'membershipPort': membership + offset, 'bindOnLocalHost': True}}
            for name, offset in [('frontend', 0), ('history', 1), ('matching', 2), ('worker', 6)]},
        'clusterMetadata': {'enableGlobalNamespace': False, 'failoverVersionIncrement': 10,
            'masterClusterName': 'active', 'currentClusterName': 'active',
            'clusterInformation': {'active': {'enabled': True, 'initialFailoverVersion': 1,
                'rpcName': 'frontend', 'rpcAddress': f'127.0.0.1:{frontend}'}}},
        'dcRedirectionPolicy': {'policy': 'noop'},
        'archival': {'history': {'state': 'disabled', 'enableRead': False},
            'visibility': {'state': 'disabled', 'enableRead': False}}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['configure', 'schema'])
    parser.add_argument('--credentials', required=True, type=Path)
    parser.add_argument('--tools', type=Path, help='Verified Temporal version directory (schema only)')
    parser.add_argument('--output', type=Path, help='Private runtime config (configure only)')
    parser.add_argument('--frontend-port', type=int, default=7233)
    parser.add_argument('--membership-port', type=int, default=6933)
    args = parser.parse_args()
    secret = credentials(args.credentials)
    # The release's PostgreSQL membership schema stores ports as SMALLINT.
    if not all(1024 <= port <= 32761 for port in (args.frontend_port, args.membership_port)):
        raise ValueError('Temporal service ports must fit the persistent membership schema')
    if args.operation == 'configure':
        if args.output is None:
            parser.error('--output is required')
        value = configuration(secret, args.frontend_port, args.membership_port)
        # Atomic replacement never follows an existing destination symlink.
        with tempfile.NamedTemporaryFile(mode='w', dir=args.output.parent, delete=False) as stream:
            temporary = Path(stream.name)
            try:
                os.fchmod(stream.fileno(), 0o600)
                json.dump(value, stream)
                stream.write('\n')
                stream.flush()
                os.fsync(stream.fileno())
                temporary.replace(args.output)
            finally:
                temporary.unlink(missing_ok=True)
        return
    if args.tools is None:
        parser.error('--tools is required')
    tool = args.tools / 'temporal-sql-tool'
    version = subprocess.run([tool, '--version'], capture_output=True, check=True, timeout=10)
    if version.stdout.decode().strip() != 'temporal-sql-tool version 1.32.2':
        raise ValueError('Temporal schema tool version differs from the deployment pin')
    # Use only official embedded schemas from the matching release. Never use
    # --overwrite, drop a database, or infer that an error means an empty schema.
    for field, schema in [('persistenceDatabase', 'temporal'), ('visibilityDatabase', 'visibility')]:
        environment = {**os.environ, 'SQL_HOST': '127.0.0.1', 'SQL_PORT': str(secret['port']),
            'SQL_USER': secret['user'], 'SQL_PASSWORD': secret['password'],
            'SQL_DATABASE': secret[field], 'SQL_PLUGIN': 'postgres12'}
        for command in [['setup-schema', '--version', '0.0'],
                        ['update-schema', '--schema-name', f'postgresql/v12/{schema}']]:
            # Provider errors can contain connection details; never forward them
            # to shared install logs. A failed migration prevents service start.
            result = subprocess.run([tool, *command], env=environment, capture_output=True, timeout=180)
            if result.returncode:
                raise RuntimeError('Temporal schema preparation failed; service remains stopped')


if __name__ == '__main__':
    try:
        main()
    except Exception:
        raise SystemExit('Temporal preparation failed; private diagnostic details withheld')
