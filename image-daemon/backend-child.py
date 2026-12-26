"""Exec a backend under process-group and parent-death supervision on Linux."""
import ctypes
import os
import signal
import sys

parent, executable, *arguments = sys.argv[1:]
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != int(parent):
    sys.exit(1)
os.execv(executable, [executable, *arguments])
