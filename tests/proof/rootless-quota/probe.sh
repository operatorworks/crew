#!/usr/bin/env bash
# Owned ephemeral-VM experiment only. Does not authorize a production allocator.
set -euo pipefail
fail(){ printf 'Rootless quota probe: %s\n' "$1" >&2;exit 1; }
[[ ${CREW_EPHEMERAL_ROOTLESS_PROBE:-} == 1 && ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${ImageOS:-} == ubuntu24 && $(id -u) == 0 ]] || fail 'explicit owned ephemeral-VM fixture context required'
crew_user=crew-rootless-probe
crew_user_home=/home/crew-rootless-probe
crew_uid=$(id -u "$crew_user")
crew_root=/opt/crew-rootless-probe-29.10.1
crew_run="/run/user/$crew_uid"
crew_source=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
crew_out="${RUNNER_TEMP:?}/crew-rootless-quota"
crew_programs="$crew_root/quota-fixtures"
crew_backing="$crew_root/quota-backing"
crew_work="$crew_user_home/quota-work"
crew_mount="$crew_work/mount"
crew_disk="$crew_backing/backing.img"
crew_initial_user_ns=$(readlink /proc/self/ns/user)
crew_image='node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496'
[[ ! -e $crew_out && ! -e $crew_programs && ! -e $crew_work && ! -e $crew_backing ]] || fail 'fixture state exists; use a fresh VM'
jq -e '.prerequisite=="passed" and .rootlessSocket==true and .cgroupV2Delegation==true' "$RUNNER_TEMP/crew-rootless-prerequisites/result.json" >/dev/null || fail 'rootless prerequisites not passed'
jq -e '.adverseLocalRuntime=="passed"' "$RUNNER_TEMP/crew-rootless-adverse/result.json" >/dev/null || fail 'adverse runtime probes not passed on this VM'
# Missing tools are a failed prerequisite; package installation belongs in the
# guarded disposable-VM setup step, never in an operator/production session.
for tool in mkfs.ext4 tune2fs chattr setquota quotaon repquota losetup mount umount findmnt blkid fallocate flock udevadm python3;do command -v "$tool" >/dev/null || fail "missing required fixture tool: $tool";done
[[ -c /dev/loop-control ]] || fail 'loop-control unavailable; no fallback device'
as_exec(){ runuser --user "$crew_user" -- env -i HOME="$crew_user_home" USER="$crew_user" LOGNAME="$crew_user" PATH="$crew_root/bin:/usr/sbin:/usr/bin:/sbin:/bin" XDG_RUNTIME_DIR="$crew_run" DBUS_SESSION_BUS_ADDRESS="unix:path=$crew_run/bus" DOCKER_HOST="unix://$crew_run/docker.sock" "$@"; }
# Quota visibility needs the daemon MOUNT context. Docker29 may detach its netns;
# no network namespace entry or host network operations are needed here.
context(){ as_exec sh -c 'cd "$HOME"; exec dockerd-rootless-setuptool.sh -- nsenter "$@"' crew-quota-context timeout --kill-after=2s 10s "$@"; }
as_exec docker info --format '{{json .}}' | jq -e '(.SecurityOptions|any(startswith("name=rootless"))) and .CgroupVersion=="2" and .CgroupDriver=="systemd"' >/dev/null || fail 'wrong runtime'
[[ -S $crew_run/docker.sock && $(stat -c %u "$crew_run/docker.sock") == "$crew_uid" ]] || fail 'wrong rootless socket'
install -d -m 0755 "$crew_out" "$crew_programs"
install -d -m 0700 "$crew_backing"
install -d -m 0700 -o "$crew_user" -g "$crew_user" "$crew_work"
install -d -m 0755 -o "$crew_user" -g "$crew_user" "$crew_mount"
install -d -m 0777 "$crew_work/build"
for source in project-boundary.c quota-accounting.c loop-identity.c quota-fixture.mjs;do install -m 0644 "$crew_source/$source" "$crew_programs/$source";done
install -m 0644 "$GITHUB_WORKSPACE/native/job-workspace.c" "$crew_programs/job-workspace.c"
sha256sum "$crew_programs/"* > "$crew_out/source-inputs.sha256"
dpkg-query -W -f='${Package}\t${Version}\n' e2fsprogs quota util-linux libc6 linux-image-generic > "$crew_out/os-tools.txt" 2>&1 || true
uname -a > "$crew_out/kernel.txt"
mkfs.ext4 -V > "$crew_out/mkfs-version.txt" 2>&1
setquota --version > "$crew_out/quota-version.txt" 2>&1
losetup --version > "$crew_out/losetup-version.txt"
as_exec docker image inspect "$crew_image" > "$crew_out/image.json"
crew_containers=();crew_loop='';crew_uuid='';crew_fs_dev='';crew_image_owned=0;crew_mounted=0;crew_complete=0;crew_phase=compile
mount_identity(){
 findmnt --json --mountpoint "$crew_mount" --output SOURCE,TARGET,FSTYPE,UUID,OPTIONS,MAJ:MIN > "$crew_out/current-mount.json"
 python3 - "$crew_out/current-mount.json" "$crew_mount" "$crew_loop" "$crew_uuid" <<'PY'
import json,sys
rows=json.load(open(sys.argv[1]))['filesystems'];assert len(rows)==1
m=rows[0];assert m['target']==sys.argv[2] and m['source']==sys.argv[3] and m['fstype']=='ext4' and m['uuid']==sys.argv[4]
assert {'rw','nodev','nosuid','prjquota'}<=set(m['options'].split(','))
PY
}
cleanup(){
 local status=$? uncertain=0
 trap - EXIT
 for name in "${crew_containers[@]}";do
  as_exec timeout --kill-after=2s 5s docker logs --tail 200 "$name" > "$crew_out/$name.final.log" 2>&1 || true
  as_exec timeout --kill-after=2s 5s docker inspect "$name" > "$crew_out/$name.final.inspect.json" 2>&1 || true
  as_exec timeout --kill-after=2s 10s docker rm --force "$name" >/dev/null 2>&1 || uncertain=1
 done
 # Recover a handle only by the unique owned backing file, then verify its
 # kernel backing inode/device before any detach. Never use --detach-all.
 if [[ $crew_loop == '' && $crew_image_owned == 1 ]];then
  local recovered
  recovered=$(losetup --associated "$crew_disk" --noheadings --output NAME) || uncertain=1
  if [[ -n $recovered ]];then
   if [[ $recovered =~ ^/dev/loop[0-9]+$ ]];then crew_loop=$recovered;printf '%s\n' "$crew_loop" > "$crew_out/recovered-owned-loop.txt";else uncertain=1;fi
  fi
 fi
 if [[ -e $crew_disk && $crew_image_owned == 0 ]];then uncertain=1;fi
 # Detect the narrow interruption window after mount succeeds but before the
 # shell records success. A different mount is never unmounted or adopted.
 if [[ $crew_mounted == 0 ]] && findmnt --mountpoint "$crew_mount" >/dev/null 2>&1;then
  if [[ $crew_loop != '' && $crew_uuid != '' ]] && mount_identity;then crew_mounted=1;else uncertain=1;fi
 fi
 if [[ $crew_mounted == 1 ]];then
  if [[ $uncertain == 0 ]] && "$crew_programs/loop-identity" "$crew_loop" "$crew_disk" > "$crew_out/cleanup-loop-before.json" 2>&1 && mount_identity;then
   cp "$crew_out/current-mount.json" "$crew_out/cleanup-mount-before.json"
   if timeout --kill-after=2s 10s umount "$crew_mount";then crew_mounted=0;else uncertain=1;fi
  else uncertain=1;fi
 fi
 if [[ $crew_loop != '' && $crew_mounted == 0 && $uncertain == 0 ]];then
  # No detach while the daemon's mount context still sees this filesystem.
  local seen
  seen=$(context stat -c %d "$crew_mount") || uncertain=1
  if [[ $seen == "$crew_fs_dev" && $crew_fs_dev != '' ]];then uncertain=1;fi
  if [[ $uncertain == 0 ]] && "$crew_programs/loop-identity" "$crew_loop" "$crew_disk" > "$crew_out/cleanup-loop-owned.json" 2>&1;then
   timeout --kill-after=2s 10s losetup --detach "$crew_loop" || uncertain=1
   udevadm settle --timeout=10 || uncertain=1
   local associated
   associated=$(losetup --associated "$crew_disk" --noheadings --output NAME) || uncertain=1
   [[ -z $associated ]] || uncertain=1
  else uncertain=1;fi
 fi
 if [[ $crew_image_owned == 1 && $crew_mounted == 0 && $uncertain == 0 ]];then
  python3 - "$crew_disk" "$crew_out/backing-ownership.json" <<'PY' || uncertain=1
import json,os,stat,sys
p=sys.argv[1];expected=json.load(open(sys.argv[2]));s=os.stat(p,follow_symlinks=False)
assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and s.st_nlink==1 and s.st_dev==expected['device'] and s.st_ino==expected['inode'] and 0<=s.st_size<=268435456
os.unlink(p)
PY
 fi
 if [[ $uncertain == 0 && $crew_mounted == 0 && $crew_image_owned == 1 ]];then
  printf '%s\n' '{"knownContainersRemoved":true,"ownedMountRemoved":true,"ownedLoopAssociationRemoved":true,"ownedImageRemoved":true}' > "$crew_out/cleanup.json"
 fi
 if [[ $status == 0 && $uncertain == 0 && $crew_complete == 1 ]];then
  printf '%s\n' '{"hostedWorkspaceQuotaExperiment":"passed","ext4ProjectByteEDQUOT":true,"inodeEDQUOT":true,"independentSiblingWrites":true,"persistentWorkspaceAcrossOperations":true,"inheritedProjectMetadata":true,"projectAndInheritanceMutationDenied":true,"actualKernelQuotaAccounting":true,"hostedPrivilegedAllocatorAuthority":"passed","hostedGlobalDiskAdmissionAndReservation":"passed","hostedAllocatorCrashRecoveryAndIDReuse":"passed","productionHostQualification":"unrun","fullWP4Qualification":"unrun"}' > "$crew_out/result.json"
 else printf '{"hostedWorkspaceQuotaExperiment":"failed","phase":"%s","cleanupUncertain":%s,"fullWP4Qualification":"unrun"}\n' "$crew_phase" "$([[ $uncertain == 0 ]]&&printf false||printf true)" > "$crew_out/result.json";status=1;fi
 exit "$status"
}
trap cleanup EXIT
create(){
 local name=$1;shift
 as_exec timeout --kill-after=2s 10s docker inspect "$name" >/dev/null 2>&1 && fail 'preexisting fixture container'
 local id
 crew_containers+=("$name");printf '%s pending\n' "$name" >> "$crew_out/handles.txt"
 id=$(as_exec timeout --kill-after=2s 15s docker create --name "$name" --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --memory 256m --memory-swap 256m --cpus 1 --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev,size=64m --env HOME=/workspace/home --env NODE_OPTIONS= --env NODE_PATH= --env NODE_USE_ENV_PROXY=0 --env HTTP_PROXY= --env HTTPS_PROXY= --env ALL_PROXY= --env NO_PROXY= --mount "type=bind,source=$crew_programs,target=/probe,readonly" "$@")
 printf '%s %s\n' "$name" "$id" >> "$crew_out/handles.txt"
}
settle(){
 local name=$1 code
 as_exec timeout --kill-after=2s 10s docker start "$name" >/dev/null
 code=$(as_exec timeout --kill-after=2s 60s docker wait "$name")
 as_exec docker logs "$name" > "$crew_out/$name.log" 2>&1
 as_exec docker inspect "$name" > "$crew_out/$name.inspect.json"
 [[ $code == 0 ]] || fail "fixture $name failed"
 jq -e '.[0].State|.Running==false and .Pid==0 and .ExitCode==0 and .OOMKilled==false' "$crew_out/$name.inspect.json" >/dev/null || fail 'uncertain container outcome'
}
for program in project-boundary quota-accounting loop-identity job-workspace;do
 create "crew-quota-build-$program" --mount "type=bind,source=$crew_work/build,target=/build" "$crew_image" cc -static -O2 -Wall -Wextra -Werror -o "/build/$program" "/probe/$program.c"
 settle "crew-quota-build-$program"
 install -m 0555 "$crew_work/build/$program" "$crew_programs/$program"
done
sha256sum "$crew_programs/project-boundary" "$crew_programs/quota-accounting" "$crew_programs/loop-identity" > "$crew_out/compiled-programs.sha256"
crew_phase=owned-loop-filesystem
python3 - "$crew_disk" "$crew_out/backing-ownership.json" <<'PY'
import json,os,sys
parent=os.path.dirname(sys.argv[1]);s=os.statvfs(parent)
assert s.f_bavail*s.f_frsize>=1024**3,'less than 1GiB free before bounded allocation'
fd=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
try:
 s=os.fstat(fd);json.dump({'device':s.st_dev,'inode':s.st_ino,'size':268435456},open(sys.argv[2],'x'))
 os.fsync(fd)
finally:os.close(fd)
PY
crew_image_owned=1
fallocate --length 268435456 "$crew_disk"
crew_loop=$(flock "$crew_backing/allocate.lock" losetup --find --show --nooverlap "$crew_disk")
[[ $crew_loop =~ ^/dev/loop[0-9]+$ ]] || fail 'unexpected loop handle'
printf '%s\n' "$crew_loop" > "$crew_out/owned-loop.txt"
"$crew_programs/loop-identity" "$crew_loop" "$crew_disk" > "$crew_out/loop-identity.json"
crew_loop_minor=$(jq -r .loopMinor "$crew_out/loop-identity.json")
# A loop discard would punch holes in the physically reserved backing file.
# Change only the independently verified new fixture device, never its parent.
crew_discard_path="/sys/dev/block/7:$crew_loop_minor/queue/discard_max_bytes"
printf '0\n' > "$crew_discard_path"
[[ $(cat "$crew_discard_path") == 0 ]] || fail 'owned loop discard remains enabled'
cat "$crew_discard_path" > "$crew_out/loop-discard-max-bytes.txt"
crew_uuid=$(cat /proc/sys/kernel/random/uuid)
printf '%s\n' "$crew_uuid" > "$crew_out/expected-uuid.txt"
# Only the just-created, independently verified owned loop is ever formatted.
timeout --kill-after=2s 30s mkfs.ext4 -F -b 4096 -I 256 -m 0 -O quota,project -E quotatype=prjquota,lazy_itable_init=0,lazy_journal_init=0,nodiscard -U "$crew_uuid" "$crew_loop" > "$crew_out/mkfs.log" 2>&1
printf '0\n' > "$crew_discard_path"
[[ $(cat "$crew_discard_path") == 0 ]] || fail 'owned loop discard changed during formatting'
[[ $(blkid -p -s UUID -o value "$crew_loop") == "$crew_uuid" ]] || fail 'formatted filesystem identity mismatch'
"$crew_programs/loop-identity" "$crew_loop" "$crew_disk" > "$crew_out/loop-before-mount.json"
mount --types ext4 --options prjquota,nodev,nosuid,nodiscard "$crew_loop" "$crew_mount"
crew_mounted=1
mount_identity;cp "$crew_out/current-mount.json" "$crew_out/mount.json"
tune2fs -l "$crew_loop" > "$crew_out/filesystem-superblock.txt"
# Print-state may return the enabled-quota count. Record its status; the actual
# acceptance gate is kernel accounting plus fsynced byte/inode EDQUOT below.
if quotaon --print-state --project "$crew_mount" > "$crew_out/quota-state.txt" 2>&1; then
  crew_print_status=0
else crew_print_status=$?; fi
printf '%s\n' "$crew_print_status" > "$crew_out/quota-state-command-status.txt"
crew_fs_dev=$(stat -c %d "$crew_mount")
crew_marker="crew-quota-$(printf '%s' "${GITHUB_RUN_ID:-fixture}:$$" | sha256sum | cut -c1-8)"
crew_phase=privileged-allocator
/bin/bash "$crew_source/allocator-probe.sh" "$crew_mount" "$crew_loop" "$crew_disk" "$crew_uuid" "$crew_fs_dev"
crew_phase=owned-loop-filesystem
for role in a b;do
 if [[ $role == a ]];then project=10001;hard=32768;else project=10002;hard=16384;fi
 install -d -m 0777 "$crew_mount/job-$role"
 chattr -p "$project" +P "$crew_mount/job-$role"
 setquota -P "$project" 0 "$hard" 0 128 "$crew_mount"
 printf '%s:%s\n' "$crew_marker" "$project" > "$crew_mount/job-$role/.quota-marker"
 sibling=$([[ $role == a ]]&&printf b||printf a)
 ln -s "$crew_mount/job-$sibling/.quota-marker" "$crew_mount/job-$role/sibling-escape"
 "$crew_programs/quota-accounting" "$crew_mount" "$project" "$crew_fs_dev" > "$crew_out/quota-$role-initial.json"
done
crew_phase=daemon-mount-visibility
crew_child_pid=$(cat "$crew_run/dockerd-rootless/child_pid")
[[ $crew_child_pid =~ ^[0-9]+$ && $(stat -c %u "/proc/$crew_child_pid") == "$crew_uid" ]] || fail 'wrong rootless context owner'
crew_host_mount_ns=$(readlink /proc/self/ns/mnt)
crew_daemon_mount_ns=$(context readlink /proc/self/ns/mnt)
[[ $crew_daemon_mount_ns != "$crew_host_mount_ns" && $crew_daemon_mount_ns == "$(readlink "/proc/$crew_child_pid/ns/mnt")" ]] || fail 'wrong daemon mount context'
[[ $(context stat -c %d "$crew_mount/job-a") == "$crew_fs_dev" ]] || fail 'new quota filesystem did not propagate into daemon mount context'
[[ $(context cat "$crew_mount/job-a/.quota-marker") == "$crew_marker:10001" ]] || fail 'daemon sees stale or wrong workspace'
printf '{"hostMountNamespace":"%s","daemonMountNamespace":"%s","filesystemDevice":%s,"markerVisible":true}\n' "$crew_host_mount_ns" "$crew_daemon_mount_ns" "$crew_fs_dev" > "$crew_out/daemon-mount-visibility.json"
run_job(){
 local role=$1 phase=$2 project sibling state
 if [[ $role == a ]];then project=10001;sibling=b;else project=10002;sibling=a;fi
 state="$crew_work/result-$role-$phase";install -d -m 0777 "$state"
 create "crew-quota-$role-$phase" --mount "type=bind,source=$crew_mount/job-$role,target=/workspace" --mount "type=bind,source=$state,target=/state" --env "CREW_INITIAL_USER_NAMESPACE=$crew_initial_user_ns" --env "CREW_PROJECT=$project" --env "CREW_PHASE=$phase" --env "CREW_MARKER=$crew_marker" --env "CREW_DEVICE=$crew_fs_dev" --env "CREW_LOOP_MINOR=$crew_loop_minor" --env "CREW_RAW_DEVICE=$crew_loop" --env "CREW_SIBLING_PATH=$crew_mount/job-$sibling/.quota-marker" "$crew_image" node /probe/quota-fixture.mjs
 settle "crew-quota-$role-$phase"
 cp "$state/result.json" "$crew_out/job-$role-$phase.json"
}
account(){ "$crew_programs/quota-accounting" "$crew_mount" "$2" "$crew_fs_dev" > "$crew_out/quota-$1-$3.json"; }
crew_phase=project-boundary
run_job a metadata;run_job b metadata
account a 10001 metadata;account b 10002 metadata
crew_phase=inode-enforcement
run_job a inode-fill
account a 10001 inode-full
run_job b write-before
account b 10002 before
run_job a inode-reclaim
account a 10001 inode-reclaimed
crew_phase=byte-enforcement
run_job a fill
account a 10001 full
account b 10002 before-sibling
run_job b write-after
account b 10002 after-sibling
account a 10001 after-sibling
run_job b fill
account b 10002 full
run_job a retry
account a 10001 retry
crew_phase=persistent-workspace
run_job a persistent-verify;run_job b persistent-verify
account a 10001 final;account b 10002 final
repquota --project --no-names --verbose "$crew_mount" > "$crew_out/repquota-final.txt"
python3 - "$crew_out" <<'PY'
import json,sys
from pathlib import Path
p=Path(sys.argv[1]);get=lambda n:json.loads((p/n).read_text())
for role,project,hard in [('a',10001,32768),('b',10002,16384)]:
 for f in p.glob(f'quota-{role}-*.json'):
  q=get(f.name);assert q['project']==project and q['blockHardKiB']==hard and q['blockSoftKiB']==0 and q['inodeHard']==128 and q['inodeSoft']==0
  assert 0<=q['spaceBytes']<=hard*1024 and 0<q['inodes']<=128
  assert q['filesystemFreeBlocks']*q['blockSize']>=128*1024*1024,'backing FS too full to attribute EDQUOT to project quota'
 full=get(f'quota-{role}-full.json');assert (hard-4096)*1024<=full['spaceBytes']<=hard*1024
 assert get(f'job-{role}-fill.json')['quota']['code']=='EDQUOT'
 assert get(f'job-{role}-persistent-verify.json')['boundary']['persistedProjectMetadata']
assert get('quota-a-inode-full.json')['inodes']==128
assert get('quota-a-inode-full.json')['spaceBytes']<4*1024*1024,'inode EDQUOT confounded by byte limit'
assert get('quota-a-inode-reclaimed.json')['inodes']<32
before=get('quota-b-before-sibling.json');after=get('quota-b-after-sibling.json')
assert after['spaceBytes']-before['spaceBytes']>=8*1024*1024
assert get('job-b-write-after.json')['fsyncSuccesses']==8
assert get('quota-a-after-sibling.json')['spaceBytes']==get('quota-a-full.json')['spaceBytes']
assert get('job-a-retry.json')['quota']['code']=='EDQUOT'
PY
crew_complete=1
printf '%s\n' 'Owned-loop quota cases settled; cleanup must succeed. Production allocator/global admission/crash gates remain unrun.'
