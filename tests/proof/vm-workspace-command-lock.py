#!/usr/bin/env python3
"""Actual kernel flock lifetime across death of an owned workspace command parent."""
import ctypes
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


def birth(pid):
    try: return (Path('/proc') / str(pid) / 'stat').read_text().rsplit(')', 1)[1].split()[19]
    except FileNotFoundError: return None


def load(path):
    spec = importlib.util.spec_from_file_location('owned_workspace_commands', path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module


def until(check):
    deadline = time.monotonic() + 30
    while not check():
        assert time.monotonic() < deadline, 'Owned command fixture timed out'
        time.sleep(0.01)


def child(directory):
    temporary = directory / 'ready.tmp'
    temporary.write_text(json.dumps({'pid': os.getpid(), 'birth': birth(os.getpid())}))
    temporary.replace(directory / 'ready.json')
    until(lambda: (directory / 'release').exists())
    os.execv('/usr/bin/true', ['/usr/bin/true'])


def parent(program, directory, retain):
    module = load(program)
    descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        module.command('/usr/bin/python3', str(Path(__file__).resolve()), '--child', str(directory),
                       pass_fds=(descriptor,) if retain else ())
    finally:
        os.close(descriptor)


def exercise(program, retain):
    with tempfile.TemporaryDirectory(prefix='crew-workspace-command-lock-') as name:
        directory = Path(name)
        with (directory / 'private.log').open('wb') as log:
            process = subprocess.Popen(['/usr/bin/python3', str(Path(__file__).resolve()), '--parent',
                str(program), str(directory), 'retained' if retain else 'legacy'], stdout=log, stderr=log)
            parent_birth = birth(process.pid)
            observed = None
            try:
                until(lambda: (directory / 'ready.json').exists() or process.poll() is not None)
                assert process.poll() is None, (directory / 'private.log').read_text()[-4096:]
                observed = json.loads((directory / 'ready.json').read_text())
                assert birth(observed['pid']) == observed['birth']
                process.kill(); assert process.wait(timeout=10) == -signal.SIGKILL
                assert birth(process.pid) != parent_birth
                # A separately opened directory descriptor represents a competing
                # operation, not the parent's inherited open file description.
                competitor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    blocked = False
                    try: fcntl.flock(competitor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError: blocked = True
                    assert blocked is retain, 'Child lock lifetime differs from operation contract'
                    if not blocked: fcntl.flock(competitor, fcntl.LOCK_UN)
                    assert birth(observed['pid']) == observed['birth']
                    (directory / 'release').touch()
                    status = None
                    def reaped():
                        nonlocal status
                        pid, value = os.waitpid(observed['pid'], os.WNOHANG)
                        if pid: status = value
                        return pid != 0
                    until(reaped)
                    assert os.waitstatus_to_exitcode(status) == 0 and birth(observed['pid']) != observed['birth']
                    fcntl.flock(competitor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally:
                    os.close(competitor)
            finally:
                if process.poll() is None: process.kill(); process.wait(timeout=10)
                if observed and birth(observed['pid']) == observed['birth']:
                    os.kill(observed['pid'], signal.SIGKILL)
                    os.waitpid(observed['pid'], 0)
    return {'retained': retain, 'competingOperationBlockedWhileChildAlive': retain,
            'parentAndChildReaped': True, 'lockReleasedAfterChildExit': True}


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--child':
        child(Path(sys.argv[2]))
    elif len(sys.argv) > 1 and sys.argv[1] == '--parent':
        parent(Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4] == 'retained')
    else:
        # Adopt only this test's orphan child so it can be explicitly reaped;
        # no host account, service, namespace or mount is changed.
        assert ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
        program = Path(__file__).resolve().parents[2] / 'deploy/vm/workspace-filesystem.py'
        print(json.dumps({'legacyCounterexample': exercise(program, False), 'retainedLock': exercise(program, True)}))
