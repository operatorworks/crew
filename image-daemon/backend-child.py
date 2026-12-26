"""Supervise a backend group for the lifetime of its daemon on Linux."""
import ctypes
import os
import signal
import subprocess
import sys


def terminate_group(signum, frame):
    os.killpg(0, signal.SIGKILL)


parent, executable, *arguments = sys.argv[1:]
signal.signal(signal.SIGTERM, terminate_group)
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(1, signal.SIGTERM, 0, 0, 0) != 0 or os.getppid() != int(parent):
    sys.exit(1)
sys.exit(subprocess.call([executable, *arguments]))
