"""Kill an actual storage inspector while its owned command child holds the volume lock."""
import ctypes
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

base = Path('/opt/crew-owned-proof')
program = base / 'workspace-filesystem.py'
plan_path = Path('/etc/crew/public/workspace-filesystem.json')


def birth(pid):
    try: return (Path('/proc') / str(pid) / 'stat').read_text().rsplit(')', 1)[1].split()[19]
    except FileNotFoundError: return None


def until(check):
    deadline = time.monotonic() + 30
    while not check():
        assert time.monotonic() < deadline, 'Owned storage-lock qualification timed out'
        time.sleep(0.01)


def parent(directory):
    spec = importlib.util.spec_from_file_location('owned_storage_lock', program)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    original = module.command
    def delayed(*arguments, **options):
        if arguments[:2] == ('/usr/sbin/losetup', '--json'):
            return original('/usr/bin/python3', str(Path(__file__).resolve()), 'child', str(directory), *arguments, **options)
        return original(*arguments, **options)
    module.command = delayed
    module.operate(module.read_plan(plan_path), 'inspect')


def child(directory, arguments):
    volume = Path(json.loads(plan_path.read_text())['volume']['path']).stat()
    held = False
    for candidate in Path('/proc/self/fd').iterdir():
        try:
            info = candidate.stat()
            locks = (Path('/proc/self/fdinfo') / candidate.name).read_text()
            held |= (info.st_dev, info.st_ino) == (volume.st_dev, volume.st_ino) and 'FLOCK' in locks and 'WRITE' in locks
        except FileNotFoundError: continue
    temporary = directory / 'ready.tmp'
    temporary.write_text(json.dumps({'pid': os.getpid(), 'birth': birth(os.getpid()), 'volumeLockInherited': held}))
    temporary.replace(directory / 'ready.json')
    until(lambda: (directory / 'release').exists())
    # The killed caller no longer owns the output pipe. Run the real read-only
    # tool with a private discarded reply rather than failing it with SIGPIPE.
    null = os.open('/dev/null', os.O_WRONLY)
    os.dup2(null, 1); os.dup2(null, 2); os.close(null)
    os.execv(arguments[0], arguments)


def qualify():
    assert os.geteuid() == 0 and ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
    with tempfile.TemporaryDirectory(prefix='storage-lock-', dir=base) as name:
        directory = Path(name)
        with (directory / 'private.log').open('wb') as log:
            process = subprocess.Popen(['/usr/bin/python3', str(Path(__file__).resolve()), 'parent', str(directory)], stdout=log, stderr=log)
            owned = None
            try:
                until(lambda: (directory / 'ready.json').exists() or process.poll() is not None)
                assert process.poll() is None, (directory / 'private.log').read_text()[-8192:]
                owned = json.loads((directory / 'ready.json').read_text())
                assert owned['volumeLockInherited'] and birth(owned['pid']) == owned['birth']
                process.kill(); assert process.wait(timeout=10) == -signal.SIGKILL
                competitor = subprocess.run(['/usr/bin/python3', str(program), 'inspect', '--plan', str(plan_path)], capture_output=True, timeout=30)
                assert competitor.returncode != 0 and not competitor.stdout
                assert birth(owned['pid']) == owned['birth']
                (directory / 'release').touch()
                status = None
                def reaped():
                    nonlocal status
                    pid, code = os.waitpid(owned['pid'], os.WNOHANG)
                    if pid: status = code
                    return pid != 0
                until(reaped)
                assert os.waitstatus_to_exitcode(status) == 0 and birth(owned['pid']) != owned['birth']
                final = subprocess.run(['/usr/bin/python3', str(program), 'inspect', '--plan', str(plan_path)], capture_output=True, timeout=30)
                assert final.returncode == 0, final.stderr[-8192:]
            finally:
                if process.poll() is None: process.kill(); process.wait(timeout=10)
                if owned and birth(owned['pid']) == owned['birth']:
                    os.kill(owned['pid'], signal.SIGKILL); os.waitpid(owned['pid'], 0)
    evidence = base / 'storage-evidence.json'; value = json.loads(evidence.read_text())
    value.update(commandChildRetainsVolumeLockAfterParentDeath=True, competingStorageOperationRefusedUntilChildExit=True,
                 ownedStorageParentAndChildReaped=True)
    evidence.write_text(json.dumps(value))


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == 'parent': parent(Path(sys.argv[2]))
    elif len(sys.argv) > 1 and sys.argv[1] == 'child': child(Path(sys.argv[2]), sys.argv[3:])
    else: qualify()
