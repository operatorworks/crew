#!/usr/bin/env bash
set -Eeuo pipefail
fail(){ printf 'Workspace allocator proof: %s\n' "$1" >&2;exit 1; }
[[ ${CREW_EPHEMERAL_ROOTLESS_PROBE:-} == 1 && ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${ImageOS:-} == ubuntu24 && $(id -u) == 0 && $# == 5 ]] || fail 'explicit owned ephemeral VM and loop identity required'
crew_mount=$1;crew_loop=$2;crew_backing=$3;crew_uuid=$4;crew_dev=$5
crew_runtime=/opt/crew-rootless-probe-29.10.1
crew_programs=$crew_runtime/quota-fixtures
crew_source=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
crew_out=${RUNNER_TEMP:?}/crew-workspace-allocator
crew_user=crew-rootless-probe
crew_uid=$(id -u "$crew_user");crew_gid=$(id -g "$crew_user")
[[ $crew_mount == /home/crew-rootless-probe/quota-work/mount && $crew_backing == "$crew_runtime/quota-backing/backing.img" && $crew_loop =~ ^/dev/loop[0-9]+$ ]] || fail 'unexpected owned fixture paths'
[[ ! -e /opt/crew && ! -e /etc/crew && ! -e /var/lib/crew && ! -e /run/crew-workspace && ! -e /etc/systemd/system/crew-workspace-allocator.service && ! -e $crew_out ]] || fail 'allocator installation paths already exist'
[[ ! -e /run/crew-job-runtime-proof ]] || fail 'runtime API fixture paths already exist'
if getent passwd 61001 >/dev/null || getent group 61001 >/dev/null || getent group 61002 >/dev/null || getent passwd crew-runtime-proof-client >/dev/null || getent group crew-runtime-proof-clients >/dev/null;then fail 'runtime API client identity already exists';fi
groupadd --gid 61001 crew-runtime-proof-clients
groupadd --gid 61002 crew-runtime-proof-worker
useradd --uid 61001 --gid 61002 --groups crew-runtime-proof-clients --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin crew-runtime-proof-client
usermod --append --groups crew-runtime-proof-clients "$crew_user"
install -d -m 0755 /run/crew-job-runtime-proof
install -d -m 0750 -o "$crew_user" -g crew-runtime-proof-clients /run/crew-job-runtime-proof/api
install -d -m 0700 -o crew-runtime-proof-client -g crew-runtime-proof-worker /run/crew-job-runtime-proof/worker
[[ ${CREW_RELAY_DATABASE_URL:-} == postgres://postgres:fixture-only@127.0.0.1:* && ! -e /opt/crew-relay-proof-source ]] || fail 'owned SQL relay fixture prerequisites missing'
install -d -m 0755 /opt/crew-relay-proof-source /opt/crew-relay-proof-source/.proof /opt/crew-relay-proof-source/.proof/bin /opt/crew-relay-proof-source/tests /opt/crew-relay-proof-source/tests/proof
for source in package.json src packages node_modules;do cp -a --reflink=auto -- "$GITHUB_WORKSPACE/$source" /opt/crew-relay-proof-source/;done
cp -a --reflink=auto -- "$GITHUB_WORKSPACE/tests/proof/job-runtime" /opt/crew-relay-proof-source/tests/proof/
for source in delegation-control-fixture.mts member-service-diagnostics.mts broker-ssh-guest.mts broker-fetch-seed.mts broker-gh-cli.mts;do install -m 0444 "$GITHUB_WORKSPACE/tests/proof/$source" "/opt/crew-relay-proof-source/tests/proof/$source";done
# broker-gh-cli.mts imports ../../deploy/vm/pins.json; stage it beside the copied proof tree.
install -d -m 0755 /opt/crew-relay-proof-source/deploy /opt/crew-relay-proof-source/deploy/vm
install -m 0444 "$GITHUB_WORKSPACE/deploy/vm/pins.json" /opt/crew-relay-proof-source/deploy/vm/pins.json
install -m 0555 "$GITHUB_WORKSPACE/.proof/bin/member-launch" /opt/crew-relay-proof-source/.proof/bin/member-launch
install -m 0555 "$GITHUB_WORKSPACE/.proof/bin/job-worker-lock" /opt/crew-relay-proof-source/.proof/bin/job-worker-lock
install -m 0555 "$GITHUB_WORKSPACE/.proof/bin/job-peer-credentials" /opt/crew-relay-proof-source/.proof/bin/job-peer-credentials
install -m 0555 "$GITHUB_WORKSPACE/.proof/bin/temporal" /opt/crew-relay-proof-source/.proof/bin/temporal
"$crew_programs/loop-identity" "$crew_loop" "$crew_backing" > /dev/null
[[ $(blkid -p -s UUID -o value "$crew_loop") == "$crew_uuid" && $(stat -c %d "$crew_mount") == "$crew_dev" ]] || fail 'owned loop identity changed'
install -d -m 0755 "$crew_out" /opt/crew/runtime/bin "$crew_programs/app/src/service" "$crew_programs/app/node_modules" "$crew_programs/app/tests/proof/rootless-quota" "$crew_programs/app/tests/proof/job-runtime" /etc/crew /var/lib/crew
install -d -m 0755 "$crew_programs/app/.proof/bin"
install -m 0555 "$GITHUB_WORKSPACE/.proof/bin/job-peer-credentials" "$crew_programs/app/.proof/bin/job-peer-credentials"
install -d -m 0700 /var/lib/crew/workspace-state /var/lib/crew/workspace-state/jobs
install -d -m 0711 /var/lib/crew/workspaces
crew_bound=0;crew_complete=0
cleanup(){
  local status=$? uncertain=0
  trap - EXIT
  if [[ -f /etc/systemd/system/crew-workspace-allocator.service ]];then systemctl stop crew-workspace-allocator.service >/dev/null 2>&1 || uncertain=1;fi
  journalctl --no-pager --unit crew-workspace-allocator.service --lines=150 > "$crew_out/allocator-unit-journal.log" 2>&1 || uncertain=1
  for trace in helper-call-trace helper-error-trace;do if [[ -f $crew_programs/$trace ]];then cp "$crew_programs/$trace" "$crew_out/$trace";fi;done
  if [[ $crew_bound == 1 ]]; then
    [[ $(stat -c %d /var/lib/crew/workspaces) == "$crew_dev" ]] && umount /var/lib/crew/workspaces || uncertain=1
  fi
  if [[ $status == 0 && $crew_complete == 1 && $uncertain == 0 ]]; then
    jq '. + {ownedPoolBindRemoved:true}' "$crew_out/result.json" > "$crew_out/result-final.json"
    mv "$crew_out/result-final.json" "$crew_out/result.json"
  else printf '{"privilegedWorkspaceAllocator":"failed","cleanupConfirmed":%s,"productionHostQualification":"unrun"}\n' "$([[ $uncertain == 0 ]]&&printf true||printf false)" > "$crew_out/result.json";status=1;fi
  chmod -R a+rX "$crew_out"
  exit "$status"
}
trap cleanup EXIT
chmod 0711 "$crew_mount"
mount --bind "$crew_mount" /var/lib/crew/workspaces
crew_bound=1
install -m 0555 "$crew_programs/job-workspace" /opt/crew/runtime/bin/job-workspace
install -m 0555 "$crew_runtime/coding-tools/node" /opt/crew/runtime/bin/node
[[ $(/opt/crew/runtime/bin/node --version) == v24.22.3 ]] || fail 'wrong pinned Node'
for source in "$GITHUB_WORKSPACE/src/service/"*.ts;do
  [[ -f $source && ! -L $source ]] || fail 'service proof source must be a regular file'
  install -m 0644 "$source" "$crew_programs/app/src/service/${source##*/}"
done
install -m 0644 "$crew_source/allocator-child.mts" "$crew_programs/app/tests/proof/rootless-quota/allocator-child.mts"
install -m 0644 "$crew_source/allocator-controller.mjs" "$crew_programs/allocator-controller.mjs"
for source in dns-capture.mjs broker-service.mjs public-freeze-fault.mjs;do
  install -m 0644 "$GITHUB_WORKSPACE/tests/proof/job-runtime/$source" "$crew_programs/$source"
done
for source in "$GITHUB_WORKSPACE/tests/proof/job-runtime/"*.mts "$GITHUB_WORKSPACE/tests/proof/job-runtime/"*.mjs;do
  [[ -f $source && ! -L $source ]] || fail 'runtime proof source must be a regular file'
  install -m 0644 "$source" "$crew_programs/app/tests/proof/job-runtime/${source##*/}"
done
/usr/bin/cc -std=c11 -O2 -Wall -Wextra -Werror -Wl,-z,relro,-z,now "$GITHUB_WORKSPACE/native/job-runtime-launch.c" -o /opt/crew/runtime/bin/job-runtime-launch
chmod 0555 /opt/crew/runtime/bin/job-runtime-launch
printf '%s\n' '{"type":"module","private":true}' > "$crew_programs/app/package.json"
/bin/bash "$GITHUB_WORKSPACE/scripts/stage-zod" "$crew_programs/app/node_modules/zod"
crew_client="$crew_programs/app/node_modules/@birbcrew/client"
install -d -m 0755 "$crew_client/dist"
install -m 0644 "$GITHUB_WORKSPACE/packages/client/package.json" "$crew_client/package.json"
install -m 0644 "$GITHUB_WORKSPACE/packages/client/dist/"*.js "$crew_client/dist/"
ln -s "$crew_programs/app" /opt/crew/current
install -m 0644 "$GITHUB_WORKSPACE/deploy/vm/crew-workspace-allocator.service" /etc/systemd/system/crew-workspace-allocator.service
crew_child_pid=$(cat "/run/user/$crew_uid/dockerd-rootless/child_pid")
[[ $crew_child_pid =~ ^[0-9]+$ && $(stat -c %u "/proc/$crew_child_pid") == "$crew_uid" ]] || fail 'rootless namespace owner mismatch'
crew_write_uid=$(awk '$1<=65534&&65534<$1+$3{print $2+65534-$1}' "/proc/$crew_child_pid/uid_map")
crew_write_gid=$(awk '$1<=65534&&65534<$1+$3{print $2+65534-$1}' "/proc/$crew_child_pid/gid_map")
cp "/proc/$crew_child_pid/uid_map" "$crew_out/actual-uid-map.txt"
cp "/proc/$crew_child_pid/gid_map" "$crew_out/actual-gid-map.txt"
/opt/crew/runtime/bin/job-workspace inspect /var/lib/crew/workspaces "$crew_dev" > "$crew_out/initial-pool.json"
/opt/crew/runtime/bin/job-workspace backing /var/lib/crew/workspaces "$crew_dev" "$crew_backing" "$crew_loop" 268435456 > "$crew_out/backing-reservation.json"
if timeout --kill-after=2s 10s fstrim --verbose /var/lib/crew/workspaces > "$crew_out/owned-pool-trim-attempt.txt" 2>&1;then crew_trim_status=0;else crew_trim_status=$?;fi
printf '%s\n' "$crew_trim_status" > "$crew_out/owned-pool-trim-status.txt"
/opt/crew/runtime/bin/job-workspace backing /var/lib/crew/workspaces "$crew_dev" "$crew_backing" "$crew_loop" 268435456 > "$crew_out/backing-after-trim.json"
python3 - "$crew_dev" "$crew_uuid" "$crew_backing" "$crew_loop" "$crew_uid" "$crew_gid" "$crew_write_uid" "$crew_write_gid" "$crew_out/initial-pool.json" <<'PY'
import json,os,sys,uuid
actual=json.load(open(sys.argv[9]));MiB=1024**2
config={'version':3,'databaseUrl':os.environ['CREW_RELAY_DATABASE_URL'],'broker':{'uid':2000,'gid':2000},'installationId':str(uuid.uuid4()),'pool':{'path':'/var/lib/crew/workspaces','device':sys.argv[1],'uuid':sys.argv[2]},
 'backing':{'path':sys.argv[3],'loopDevice':sys.argv[4],'bytes':256*MiB},'stateDirectory':'/var/lib/crew/workspace-state','helper':'/opt/crew/runtime/bin/job-workspace',
 'serviceDataPath':'/opt/crew-rootless-probe-29.10.1/quota-backing',
 'execution':dict(zip(['uid','gid','writableUid','writableGid'],map(int,sys.argv[5:9]))),
 'limits':{'bytes':32*MiB,'inodes':128,'reserveBytes':actual['availableBytes']-80*MiB,'reserveInodes':32,'maxJobs':16}}
assert config['limits']['reserveBytes']>=64*MiB
fd=os.open('/etc/crew/workspaces.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
with os.fdopen(fd,'w')as file:json.dump(config,file);file.flush();os.fsync(file.fileno())
PY
cat > "$crew_programs/pause-helper" <<'SH'
#!/bin/sh
set -eu
root=/opt/crew-rootless-probe-29.10.1/quota-fixtures
printf '%s\n' "$1" >> "$root/helper-call-trace"
if [ "$1" = prepare ];then
 mode=$(cat "$root/pause-mode")
 if [ "$mode" = after ];then /opt/crew/runtime/bin/job-workspace "$@" > "$root/paused-result.json" 2>> "$root/helper-error-trace";fi
 printf '%s\n' "$mode" > "$root/pause-observed"
 while :;do sleep 1;done
fi
exec /opt/crew/runtime/bin/job-workspace "$@" 2>> "$root/helper-error-trace"
SH
chmod 0555 "$crew_programs/pause-helper"
sha256sum /opt/crew/runtime/bin/job-workspace /opt/crew/runtime/bin/node "$crew_programs/app/src/service/"* "$crew_programs/allocator-controller.mjs" "$crew_client/package.json" "$crew_client/dist/"*.js > "$crew_out/source-and-binary-hashes.txt"
CREW_ALLOCATOR_PROOF_ROOT="$crew_programs" CREW_ALLOCATOR_PROOF_OUTPUT="$crew_out" CREW_RELAY_DATABASE_URL="$CREW_RELAY_DATABASE_URL" \
  /opt/crew/runtime/bin/node "$crew_programs/allocator-controller.mjs"
jq -e '.privilegedWorkspaceAllocator=="passed" and .allocatorUnitStopped==true and .allKnownContainersRemoved==true' "$crew_out/result.json" >/dev/null || fail 'allocator proof incomplete'
cp -a /var/lib/crew/workspace-state "$crew_out/allocator-state"
crew_complete=1
