#!/usr/bin/env python3
"""Check reserved service identities; apply only on an explicitly selected VM."""
import argparse
import grp
import json
import os
from pathlib import Path
import pwd
import shlex
import subprocess


def declaration(path):
    users, groups, memberships = {}, {}, []
    for line in path.read_text().splitlines():
        fields = shlex.split(line, comments=True)
        if not fields:
            continue
        kind, name = fields[:2]
        if kind == 'u' and len(fields) == 6:
            identifier = int(fields[2])
            users[name] = {'uid': identifier, 'gid': identifier, 'home': fields[4], 'shell': fields[5]}
            groups[name] = identifier
        elif kind == 'g' and len(fields) == 3:
            groups[name] = int(fields[2])
        elif kind == 'm' and len(fields) == 3:
            memberships.append((name, fields[2]))
        else:
            raise ValueError('Unexpected account declaration')
    if len(set(groups.values())) != len(groups) or len({user['uid'] for user in users.values()}) != len(users):
        raise ValueError('Reserved account IDs overlap')
    if any(user not in users or group not in groups for user, group in memberships):
        raise ValueError('Unknown declared group membership')
    return users, groups, memberships


def inspect(root, users, groups, memberships):
    if root == Path('/'):
        existing_users = {entry.pw_name: {'uid': entry.pw_uid, 'gid': entry.pw_gid,
            'home': entry.pw_dir, 'shell': entry.pw_shell} for entry in pwd.getpwall()}
        existing_groups = {entry.gr_name: {'gid': entry.gr_gid, 'members': entry.gr_mem}
            for entry in grp.getgrall()}
    else:
        existing_users, existing_groups = {}, {}
        passwd, group_file = root / 'etc/passwd', root / 'etc/group'
        if passwd.exists():
            for line in passwd.read_text().splitlines():
                name, _, uid, gid, _, home, shell = line.split(':')
                existing_users[name] = {'uid': int(uid), 'gid': int(gid), 'home': home, 'shell': shell}
        if group_file.exists():
            for line in group_file.read_text().splitlines():
                name, _, gid, members = line.split(':')
                existing_groups[name] = {'gid': int(gid), 'members': members.split(',') if members else []}
    for name, desired in users.items():
        if name in existing_users and existing_users[name] != desired:
            raise ValueError('An existing service identity differs from its declaration')
        if any(other != name and value['uid'] == desired['uid'] for other, value in existing_users.items()):
            raise ValueError('A reserved service UID belongs to another account')
        permitted = {desired['gid']} | {groups[group] for user, group in memberships if user == name}
        if root == Path('/') and name in existing_users:
            actual = set(os.getgrouplist(name, desired['gid']))
        else:
            actual = {value['gid'] for value in existing_groups.values() if name in value['members']}
        if actual - permitted:
            raise ValueError('A service identity has unrelated supplementary privileges')
    for name, identifier in groups.items():
        if name in existing_groups and existing_groups[name]['gid'] != identifier:
            raise ValueError('An existing service group has another GID')
        if any(other != name and value['gid'] == identifier for other, value in existing_groups.items()):
            raise ValueError('A reserved service GID belongs to another group')
        expected = {user for user, group in memberships if group == name}
        if name in existing_groups and set(existing_groups[name]['members']) - expected:
            raise ValueError('A service group grants access to unrelated accounts')
        primary_members = {user for user, value in existing_users.items() if value['gid'] == identifier}
        expected_primary = {user for user, value in users.items() if value['gid'] == identifier}
        if primary_members - expected_primary:
            raise ValueError('A service group is the primary group of an unrelated account')


def verify_installed(root, users, groups, memberships):
    """Verify every declared user, group, and supplementary membership is present and exact."""
    inspect(root, users, groups, memberships)
    if root == Path('/'):
        for name, desired in users.items():
            try:
                actual = pwd.getpwnam(name)
            except KeyError as exc:
                raise ValueError('A required service identity is missing') from exc
            required = {desired['gid']} | {groups[group] for user, group in memberships if user == name}
            if actual.pw_uid != desired['uid'] or actual.pw_gid != desired['gid'] or set(os.getgrouplist(name, desired['gid'])) != required:
                raise ValueError('The installed service identity differs from its required privileges')
        for name, identifier in groups.items():
            try:
                actual_group = grp.getgrnam(name)
            except KeyError as exc:
                raise ValueError('A required service group is missing') from exc
            if actual_group.gr_gid != identifier:
                raise ValueError('The installed service group differs from its declaration')
    else:
        passwd, group_file = root / 'etc/passwd', root / 'etc/group'
        if not passwd.is_file() or not group_file.is_file():
            raise ValueError('Staged account databases are missing')
        existing_users, existing_groups = {}, {}
        for line in passwd.read_text().splitlines():
            name, _, uid, gid, _, home, shell = line.split(':')
            existing_users[name] = {'uid': int(uid), 'gid': int(gid), 'home': home, 'shell': shell}
        for line in group_file.read_text().splitlines():
            name, _, gid, members = line.split(':')
            existing_groups[name] = {'gid': int(gid), 'members': set(members.split(',')) if members else set()}
        for name, desired in users.items():
            if existing_users.get(name) != desired:
                raise ValueError('A required service identity is missing or differs')
            required_gids = {desired['gid']} | {groups[group] for user, group in memberships if user == name}
            actual_gids = {desired['gid']} | {value['gid'] for value in existing_groups.values() if name in value['members']}
            if actual_gids != required_gids:
                raise ValueError('The installed service identity differs from its required privileges')
        for name, identifier in groups.items():
            if name not in existing_groups or existing_groups[name]['gid'] != identifier:
                raise ValueError('A required service group is missing or differs')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--apply', action='store_true', help='Create accounts/directories on the authorized Ubuntu VM')
    parser.add_argument('--verify-installed', action='store_true', help='Read-only verification that all declared accounts and memberships are installed')
    args = parser.parse_args()
    if args.apply and args.verify_installed:
        raise ValueError('--apply and --verify-installed are mutually exclusive')
    root = args.root.absolute()
    if root.resolve() != root:
        raise ValueError('Account preparation requires a real filesystem root')
    source = root / 'usr/lib/sysusers.d/crew.conf'
    users, groups, memberships = declaration(source)
    if args.verify_installed:
        verify_installed(root, users, groups, memberships)
        print(json.dumps({'users': {name: value['uid'] for name, value in users.items()},
            'groups': groups, 'identitiesVerified': True, 'servicesStarted': False}))
        return
    inspect(root, users, groups, memberships)
    if args.apply:
        if root != Path('/') or os.geteuid() != 0:
            raise ValueError('Account activation requires the authorized VM root')
        release = dict(line.split('=', 1) for line in (root / 'etc/os-release').read_text().splitlines() if '=' in line)
        if release.get('ID', '').strip('"') != 'ubuntu' or release.get('VERSION_ID', '').strip('"') != '24.04':
            raise ValueError('The reference service identities target Ubuntu 24.04')
        deployment = json.loads((root / 'var/lib/crew/deployment.json').read_text())
        if deployment.get('version') != 1 or not deployment.get('installationId'):
            raise ValueError('Stage the reviewed application before applying accounts')
        for command in [['/usr/bin/systemd-sysusers', str(source)],
                        ['/usr/bin/systemd-tmpfiles', '--create', '/usr/lib/tmpfiles.d/crew.conf']]:
            subprocess.run(command, check=True, capture_output=True, timeout=30)
        verify_installed(root, users, groups, memberships)
    print(json.dumps({'users': {name: value['uid'] for name, value in users.items()},
        'groups': groups, 'identitiesApplied': args.apply, 'servicesStarted': False}))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        raise SystemExit('Crew service account preparation refused; check reserved IDs and existing account privileges')
