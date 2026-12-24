"""Record successful opens of the selected read-only components inside the runner namespace."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from components import REGISTRY

state=Path('/state')
control=json.loads((state/'request.json').read_text())
files=REGISTRY[control['model']]['files']
root=Path('/weights')
if not os.statvfs(root).f_flag & os.ST_RDONLY:
    raise RuntimeError('model mount is writable')
trace=state/'opened.trace'
args=['/usr/bin/strace','-f','-qq','-yy','-s','512','-e','trace=openat,openat2','-o',str(trace)]
for name in files:
    args.extend(['-P',str(root/name)])
subprocess.run([*args,sys.executable,*sys.argv[1:]],check=True)
opened=set()
with trace.open() as source:
    for line in source:
        match=re.search(r'= \d+</weights/([^>]+)>\s*$',line)
        if match:
            opened.add(match[1])
required={name for name in files if name.endswith(('.gguf','.safetensors'))}
if not required <= opened:
    raise RuntimeError('actual component opens incomplete')
(state/'opened.json').write_text(json.dumps(sorted(opened.intersection(files))))
