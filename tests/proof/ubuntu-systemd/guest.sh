#!/usr/bin/env bash
set -Eeuo pipefail
trap 'journalctl --no-pager -n 40 _UID=2001 >&2; dmesg | tail -n 30 >&2' ERR
[[ $(cat /proc/1/comm) == systemd ]]
[[ $(stat -fc %T /sys/fs/cgroup) == cgroup2fs ]]
python3 - <<'PY'
import ctypes,hashlib,json,subprocess
from pathlib import Path
library=ctypes.CDLL(None,use_errno=True)
assert library.syscall(444,0,0,1)>=4
deployment=json.loads(Path('/var/lib/crew/deployment.json').read_text())
broker_pins=Path('/etc/crew/public/broker-tools.json').read_bytes()
assert hashlib.sha256(broker_pins).hexdigest()==deployment['managedFiles']['etc/crew/public/broker-tools.json']
broker_pins=json.loads(broker_pins)
for name,version in broker_pins['systemPackages'].items():
    assert subprocess.check_output(['dpkg-query','-W','-f=${Version}',name],text=True)==version
github=Path('/usr/bin/gh')
assert github.is_file() and not github.is_symlink() and github.stat().st_uid==0 and github.stat().st_mode&0o777==0o555
assert hashlib.sha256(github.read_bytes()).hexdigest()==deployment['tools']['gh']==deployment['managedFiles']['usr/bin/gh']
assert subprocess.check_output([str(github),'--version'],text=True).startswith('gh version '+broker_pins['githubCliVersion']+' ')
assert subprocess.check_output(['/usr/bin/git','--version'],text=True).strip()=='git version '+broker_pins['systemPackages']['git'].split(':',1)[-1].split('-',1)[0]
subprocess.run(['/usr/bin/ssh','-V'],check=True,capture_output=True)
PY
mountpoint -q /sys/kernel/security || mount -t securityfs securityfs /sys/kernel/security
grep -q apparmor /sys/kernel/security/lsm
if [[ ${1:-} != finish-reboot ]]; then
python3 /opt/crew-owned-proof/accounts.py --root / --apply
python3 /opt/crew-owned-proof/accounts.py --root / --apply
python3 /opt/crew-owned-proof/temporal-credentials.py
python3 /opt/crew-owned-proof/storage.py
python3 /opt/crew-owned-proof/storage-lock.py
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
"$runtime/node" /opt/crew-owned-proof/authority-programs/tests/proof/ubuntu-systemd/capture-host.mts
python3 /opt/crew-owned-proof/capture.py
python3 /opt/crew-owned-proof/restore-stage.py
python3 /opt/crew-owned-proof/restore-state.py
python3 /opt/crew-owned-proof/restore-databases.py
"$runtime/node" /opt/crew-owned-proof/authority-programs/tests/proof/ubuntu-systemd/capture-artifacts.mts
"$runtime/node" /opt/crew-owned-proof/authority-programs/tests/proof/ubuntu-systemd/capture-operator.mts
if [[ ${1:-} == live || ${1:-} == live-reboot ]]; then
  "$runtime/node" /opt/crew-owned-proof/capture-live.mjs
  systemctl start crew-backup-status.service crew-backup-recover.service
  if [[ -f /opt/crew-owned-proof/active-source-workload.json ]]; then
    "$runtime/node" /opt/crew-owned-proof/source-workload.mjs stop-before
  fi
  systemctl start crew-backup-capture.service
  systemctl start crew-backup-status.service crew-backup-recover.service
  if [[ -f /opt/crew-owned-proof/active-source-workload.json ]]; then
    "$runtime/node" /opt/crew-owned-proof/source-workload.mjs stop-check
  fi
  python3 - <<'PY'
import json,os,subprocess
from pathlib import Path
base=Path('/opt/crew-owned-proof')
evidence=json.loads((base/'live-source-evidence.json').read_text())
records=[json.loads((path/'sealed.json').read_text()) for path in Path('/var/lib/crew/backup-capture/runs').iterdir()]
expected=3 if (base/'encryption-failure.json').exists() else 2
assert len(records)==expected and len({record['generation'] for record in records})==expected
assert evidence['generation'] in {record['generation'] for record in records}
for name in ['capture','recover','status']:
 result=subprocess.run(['systemctl','show','crew-backup-'+name+'.service','--property=Result,ExecMainStatus'],capture_output=True,text=True,check=True)
 assert 'Result=success' in result.stdout and 'ExecMainStatus=0' in result.stdout
evidence.update(actualCaptureRecoverStatusUnits=True,installedCliSealedAnotherGeneration=True)
if (base/'active-source-workload.json').exists():
 assert json.loads((base/'source-workload-evidence.json').read_text())['activeStop']=='passed'
 evidence['activeNativeAndWatchWorkload']='native_running_pause_and_stop'
with (base/'live-source-evidence.json').open('w') as f:
 os.fchmod(f.fileno(),0o600);json.dump(evidence,f)
PY
  python3 /opt/crew-owned-proof/capture-interruption.py
  if [[ ${1:-} == live-reboot ]]; then
    python3 /opt/crew-owned-proof/capture-interruption.py prepare-reboot
    exit 0
  fi
fi
else
  python3 /opt/crew-owned-proof/capture-interruption.py finish-reboot
fi
python3 - <<'PY'
import json
from pathlib import Path
base=Path('/opt/crew-owned-proof')
runtime=json.loads((base/'runtime-evidence.json').read_text())
storage=json.loads((base/'storage-evidence.json').read_text())
authorities=json.loads((base/'authority-evidence.json').read_text())
capture=json.loads((base/'capture-evidence.json').read_text())
host_lifecycle=json.loads((base/'host-lifecycle-evidence.json').read_text())
host_artifacts=json.loads((base/'host-artifact-evidence.json').read_text())
operator_guards=json.loads((base/'operator-guard-evidence.json').read_text())
temporal_credentials=json.loads((base/'temporal-credential-evidence.json').read_text())
assert storage['poolDevice']!=storage['dataDevice']!=storage['rootDevice']
result={'runtime':runtime,'storage':storage,'authorities':authorities,'capture':capture,'hostLifecycle':host_lifecycle,'hostArtifacts':host_artifacts,'operatorGuards':operator_guards,'temporalCredentials':temporal_credentials,'workerSocketDenied':True,
 'bootId':Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
 'machineId':Path('/etc/machine-id').read_text().strip()}
live=base/'live-source-evidence.json'
if live.exists(): result['liveSource']=json.loads(live.read_text())
workload=base/'source-workload-evidence.json'
if workload.exists(): result['sourceWorkload']=json.loads(workload.read_text())
encryption=base/'source-encryption-evidence.json'
if encryption.exists(): result['sourceEncryption']=json.loads(encryption.read_text())
result['restoreStage']=json.loads((base/'restore-stage-evidence.json').read_text())
result['restoreState']=json.loads((base/'restore-state-evidence.json').read_text())
result['restoreDatabases']=json.loads((base/'restore-databases-evidence.json').read_text())
print(json.dumps(result))
PY
