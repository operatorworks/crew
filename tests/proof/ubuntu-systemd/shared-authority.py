"""Finish only the owned Gondolin ingress bind after its optional FUSE mount."""
import os
from pathlib import Path
import stat
import subprocess
import time

assert os.geteuid() == 0
for attempt in range(200):
    mounts = Path('/proc/mounts').read_text().splitlines()
    if any(line.split()[1:3] == ['/recovery-authority', 'fuse.sandboxfs'] for line in mounts): break
    time.sleep(0.05)
else: raise RuntimeError('Owned authority filesystem did not mount')
binds = Path('/run/sandboxfs.binds').read_text().splitlines()
assert binds == ['/etc/gondolin'], 'Unexpected owned VM bind request'
target = Path('/etc/gondolin'); target.mkdir(mode=0o755, exist_ok=True)
info = target.lstat()
assert stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022 and not os.path.ismount(target)
subprocess.run(['/usr/bin/mount', '--bind', '/recovery-authority/etc/gondolin', str(target)], check=True)
