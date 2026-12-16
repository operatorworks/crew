#!/usr/bin/env python3
"""Write the placeholder Crew app icon: 1024x1024, 8-bit RGB, no alpha channel."""
import struct
import sys
import zlib

SIZE = 1024
BACKGROUND = (18, 24, 38)
MARK = (255, 196, 61)


def pixel(x: int, y: int) -> tuple[int, int, int]:
    # Three horizontal bars of decreasing width: a crew roster.
    for index, width in enumerate((560, 440, 320)):
        top = 322 + index * 140
        if top <= y < top + 100 and 232 <= x < 232 + width:
            return MARK
    return BACKGROUND


def chunk(kind: bytes, body: bytes) -> bytes:
    crc = zlib.crc32(kind + body) & 0xFFFFFFFF
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", crc)


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("Usage: make_app_icon.py <output.png>")
    rows = bytearray()
    for y in range(SIZE):
        rows.append(0)
        for x in range(SIZE):
            rows.extend(pixel(x, y))
    header = struct.pack(">IIBBBBB", SIZE, SIZE, 8, 2, 0, 0, 0)
    data = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(bytes(rows), 9))
        + chunk(b"IEND", b"")
    )
    with open(sys.argv[1], "wb") as output:
        output.write(data)


if __name__ == "__main__":
    main()
