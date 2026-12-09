#!/usr/bin/env python3
"""Exercise actual age/Ed25519 encryption, authentication and safe staging."""
import argparse
import base64
import hashlib
import importlib.util
import json
import io
from pathlib import Path
import subprocess
import tempfile
import tarfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--age-directory', type=Path, required=True)
args = parser.parse_args()
source = Path(__file__).resolve().parents[2] / 'deploy/vm/backup-crypto.py'
spec = importlib.util.spec_from_file_location('crew_backup_crypto', source)
crypto = importlib.util.module_from_spec(spec)
spec.loader.exec_module(crypto)
age, keygen = args.age_directory / 'age', args.age_directory / 'age-keygen'


def rejects(operation):
    try:
        operation()
    except (ValueError, FileExistsError):
        return
    raise AssertionError('Invalid backup was accepted')


with tempfile.TemporaryDirectory(prefix='crew-backup-crypto-') as directory:
    root = Path(directory)
    identity, recipient = root / 'identity', root / 'recipient'
    subprocess.run([keygen, '-o', identity], check=True, capture_output=True)
    recipient.write_bytes(subprocess.check_output([keygen, '-y', identity]))
    recipient.chmod(0o644)
    signing, verification = root / 'signing.pem', root / 'verification.pem'
    subprocess.run(['openssl', 'genpkey', '-algorithm', 'ED25519', '-out', str(signing)], check=True, capture_output=True)
    signing.chmod(0o600)
    verification.write_bytes(subprocess.check_output(['openssl', 'pkey', '-in', str(signing), '-pubout']))
    verification.chmod(0o644)
    generation, outbox = root / 'captured', root / 'outbox'
    generation.mkdir(mode=0o700)
    outbox.mkdir(mode=0o700)
    marker = b'private-uncommitted-workspace-and-operation-journal-fixture'
    artifacts = []
    for kind in ['application-postgres', 'temporal-persistence', 'native-volumes', 'configuration']:
        content = marker + kind.encode()
        name = kind + '.fixture'
        (generation / name).write_bytes(content)
        artifacts.append({'kind': kind, 'file': name, 'bytes': len(content), 'sha256': hashlib.sha256(content).hexdigest()})
    manifest = generation / 'manifest.json'
    manifest.write_text(json.dumps({'artifacts': artifacts, 'createdAt': '2026-01-02T03:04:05Z'}))
    (generation / 'manifest.sha256').write_text(crypto.digest(manifest) + '\n')
    bundle = crypto.pack(generation, outbox, recipient, signing, str(age))
    assert sorted(path.name for path in outbox.iterdir()) == [bundle.name]
    assert sorted(path.name for path in bundle.iterdir()) == ['archive.age', 'envelope.json']
    assert all(marker not in path.read_bytes() for path in bundle.iterdir())
    payload = crypto.authenticate(bundle, verification)
    assert payload['backupId'] == bundle.name
    assert payload['createdAt'] == '2026-01-02T03:04:05Z', 'Later encryption cannot refresh an old snapshot'
    cipher, envelope = bundle / 'archive.age', bundle / 'envelope.json'
    saved_cipher, saved_envelope = cipher.read_bytes(), envelope.read_bytes()
    cipher.write_bytes(saved_cipher + b'changed')
    rejects(lambda: crypto.authenticate(bundle, verification))
    forged = json.loads(saved_envelope)
    forged['payload']['bytes'] = cipher.stat().st_size
    forged['payload']['sha256'] = crypto.digest(cipher)
    envelope.write_text(json.dumps(forged))
    rejects(lambda: crypto.authenticate(bundle, verification))
    cipher.write_bytes(saved_cipher)
    envelope.write_bytes(saved_envelope)
    other_identity = root / 'other-identity'
    subprocess.run([keygen, '-o', other_identity], check=True, capture_output=True)
    rejects(lambda: crypto.unpack(bundle, root / 'wrong-key-output', verification, other_identity, str(age)))
    assert not (root / 'wrong-key-output').exists()
    restored = root / 'restored'
    crypto.unpack(bundle, restored, verification, identity, str(age))
    for original in generation.iterdir():
        assert (restored / original.name).read_bytes() == original.read_bytes()
        assert (restored / original.name).stat().st_mode & 0o777 == 0o600
    rejects(lambda: crypto.unpack(bundle, restored, verification, identity, str(age)))
    # Even an authenticated producer must not authorize filesystem links or
    # parent traversal during staging. Encrypt and sign these actual archives.
    for index, name in enumerate(['../escaped', 'link']):
        malicious = root / ('malicious-' + str(index))
        malicious.mkdir(mode=0o700)
        archive_path = root / ('unsafe-' + str(index) + '.tar')
        with tarfile.open(archive_path, 'w') as archive:
            entry = tarfile.TarInfo(name)
            if name == 'link':
                entry.type = tarfile.SYMTYPE
                entry.linkname = '/etc/crew/private-key'
                archive.addfile(entry)
            else:
                entry.size = 1
                archive.addfile(entry, io.BytesIO(b'x'))
        subprocess.run([age, '-R', recipient, '-o', malicious / 'archive.age', archive_path], check=True, capture_output=True)
        metadata = {**payload, 'bytes': (malicious / 'archive.age').stat().st_size,
            'sha256': crypto.digest(malicious / 'archive.age')}
        payload_path = root / 'unsafe-payload.json'
        payload_path.write_bytes(crypto.canonical(metadata))
        signature = subprocess.check_output(['openssl', 'pkeyutl', '-sign', '-rawin', '-inkey', str(signing), '-in', str(payload_path)])
        (malicious / 'envelope.json').write_bytes(crypto.canonical({'payload': metadata, 'signature': base64.b64encode(signature).decode()}))
        destination = root / ('unsafe-output-' + str(index))
        rejects(lambda: crypto.unpack(malicious, destination, verification, identity, str(age)))
        assert not destination.exists() and not (root / 'escaped').exists()
    signing.chmod(0o644)
    rejects(lambda: crypto.pack(generation, outbox, recipient, signing, str(age)))
    assert sorted(path.name for path in outbox.iterdir()) == [bundle.name]
    print('Actual age encryption and Ed25519 signatures passed; changed ciphertext/metadata, wrong identity, existing destination, authenticated traversal/symlink archives and public signing key rejected')
