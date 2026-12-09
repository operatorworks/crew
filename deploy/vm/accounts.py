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


def read_account_databases(root, *, required=False):
    """Load one consistent user/group snapshot from the live host or staged root."""
    if root == Path('/'):
        existing_users = {entry.pw_name: {'uid': entry.pw_uid, 'gid': entry.pw_gid,
            'home': entry.pw_dir, 'shell': entry.pw_shell} for entry in pwd.getpwall()}
        existing_groups = {entry.gr_name: {'gid': entry.gr_gid, 'members': set(entry.gr_mem)}
            for entry in grp.getgrall()}
        return existing_users, existing_groups
    existing_users, existing_groups = {}, {}
    passwd, group_file = root / 'etc/passwd', root / 'etc/group'
    if required and (not passwd.is_file() or not group_file.is_file()):
        raise ValueError('Staged account databases are missing')
    if passwd.exists():
        for line in passwd.read_text().splitlines():
            name, _, uid, gid, _, home, shell = line.split(':')
            existing_users[name] = {'uid': int(uid), 'gid': int(gid), 'home': home, 'shell': shell}
    if group_file.exists():
        for line in group_file.read_text().splitlines():
            name, _, gid, members = line.split(':')
            existing_groups[name] = {'gid': int(gid), 'members': set(members.split(',')) if members else set()}
    return existing_users, existing_groups


def inspect(root, users, groups, memberships, *, require_present=False):
    existing_users, existing_groups = read_account_databases(root, required=require_present)
    for name, desired in users.items():
        if name not in existing_users:
            if require_present:
                raise ValueError('A required service identity is missing')
        elif existing_users[name] != desired:
            raise ValueError('An existing service identity differs from its declaration')
        if any(other != name and value['uid'] == desired['uid'] for other, value in existing_users.items()):
            raise ValueError('A reserved service UID belongs to another account')
        permitted = {desired['gid']} | {groups[group] for user, group in memberships if user == name}
        if name in existing_users:
            if root == Path('/'):
                actual = set(os.getgrouplist(name, desired['gid']))
            else:
                actual = {desired['gid']} | {value['gid'] for value in existing_groups.values() if name in value['members']}
            if actual - permitted:
                raise ValueError('A service identity has unrelated supplementary privileges')
            if require_present and actual != permitted:
                raise ValueError('The installed service identity differs from its required privileges')
        else:
            actual = {value['gid'] for value in existing_groups.values() if name in value['members']}
            if actual - permitted:
                raise ValueError('A service identity has unrelated supplementary privileges')
    for name, identifier in groups.items():
        if name not in existing_groups:
            if require_present:
                raise ValueError('A required service group is missing')
        elif existing_groups[name]['gid'] != identifier:
            raise ValueError('An existing service group has another GID')
        if any(other != name and value['gid'] == identifier for other, value in existing_groups.items()):
            raise ValueError('A reserved service GID belongs to another group')
        expected = {user for user, group in memberships if group == name}
        if name in existing_groups and existing_groups[name]['members'] - expected:
            raise ValueError('A service group grants access to unrelated accounts')
        primary_members = {user for user, value in existing_users.items() if value['gid'] == identifier}
        expected_primary = {user for user, value in users.items() if value['gid'] == identifier}
        if primary_members - expected_primary:
            raise ValueError('A service group is the primary group of an unrelated account')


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
        inspect(root, users, groups, memberships, require_present=True)
        print(json.dumps({'users': {name: value['uid'] for name, value in users.items()},
            'groups': groups, 'identitiesVerified': True, 'servicesStarted': False}))
        return
    inspect(root, users, groups, memberships, require_present=False)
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
        inspect(root, users, groups, memberships, require_present=True)
    print(json.dumps({'users': {name: value['uid'] for name, value in users.items()},
        'groups': groups, 'identitiesApplied': args.apply, 'servicesStarted': False}))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        raise SystemExit('Crew service account preparation refused; check reserved IDs and existing account privileges')
