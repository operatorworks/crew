#!/usr/bin/env python3
"""Prepare the pinned, loopback-only PostgreSQL-backed Temporal service."""
import argparse
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile


def credentials(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_size > 16384
                or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o077):
            raise ValueError('Temporal credentials require an owner-only regular file')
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
