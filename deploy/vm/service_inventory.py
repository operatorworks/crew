"""One classification for installed reference services and workspace consumers."""
import json
import hashlib
import os
import stat
from pathlib import Path
import re

from accounts import declaration


def service_roles(directory):
    value = json.loads((directory / 'service-roles.json').read_bytes())
    if (set(value) != {'version', 'services', 'execution'} or value['version'] != 1
            or type(value['services']) is not dict
            or set(value['services']) != {path.name for path in directory.glob('*.service')}):
        raise ValueError('Every installed service must have one capture classification')
    for name, entry in value['services'].items():
        if (not re.fullmatch(r'crew-[a-z0-9-]+\.service', name)
                or set(entry) != {'role', 'workspace'} or type(entry['workspace']) is not bool
                or entry['role'] not in {'application', 'backend', 'temporal', 'storage', 'auxiliary', 'operator', 'maintenance'}
                or entry['workspace'] and entry['role'] not in {'application', 'backend', 'maintenance'}):
            raise ValueError('Invalid service capture classification')
    execution = value['execution']
    if (set(execution) != {'account', 'systemUnit', 'userUnit'}
            or not re.fullmatch(r'crew-[a-z0-9-]+', execution['account'])
            or not re.fullmatch(r'crew-[a-z0-9-]+\.service', execution['userUnit'])):
        raise ValueError('Invalid execution service classification')
    users, _, _ = declaration(directory / 'crew-accounts.conf')
    account = users[execution['account']]
    if execution['systemUnit'] != f"user@{account['uid']}.service":
        raise ValueError('Execution manager does not match its reserved account')
    return value, users


def rendered_inventory(directory, installation_id, managed):
    roles, users = service_roles(directory)
    services = []
    for name, entry in sorted(roles['services'].items()):
        section, accounts = None, []
        for line in (directory / name).read_text().splitlines():
            line = line.strip()
            if line.startswith('[') and line.endswith(']'):
                section = line
            elif section == '[Service]' and line.startswith('User='):
                accounts.append(line.removeprefix('User='))
        if len(accounts) > 1:
            raise ValueError('A service must have one account identity')
        account = accounts[0] if accounts else 'root'
        uid = 0 if account == 'root' else users[account]['uid']
        file = 'etc/systemd/system/' + name
        services.append({'unit': name, **entry, 'account': account, 'uid': uid,
            'file': '/' + file, 'sha256': managed[file]})
    account = users[roles['execution']['account']]
    return {'version': 1, 'installationId': installation_id, 'services': services,
        'execution': {**roles['execution'], 'uid': account['uid'], 'home': account['home']}}


def stopped_units(inventory):
    """Writers stop before storage changes; the storage service runs this helper."""
    return [entry['unit'] for entry in inventory['services']
        if entry['role'] in {'application', 'backend', 'temporal', 'maintenance'}] + [inventory['execution']['systemUnit']]


def expected_owner_uid(root: Path) -> int:
    """Expected owner UID for managed installation files under root (root for '/', effective UID for staged roots)."""
    return 0 if Path(root).resolve() == Path('/') else os.geteuid()


def installed_inventory(deployment, root=Path('/')):
    root = Path(root).resolve()
    path = root / 'etc/crew/public/service-inventory.json'
    expected_uid = expected_owner_uid(root)
    current = root
    for part in ('etc', 'crew', 'public', 'service-inventory.json'):
        current = current / part
        info = current.lstat()
        if info.st_uid != expected_uid or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
            raise ValueError('Service inventory requires protected ownership')
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 65536:
        raise ValueError('Invalid service inventory file')
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        with os.fdopen(descriptor, 'rb', closefd=False) as stream:
            raw = stream.read(65537)
        if len(raw) > 65536 or hashlib.sha256(raw).hexdigest() != deployment['managedFiles'].get('etc/crew/public/service-inventory.json'):
            raise ValueError('Service inventory differs from the installed release')
    finally:
        os.close(descriptor)
    value = json.loads(raw)
    if (set(value) != {'version', 'installationId', 'services', 'execution'} or value['version'] != 1
            or value['installationId'] != deployment['installationId']):
        raise ValueError('Foreign service inventory')
    return value
