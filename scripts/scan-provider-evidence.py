#!/usr/bin/env python3
"""Scan regular files from an isolated run. Print only aggregate counts."""
import argparse
import base64
import json
import os
import stat
import sys
import urllib.parse


def encodings(value):
    text = value.decode('ascii')
    return set([value, value.hex().encode(), value.hex().upper().encode(),
                text.encode('utf-16le'), text.encode('utf-16be'),
                urllib.parse.quote_from_bytes(value, safe='').encode(),
                json.dumps(text)[1:-1].encode(),
                *(encoded for alphabet in (base64.b64encode, base64.urlsafe_b64encode)
                  for encoded in (alphabet(value), alphabet(value).rstrip(b'=')))])


def scan(stream, patterns):
    overlap = max(map(len, patterns)) - 1
    tail = b''
    while chunk := stream.read(65536):
        block = tail + chunk
        if any(pattern in block for pattern in patterns):
            return True
        tail = block[-overlap:]
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('roots', nargs='+', help='unpacked evidence files or directories')
    args = parser.parse_args()
    value = sys.stdin.buffer.read(4097)
    if not 16 <= len(value) <= 4096 or not all(33 <= byte <= 126 for byte in value):
        raise ValueError()
    patterns = encodings(value)
    files = hits = 0

    def visit(path):
        nonlocal files, hits
        info = os.lstat(path)
        if stat.S_ISDIR(info.st_mode):
            with os.scandir(path) as entries:
                for entry in entries:
                    visit(entry.path)
        elif stat.S_ISREG(info.st_mode):
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, 'rb') as stream:
                if not os.path.samestat(info, os.fstat(fd)):
                    raise ValueError()
                hits += int(scan(stream, patterns))
                files += 1
        else:
            raise ValueError()

    for root in args.roots:
        visit(root)
    print(json.dumps({'files': files, 'matchingFiles': hits}))
    return 2 if not files else int(bool(hits))


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError):
        print('Evidence scan incomplete', file=sys.stderr)
        sys.exit(2)
