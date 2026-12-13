#!/usr/bin/env bash
set -Eeuo pipefail
# Host-safety guard. Accept only an owned, ephemeral Ubuntu 24.04 CI host:
#   - a GitHub-hosted runner (RUNNER_ENVIRONMENT=github-hosted, ImageOS=ubuntu24), or
#   - a self-hosted runner whose image marks it disposable
#     (RUNNER_ENVIRONMENT=self-hosted, CREW_EPHEMERAL_RUNNER=1, ImageOS=ubuntu24).
# Anything else, including a developer machine, is refused.
crew_runner_environment=${RUNNER_ENVIRONMENT:-}
if [[ $crew_runner_environment == github-hosted ]]; then
  crew_owned_ephemeral_host=1
elif [[ $crew_runner_environment == self-hosted && ${CREW_EPHEMERAL_RUNNER:-} == 1 ]]; then
  crew_owned_ephemeral_host=1
else
  crew_owned_ephemeral_host=0
fi
[[ ${CREW_EPHEMERAL_VM_INSTALL:-} == 1 && ${GITHUB_ACTIONS:-} == true &&
   $crew_owned_ephemeral_host == 1 && ${ImageOS:-} == ubuntu24 && $(id -u) == 0 ]] || {
  echo "Daemon activation fixture requires an owned ephemeral Ubuntu 24.04 CI host: a GitHub-hosted runner, or a self-hosted runner with CREW_EPHEMERAL_RUNNER=1 (got RUNNER_ENVIRONMENT=${RUNNER_ENVIRONMENT:-unset}, CREW_EPHEMERAL_RUNNER=${CREW_EPHEMERAL_RUNNER:-unset}, ImageOS=${ImageOS:-unset})" >&2; exit 1;
}
[[ -n ${RUNNER_TEMP:-} && -d $RUNNER_TEMP/crew-install-fixture && ! -L $RUNNER_TEMP && ! -e /opt/crew ]]
# Hosted runners make /opt world-writable. Only this guarded disposable host
# receives the protected parent layout required on the reference VM.
[[ -d /opt && ! -L /opt && $(stat -c %u /opt) == 0 ]]
chmod 0755 /opt
crew_fixture=$RUNNER_TEMP/crew-install-fixture
cleanup() {
  local status=$?
  trap - EXIT
  journalctl --no-pager --lines=120 _UID=2001 > "$RUNNER_TEMP/crew-docker-journal.log" 2>&1 || true
  runuser --user crew-execution -- env -i PATH=/usr/bin:/bin XDG_RUNTIME_DIR=/run/user/2001 \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2001/bus \
    /usr/bin/systemctl --user disable --now crew-docker.service || status=1
  exit "$status"
}
trap cleanup EXIT
DEBIAN_FRONTEND=noninteractive apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends uidmap dbus-user-session iptables slirp4netns apparmor
export CREW_VM_FIXTURE=$crew_fixture
/usr/bin/python3 - <<'PY'
import hashlib,json,os,shutil
from pathlib import Path
root=Path(os.environ['CREW_VM_FIXTURE']);manifest=json.loads((root/'var/lib/crew/deployment.json').read_text())
runtime=Path(manifest['runtime'])
for parent in reversed([runtime,*runtime.parents]):
 if not parent.exists():parent.mkdir(mode=0o755)
for name,digest in manifest['tools'].items():
 source=root/runtime.relative_to('/')/name
 assert hashlib.file_digest(source.open('rb'),'sha256').hexdigest()==digest
 shutil.copyfile(source,runtime/name);(runtime/name).chmod(0o555)
for name,digest in manifest['managedFiles'].items():
 source=root/name;assert hashlib.sha256(source.read_bytes()).hexdigest()==digest
 target=Path('/')/name;target.parent.mkdir(parents=True,exist_ok=True,mode=0o755)
 if target.exists():assert target.read_bytes()==source.read_bytes()
 else:shutil.copyfile(source,target);target.chmod(0o644)
for name in ['subuid','subgid']:
 path=Path('/etc')/name
 ends=[int(fields[1])+int(fields[2]) for line in path.read_text().splitlines() if line and not line.startswith('#') for fields in [line.split(':')]]
 start=((max([1000000,*ends])+65535)//65536)*65536
 Path(os.environ['CREW_VM_FIXTURE'],name+'-start').write_text(str(start))
PY
crew_uid_start=$(cat "$crew_fixture/subuid-start")
crew_gid_start=$(cat "$crew_fixture/subgid-start")
for attempt in 1 2; do
  /usr/bin/python3 deploy/vm/rootless.py --subuid-start "$crew_uid_start" --subgid-start "$crew_gid_start" --apply
done
crew_docker=$(python3 -c 'import json;print(json.load(open("/var/lib/crew/deployment.json"))["runtime"]+"/docker")')
as_execution() {
  runuser --user crew-execution -- env -i PATH=/usr/bin:/bin HOME=/var/lib/crew/execution \
    DOCKER_HOST=unix:///run/user/2001/docker.sock "$crew_docker" "$@"
}
crew_image='node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496'
as_execution pull "$crew_image" > "$RUNNER_TEMP/crew-docker-pull.log" 2>&1
as_execution run --rm --name crew-install-limits --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --memory 128m --memory-swap 128m --cpus 0.5 --pids-limit 32 \
  "$crew_image" sh -ec 'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max /sys/fs/cgroup/cpu.max' > "$RUNNER_TEMP/crew-docker-limits.txt"
python3 - "$RUNNER_TEMP/crew-docker-limits.txt" <<'PY'
import sys
from pathlib import Path
memory,pids,cpu=Path(sys.argv[1]).read_text().splitlines()
quota,period=map(int,cpu.split())
assert memory=='134217728' and pids=='32' and quota/period==0.5
PY
if runuser --user crew-worker -- env -i PATH=/usr/bin:/bin DOCKER_HOST=unix:///run/user/2001/docker.sock \
  "$crew_docker" info > "$RUNNER_TEMP/crew-worker-docker-denied.log" 2>&1; then
  echo 'Worker unexpectedly accessed the execution daemon' >&2; exit 1
fi
[[ $(as_execution ps -aq | wc -l) == 0 ]]
printf '%s\n' 'Actual account-owned user daemon installed twice; configured memory/PID/CPU limits read back; worker socket access denied. Adversarial isolation remains a separate qualification.'
