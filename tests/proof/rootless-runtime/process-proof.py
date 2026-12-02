#!/usr/bin/env python3
"""Inspect only the known fixture PID/cgroup, never arbitrary host process arguments."""
from pathlib import Path
import json,sys,time
mode=sys.argv[1]
def identity(pid):
 try:
  text=Path(f'/proc/{pid}/stat').read_text()
  return text.rsplit(')',1)[1].split()[19]
 except FileNotFoundError:return None
if mode=='before':
 pid=int(sys.argv[2]);marker=sys.argv[3].encode();cid=sys.argv[4];target=Path(sys.argv[5])
 assert len(cid)==64 and all(c in'0123456789abcdef'for c in cid),'invalid known container identity'
 assert marker in Path(f'/proc/{pid}/cmdline').read_bytes(),'inspect PID does not identify the known fixture on this host'
 line=next(line for line in Path(f'/proc/{pid}/cgroup').read_text().splitlines()if line.startswith('0::'))
 group=(Path('/sys/fs/cgroup')/line[3:].lstrip('/')).resolve()
 assert str(group).startswith('/sys/fs/cgroup/'),'invalid cgroup path'
 assert group.name==f'docker-{cid}.scope','cgroup is not the exact known systemd container scope'
 assert 'populated 1' in (group/'cgroup.events').read_text()
 processes={}
 for child in group.rglob('cgroup.procs'):
  for value in child.read_text().split():
   ident=identity(int(value))
   if ident is not None:processes[value]=ident
 marked=[]
 for candidate in processes:
  try:
   if marker in Path(f'/proc/{candidate}/cmdline').read_bytes():marked.append(candidate)
  except FileNotFoundError:pass
 assert str(pid)in processes and len(marked)>=2 and len(processes)<=64,'live marked orphan descendant/expected PID bound not observed'
 target.write_text(json.dumps({'containerId':cid,'cgroup':str(group),'processes':processes},indent=2)+'\n')
elif mode=='after':
 proof=json.loads(Path(sys.argv[2]).read_text());group=Path(proof['cgroup'])
 for _ in range(100):
  living=[pid for pid,start in proof['processes'].items()if identity(int(pid))==start]
  try:populated='populated 1'in(group/'cgroup.events').read_text()
  except FileNotFoundError:populated=False
  if not living and not populated:break
  time.sleep(.05)
 else:raise AssertionError('known processes/cgroup remain after termination')
 print(json.dumps({'knownProcessesGone':True,'cgroupEmptyOrRemoved':True,'knownCount':len(proof['processes'])}))
else:raise ValueError('unsupported mode')
