"""Local runner admission and measurement."""
import os
from pathlib import Path
import re

ROOT = Path(os.environ["OP_SPARK_STATE"])
MIB = 1 << 20

def space_ok():
    fs = os.statvfs(ROOT)
    return fs.f_bavail*fs.f_frsize >= (64 << 30) + 8*MIB and fs.f_favail >= fs.f_files*.05


def memory():
    info=Path('/proc/meminfo').read_text()
    return {key:int(re.search(r'^'+key+r':\s+(\d+)',info,re.M)[1])*1024
            for key in ('MemAvailable','SwapFree')}


def headroom():
    required=int(os.environ['OP_SPARK_REQUIRED_MEMORY_BYTES'])
    return required>0 and memory()['MemAvailable']>=required
