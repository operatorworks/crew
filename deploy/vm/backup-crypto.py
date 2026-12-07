#!/usr/bin/env python3
"""Encrypt a captured recovery generation and authenticate it before extraction."""
import argparse
import base64
from contextlib import contextmanager
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import uuid


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


@contextmanager
def protected(path, private=False):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as stream:
        info = os.fstat(stream.fileno())
        forbidden = 0o077 if private else 0o022
        if (not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid())
                or info.st_mode & forbidden or info.st_size > 65536):
            raise ValueError('Unsafe operator key file')
        yield stream.fileno(), f'/proc/self/fd/{stream.fileno()}'


def command(arguments, descriptors=()):
    result = subprocess.run([os.fspath(value) for value in arguments], pass_fds=descriptors,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=900)
    if result.returncode:
        raise ValueError('Backup cryptographic operation failed')
    return result.stdout


def public_key(path, private=False):
    with protected(path, private) as (fd, source):
        der = command(['openssl', 'pkey', *([] if private else ['-pubin']),
            '-in', source, '-pubout', '-outform', 'DER'], (fd,))
    if len(der) != 44 or not der.startswith(bytes.fromhex('302a300506032b6570032100')):
        raise ValueError('Backup authentication requires an Ed25519 key')
    return hashlib.sha256(der).hexdigest()


def regular(path, maximum):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > maximum:
        raise ValueError('Invalid backup artifact')
    return info


def generation(directory):
    regular(directory / 'manifest.json', 4 * 1024 ** 2)
    regular(directory / 'manifest.sha256', 65)
    expected = (directory / 'manifest.sha256').read_text().strip()
    if not re.fullmatch('[a-f0-9]{64}', expected) or digest(directory / 'manifest.json') != expected:
        raise ValueError('Recovery manifest checksum differs')
    manifest = json.loads((directory / 'manifest.json').read_bytes())
    captured_at = manifest['createdAt']
    if not isinstance(captured_at, str) or datetime.fromisoformat(captured_at).utcoffset() is None:
        raise ValueError('The captured generation requires an authenticated snapshot time')
    artifacts = manifest['artifacts']
    if not isinstance(artifacts, list) or not 4 <= len(artifacts) <= 5:
        raise ValueError('Unexpected recovery artifact count')
    required = {'application-postgres', 'temporal-persistence', 'native-volumes', 'configuration'}
    kinds = {entry['kind'] for entry in artifacts}
    if not required <= kinds or not kinds <= required | {'consumer-state'} or len(kinds) != len(artifacts):
        raise ValueError('Recovery artifact kinds differ')
    names = ['manifest.json', 'manifest.sha256']
    for entry in artifacts:
        name = entry['file']
        if (not isinstance(name, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}', name)
                or name in names or type(entry['bytes']) is not int or entry['bytes'] < 0):
            raise ValueError('Invalid recovery artifact name or size')
        path = directory / name
        if regular(path, 1024 ** 4).st_size != entry['bytes'] or digest(path) != entry['sha256']:
            raise ValueError('Recovery artifact checksum differs')
        names.append(name)
    return names, captured_at


def canonical(payload):
    return json.dumps(payload, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()


def pack(directory, outbox, recipient, signing_key, age):
    source_info = directory.lstat()
    if (not stat.S_ISDIR(source_info.st_mode) or source_info.st_uid != os.geteuid()
            or source_info.st_mode & 0o077):
        raise ValueError('Recovery captures require a private owned directory')
    names, captured_at = generation(directory)
    identity = str(uuid.uuid4())
    destination = outbox / identity
    if (outbox.is_symlink() or not outbox.is_dir() or outbox.stat().st_uid != os.geteuid()
            or outbox.stat().st_mode & 0o027):
        raise ValueError('A real private backup outbox is required')
    with tempfile.TemporaryDirectory(dir=outbox, prefix='.capture-') as temporary:
        staging = Path(temporary)
        plain = staging / 'generation.tar'
        with plain.open('xb') as output:
            os.fchmod(output.fileno(), 0o600)
            with tarfile.open(fileobj=output, mode='w') as archive:
                for name in names:
                    with (directory / name).open('rb') as stream:
                        info = tarfile.TarInfo(name)
                        info.size = os.fstat(stream.fileno()).st_size
                        info.mode = 0o600
                        archive.addfile(info, stream)
        sealed = staging / 'sealed'
        sealed.mkdir(mode=0o700)
        ciphertext = sealed / 'archive.age'
        with protected(recipient) as (fd, source):
            command([age, '--encrypt', '--recipients-file', source, '--output', str(ciphertext), str(plain)], (fd,))
        ciphertext.chmod(0o600)
        payload = {'version': 1, 'backupId': identity,
            'createdAt': captured_at,
            'bytes': ciphertext.stat().st_size, 'sha256': digest(ciphertext),
            'keyId': public_key(signing_key, private=True)}
        payload_path = staging / 'payload.json'
        payload_path.write_bytes(canonical(payload))
        with protected(signing_key, private=True) as (fd, source):
            signature = command(['openssl', 'pkeyutl', '-sign', '-rawin', '-inkey', source,
                '-in', payload_path], (fd,))
        if len(signature) != 64:
            raise ValueError('Invalid Ed25519 signature')
        envelope = sealed / 'envelope.json'
        envelope.write_bytes(canonical({'payload': payload, 'signature': base64.b64encode(signature).decode()}) + b'\n')
        envelope.chmod(0o600)
        for path in (ciphertext, envelope):
            with path.open('rb') as stream:
                os.fsync(stream.fileno())
        with_directory = os.open(sealed, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(with_directory)
        finally:
            os.close(with_directory)
        sealed.rename(destination)
        descriptor = os.open(outbox, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    return destination


def authenticate(bundle, verification_key):
    regular(bundle / 'envelope.json', 8192)
    envelope = json.loads((bundle / 'envelope.json').read_bytes())
    if set(envelope) != {'payload', 'signature'}:
        raise ValueError('Invalid backup envelope')
    payload = envelope['payload']
    if (set(payload) != {'version', 'backupId', 'createdAt', 'bytes', 'sha256', 'keyId'}
            or payload['version'] != 1 or str(uuid.UUID(payload['backupId'])) != payload['backupId']
            or type(payload['bytes']) is not int or not 0 < payload['bytes'] <= 1024 ** 4
            or not re.fullmatch('[a-f0-9]{64}', payload['sha256'])
            or public_key(verification_key) != payload['keyId']):
        raise ValueError('Invalid signed backup metadata')
    created = datetime.fromisoformat(payload['createdAt'])
    if created.utcoffset() is None:
        raise ValueError('Backup creation time requires a timezone')
    ciphertext = bundle / 'archive.age'
    if regular(ciphertext, 1024 ** 4).st_size != payload['bytes'] or digest(ciphertext) != payload['sha256']:
        raise ValueError('Encrypted backup checksum differs')
    signature = base64.b64decode(envelope['signature'], validate=True)
    if len(signature) != 64:
        raise ValueError('Invalid backup signature')
    with tempfile.TemporaryDirectory(prefix='crew-backup-auth-') as directory:
        signature_path = Path(directory) / 'signature'
        signature_path.write_bytes(signature)
        payload_path = Path(directory) / 'payload.json'
        payload_path.write_bytes(canonical(payload))
        with protected(verification_key) as (fd, source):
            command(['openssl', 'pkeyutl', '-verify', '-rawin', '-pubin', '-inkey', source,
                '-sigfile', signature_path, '-in', payload_path], (fd,))
    return payload


def unpack(bundle, destination, verification_key, identity, age):
    payload = authenticate(bundle, verification_key)
    if destination.exists() or destination.is_symlink():
        raise ValueError('Restore staging destination must be new')
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix='.restore-') as temporary:
        staging = Path(temporary)
        plain = staging / 'generation.tar'
        with protected(identity, private=True) as (fd, source):
            command([age, '--decrypt', '--identity', source, '--output', str(plain), str(bundle / 'archive.age')], (fd,))
        plain.chmod(0o600)
        restored = staging / 'generation'
        restored.mkdir(mode=0o700)
        seen = set()
        with tarfile.open(plain, mode='r:') as archive:
            for entry in archive:
                if (not entry.isfile() or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}', entry.name)
                        or entry.name in seen or len(seen) >= 7 or entry.size > payload['bytes']):
                    raise ValueError('Unsafe restore archive member')
                seen.add(entry.name)
                stream = archive.extractfile(entry)
                if stream is None:
                    raise ValueError('Missing restore archive member')
                with stream, (restored / entry.name).open('xb') as output:
                    os.fchmod(output.fileno(), 0o600)
                    shutil.copyfileobj(stream, output)
        names, captured_at = generation(restored)
        if seen != set(names) or captured_at != payload['createdAt']:
            raise ValueError('Unexpected files in recovery generation')
        restored.rename(destination)
    return payload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['pack', 'authenticate', 'unpack'])
    parser.add_argument('--age', type=Path)
    parser.add_argument('--generation', type=Path)
    parser.add_argument('--outbox', type=Path)
    parser.add_argument('--recipient', type=Path)
    parser.add_argument('--signing-key', type=Path)
    parser.add_argument('--bundle', type=Path)
    parser.add_argument('--verification-key', type=Path)
    parser.add_argument('--identity', type=Path)
    parser.add_argument('--destination', type=Path)
    args = parser.parse_args()
    if args.operation == 'pack':
        result = pack(args.generation, args.outbox, args.recipient, args.signing_key, str(args.age))
        print(json.dumps({'backupId': result.name}))
    elif args.operation == 'authenticate':
        print(json.dumps(authenticate(args.bundle, args.verification_key)))
    else:
        print(json.dumps(unpack(args.bundle, args.destination, args.verification_key, args.identity, str(args.age))))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        raise SystemExit('Backup authentication/encryption failed; retained state was not changed')
