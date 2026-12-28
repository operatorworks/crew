"""Private evidence written only by an isolated runner before inference."""
import os
import re


def record(phase):
    return ('{"version":1,"phase":"%s","reason":"context_allocation"}' % phase).encode()


def publish(state, phase):
    temporary = state / 'context.tmp'
    with temporary.open('xb') as stream:
        stream.write(record(phase))
    os.link(temporary, state / 'context.failure')
    temporary.unlink()


def driver_failure(line):
    return (b'CUDA_ERROR_OUT_OF_MEMORY' in line and
            re.search(rb'\bcuDevicePrimaryCtxRetain\b', line) is not None)


def comfy_failure(path):
    with path.open('rb') as source:
        source.seek(max(0, path.stat().st_size - 65536))
        lines = source.read(65536).rstrip().splitlines()
    return bool(lines and b'Traceback (most recent call last):' in lines
                and re.match(rb'(?:RuntimeError|torch\.(?:cuda\.)?OutOfMemoryError): ', lines[-1])
                and driver_failure(lines[-1]))


def classified(state, phase):
    if any((state / name).exists() for name in ('submitted', 'handle', 'result.png', 'opened.json')):
        return False
    try:
        with (state / 'context.failure').open('rb') as source:
            return source.read(257) == record(phase)
    except FileNotFoundError:
        return False
