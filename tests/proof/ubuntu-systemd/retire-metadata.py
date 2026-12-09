"""Preserve only the exact captured metadata fixture before live provisioning."""
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import stat

assert os.getuid() == 0 and os.geteuid() == 0
base = Path('/opt/crew-owned-proof')
program = base / 'authority-programs/deploy/vm/restore-target.py'
spec = importlib.util.spec_from_file_location('owned_retire_metadata', program)
restore = importlib.util.module_from_spec(spec); spec.loader.exec_module(restore)
receipt = restore.root_json(Path('/var/lib/crew/owned-restore-state/materialized/state.json'), 64 * restore.MIB)
selected = {'broker': (0, 0), 'runtime': (2001, 2001)}
roots = [entry for entry in receipt['roots'] if entry['id'] in selected]
assert len(roots) == 2 and {entry['path'] for entry in roots} == {'/var/lib/crew/broker', '/var/lib/crew/runtime-state'}
filtered = {**receipt, 'roots': roots,
    'entries': [entry for entry in receipt['entries'] if entry['path'].split('/')[1] in selected]}
owner = Path('/var/lib/crew/owned-retired-authority-metadata')
restore.private_directory(owner)
locks = []


def locked(path, uid, gid):
    info = restore.files.protected(path, directory=True, uid=uid, gid=gid, service_ancestors=True)
    assert stat.S_IMODE(info.st_mode) == 0o700
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NOATIME)
    locks.append(descriptor)
    pinned = os.fstat(descriptor)
    assert (pinned.st_dev, pinned.st_ino) == (info.st_dev, info.st_ino)
    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)


try:
    locked(Path('/var/lib/crew/backup-capture'), 0, 0)
    locations = {}
    for entry in roots:
        name, current = entry['id'], Path(entry['path'])
        uid, gid = selected[name]
        retired = owner / name
        original = retired if retired.exists() else current
        locked(original, uid, gid)
        if original == retired and current.exists():
            locked(current, uid, gid)
            assert not list(current.iterdir()), 'Live authority must never be retired by this fixture'
        locations[name] = original
    # The private receipt was produced by the earlier actual captured-state
    # materialization. Every name, byte, owner, mode and mtime must still match.
    restore.verify_state(filtered, locations)
    floor = restore.root_json(base / 'capture-sql.json')['floor']
    for name, filename in [('broker', 'broker.json'), ('runtime', 'runtime.json')]:
        value = json.loads((locations[name] / filename).read_text())
        assert value['jobs'] == [{**floor, 'phase': 'active'}] and value['attempts'] == []
        assert 'restoredFrom' not in value
        if name == 'broker': assert value['retiring'] == []
        else: assert value['linkedOperations'] == [] and value['network'] is None
    for entry in roots:
        name, current = entry['id'], Path(entry['path'])
        if locations[name] == current:
            restore.staging.publish_new(current, owner / name)
            restore.sync(owner); restore.sync(current.parent)
        uid, gid = selected[name]
        current.mkdir(mode=0o700, exist_ok=True); os.chown(current, uid, gid)
        assert not list(current.iterdir())
        restore.sync(current); restore.sync(current.parent)
    restore.verify_state(filtered, {name: owner / name for name in selected})
    print(json.dumps({'capturedMetadataPreserved': True, 'freshAuthorityDirectories': True}))
finally:
    for descriptor in reversed(locks): os.close(descriptor)
