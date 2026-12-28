"""Publish and validate private evidence of pre-inference CUDA allocation failure."""

import os
import stat


COMFY_STARTUP = "comfy_startup"
FLUX_CONTEXT = "flux_context"


def phase_for(model):
    return FLUX_CONTEXT if model == "flux1-dev" else COMFY_STARTUP


def record(phase):
    return ('{"version":1,"phase":"%s","reason":"context_allocation"}' % phase).encode()


def publish(state, phase):
    temporary = state / "context.tmp"
    with temporary.open("xb") as stream:
        stream.write(record(phase))
    os.link(temporary, state / "context.failure")
    temporary.unlink()


def driver_failure(message):
    # Only the captured optional help line and driver footer may follow the
    # exception. An unrelated fatal exception invalidates earlier diagnostics.
    lines = message.rstrip().splitlines()
    if len(lines) == 4 and lines[1].startswith(b"Search for `cudaErrorMemoryAllocation' in "):
        del lines[1]
    return lines == [
        b"CUDA error: out of memory",
        b"The CUDA driver logged these messages, which may provide useful details:",
        b"Returning 2 (CUDA_ERROR_OUT_OF_MEMORY) from cuDevicePrimaryCtxRetain",
    ]


def comfy_failure(path):
    with path.open("rb") as source:
        source.seek(max(0, path.stat().st_size - 65536))
        tail = source.read(65536)
    _, traceback, final = tail.rpartition(b"\nTraceback (most recent call last):\n")
    if not traceback:
        if not tail.startswith(b"Traceback (most recent call last):\n"):
            return False
        final = tail
    _, exception, message = final.rpartition(b"\ntorch.AcceleratorError: ")
    return bool(exception and driver_failure(message))


def classified(state, phase):
    # Any evidence of submission or completion contradicts a startup failure.
    if any(
        (state / name).exists() for name in ("submitted", "handle", "result.png", "opened.json")
    ):
        return False
    try:
        fd = os.open(state / "context.failure", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            return (
                stat.S_ISREG(info.st_mode)
                and info.st_size <= 256
                and os.read(fd, 257) == record(phase)
            )
        finally:
            os.close(fd)
    except OSError:
        return False
