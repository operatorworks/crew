#!/usr/bin/env python3
"""Check identity collisions and privilege drift without creating host accounts."""
import importlib.util
from pathlib import Path
import tempfile

source = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('crew_vm_accounts', source / 'deploy/vm/accounts.py')
accounts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(accounts)
users, groups, memberships = accounts.declaration(source / 'deploy/vm/crew-accounts.conf')


def refused(root):
    try:
        accounts.inspect(root, users, groups, memberships)
    except ValueError:
        return
    raise AssertionError('Conflicting or privileged service identity was accepted')


with tempfile.TemporaryDirectory(prefix='crew-account-fixture-') as directory:
    root = Path(directory)
    (root / 'etc').mkdir()
    passwd, group = root / 'etc/passwd', root / 'etc/group'
    accounts.inspect(root, users, groups, memberships)
    passwd.write_text('unrelated:x:2001:2001:Unrelated:/home/unrelated:/bin/bash\n')
    refused(root)
    desired = users['crew-execution']
    passwd.write_text(f'crew-execution:x:2001:2001:Crew:{desired["home"]}:{desired["shell"]}\n')
    group.write_text('crew-execution:x:2001:\ncrew-runtime-api:x:2101:crew-execution\n')
    accounts.inspect(root, users, groups, memberships)
    group.write_text(group.read_text() + 'docker:x:999:crew-execution\n')
    refused(root)
    group.write_text('crew-execution:x:2001:\ncrew-runtime-api:x:2101:unrelated\n')
    refused(root)
    group.write_text('unrelated:x:2101:\n')
    refused(root)
    group.write_text('crew-runtime-api:x:2101:\n')
    passwd.write_text('unrelated:x:3000:2101:Unrelated:/home/unrelated:/bin/bash\n')
    refused(root)
    print('Reserved UID/GID collisions, unrelated supplementary privileges and unexpected socket-group members rejected')
