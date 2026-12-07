#!/usr/bin/env bash
set -Eeuo pipefail
trap 'journalctl --no-pager -n 40 _UID=2001 >&2; dmesg | tail -n 30 >&2' ERR
[[ $(cat /proc/1/comm) == systemd ]]
[[ $(stat -fc %T /sys/fs/cgroup) == cgroup2fs ]]
python3 - <<'PY'
import ctypes
library=ctypes.CDLL(None,use_errno=True)
assert library.syscall(444,0,0,1)>=4
PY
mountpoint -q /sys/kernel/security || mount -t securityfs securityfs /sys/kernel/security
grep -q apparmor /sys/kernel/security/lsm
python3 /opt/crew-owned-proof/accounts.py --root / --apply
python3 /opt/crew-owned-proof/accounts.py --root / --apply
python3 /opt/crew-owned-proof/storage.py
python3 /opt/crew-owned-proof/rootless.py --subuid-start 1048576 --subgid-start 1048576 --apply
python3 /opt/crew-owned-proof/rootless.py --subuid-start 1048576 --subgid-start 1048576 --apply
runtime=$(python3 -c 'import json;print(json.load(open("/var/lib/crew/deployment.json"))["runtime"])')
as_execution() {
  runuser --user crew-execution -- env -i PATH=/usr/bin:/bin HOME=/var/lib/crew/execution \
    XDG_RUNTIME_DIR=/run/user/2001 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2001/bus \
    DOCKER_HOST=unix:///run/user/2001/docker.sock "$runtime/docker" "$@"
}
loaded=$(as_execution load < /opt/crew-owned-proof/container.tar)
[[ "$loaded" =~ ^Loaded\ image\ ID:\ (sha256:[0-9a-f]{64})$ ]]
image=${BASH_REMATCH[1]}
as_execution run --pull=never --detach --name crew-owned-limits --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --memory 128m --memory-swap 128m --cpus 0.5 --pids-limit 32 "$image" sleep 120
pid=$(as_execution inspect crew-owned-limits --format '{{.State.Pid}}')
as_execution exec crew-owned-limits sh -ec \
  'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max /sys/fs/cgroup/cpu.max; grep -E "Seccomp|NoNewPrivs" /proc/1/status' \
  > /tmp/crew-owned-limits.txt
python3 - "$pid" <<'PY'
import json,sys
from pathlib import Path
process=Path('/proc')/sys.argv[1]
assert process.stat().st_uid==2001
scope=(process/'cgroup').read_text().strip()
assert scope.startswith('0::/user.slice/user-2001.slice/user@2001.service/user.slice/docker-') and scope.endswith('.scope')
lines=Path('/tmp/crew-owned-limits.txt').read_text().splitlines()
assert lines[0]=='134217728' and lines[1]=='32'
quota,period=map(int,lines[2].split()); assert quota/period==0.5
values=dict(line.split(':',1) for line in lines[3:])
assert values['NoNewPrivs'].strip()=='1' and values['Seccomp'].strip()=='2'
Path('/opt/crew-owned-proof/runtime-evidence.json').write_text(json.dumps({
 'actualRootlessContainer':True,'actualSystemdProcessScope':scope,'actualResourceLimits':True,'actualSeccomp':True}))
PY
if runuser --user crew-worker -- env -i PATH=/usr/bin:/bin DOCKER_HOST=unix:///run/user/2001/docker.sock \
    "$runtime/docker" info >/tmp/crew-worker-denied.log 2>&1; then exit 1; fi
as_execution rm --force crew-owned-limits
[[ -z $(as_execution ps -aq) ]]
runuser --user crew-execution -- env -i PATH=/usr/bin:/bin XDG_RUNTIME_DIR=/run/user/2001 \
  DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2001/bus systemctl --user disable --now crew-docker.service
systemctl stop user@2001.service
python3 /opt/crew-owned-proof/restore-storage.py
python3 /opt/crew-owned-proof/authority-import.py
python3 /opt/crew-owned-proof/capture.py
python3 - <<'PY'
import json
from pathlib import Path
base=Path('/opt/crew-owned-proof')
runtime=json.loads((base/'runtime-evidence.json').read_text())
storage=json.loads((base/'storage-evidence.json').read_text())
authorities=json.loads((base/'authority-evidence.json').read_text())
capture=json.loads((base/'capture-evidence.json').read_text())
assert storage['poolDevice']!=storage['dataDevice']!=storage['rootDevice']
print(json.dumps({'runtime':runtime,'storage':storage,'authorities':authorities,'capture':capture,'workerSocketDenied':True,
 'bootId':Path('/proc/sys/kernel/random/boot_id').read_text().strip()}))
PY
