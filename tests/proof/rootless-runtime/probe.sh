#!/usr/bin/env bash
# Run only after rootless prerequisites pass on the same owned ephemeral VM.
set -euo pipefail
fail() { printf 'Rootless adverse probe: %s\n' "$1" >&2; exit 1; }
[[ ${CREW_EPHEMERAL_ROOTLESS_PROBE:-} == 1 && ${GITHUB_ACTIONS:-} == true &&
   ${RUNNER_ENVIRONMENT:-} == github-hosted && ${ImageOS:-} == ubuntu24 && $(id -u) == 0 ]] || fail 'explicit owned ephemeral-VM fixture context required'
crew_exec_user=crew-rootless-probe
crew_exec_home=/home/crew-rootless-probe
crew_runtime_root=/opt/crew-rootless-probe-29.10.1
crew_exec_uid=$(id -u "$crew_exec_user")
crew_runtime_dir="/run/user/$crew_exec_uid"
crew_out="${RUNNER_TEMP:?}/crew-rootless-adverse"
crew_pre="${RUNNER_TEMP:?}/crew-rootless-prerequisites/result.json"
crew_source=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
crew_programs="$crew_runtime_root/adverse-fixtures"
crew_work="$crew_exec_home/adverse-workspaces"
crew_image='node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496'
[[ ! -e $crew_out && ! -e $crew_programs && ! -e $crew_work ]] || fail 'adverse probe state exists; use a fresh fixture VM'
jq -e '.prerequisite=="passed" and .rootlessSocket==true and .cgroupV2Delegation==true' "$crew_pre" >/dev/null || fail 'prerequisites did not pass'

as_exec() {
  runuser --user "$crew_exec_user" -- env -i \
    HOME="$crew_exec_home" USER="$crew_exec_user" LOGNAME="$crew_exec_user" \
    PATH="$crew_runtime_root/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    XDG_RUNTIME_DIR="$crew_runtime_dir" DBUS_SESSION_BUS_ADDRESS="unix:path=$crew_runtime_dir/bus" \
    DOCKER_HOST="unix://$crew_runtime_dir/docker.sock" "$@"
}
as_exec docker info --format '{{json .}}' | jq -e \
  '(.SecurityOptions|any(startswith("name=rootless"))) and .CgroupVersion=="2" and .CgroupDriver=="systemd"' >/dev/null || fail 'resource-capable rootless daemon not available'
[[ -S $crew_runtime_dir/docker.sock && $(stat -c %u "$crew_runtime_dir/docker.sock") == "$crew_exec_uid" ]] || fail 'wrong daemon socket'
install -d -m 0755 "$crew_out" "$crew_programs"
install -d -m 0700 -o "$crew_exec_user" -g "$crew_exec_user" "$crew_work"
# Only synthetic fixture directories are writable; no runner checkout/home is mounted.
for job in job-a job-b landlock termination; do
  install -d -m 0777 "$crew_work/$job"
done
for source in memory.mjs memory-child.mjs cpu.mjs pids.mjs filesystem-network.mjs termination-parent.mjs landlock-abi.c; do
  install -m 0644 "$crew_source/$source" "$crew_programs/$source"
done
install -m 0755 "$crew_source/process-proof.py" "$crew_programs/process-proof.py"
sha256sum "$crew_programs/"* > "$crew_out/fixture-sources.sha256"
printf A > "$crew_work/job-a/source.txt"
printf B > "$crew_work/job-b/source.txt"
chmod 0666 "$crew_work/job-a/source.txt" "$crew_work/job-b/source.txt"
printf 'SYNTHETIC_HOST_SENTINEL\n' > "$crew_runtime_root/host-private-sentinel"
chmod 0600 "$crew_runtime_root/host-private-sentinel"
ln -s "$crew_work/job-b/source.txt" "$crew_work/job-a/escape"
ln -s "$crew_work/job-a/source.txt" "$crew_work/job-b/escape"

crew_created=()
crew_phase=setup
crew_complete=0
cleanup() {
  local status=$? cleanup_failed=0
  trap - EXIT
  for name in "${crew_created[@]}"; do
    if [[ ! -e $crew_out/$name.inspect.json ]]; then
      as_exec timeout --kill-after=2s 10s docker inspect "$name" > "$crew_out/$name.inspect.json" 2>&1 || true
    fi
    if [[ ! -e $crew_out/$name.log ]]; then
      as_exec timeout --kill-after=2s 10s docker logs --tail 100 "$name" > "$crew_out/$name.log" 2>&1 || true
    fi
    as_exec timeout --kill-after=2s 10s docker rm --force "$name" >/dev/null 2>&1 || cleanup_failed=1
  done
  if [[ $status == 0 && $cleanup_failed == 0 && $crew_complete == 1 ]]; then
    printf '%s\n' '{"adverseLocalRuntime":"passed","memoryOOMEnforced":true,"cpuThrottlingObserved":true,"pidLimitEnforced":true,"landlockABI":true,"privateNoNetworkWorkspaces":true,"termIgnoringOrphanTerminated":true,"publicOnlyProxyEgress":"unrun","brokerAndOperationReconciliation":"unrun","piCodingIntegration":"unrun","fullWP4Qualification":"unrun"}' > "$crew_out/result.json"
  else
    printf '{"adverseLocalRuntime":"failed","phase":"%s","cleanupUncertain":%s,"fullWP4Qualification":"unrun"}\n' "$crew_phase" "$([[ $cleanup_failed == 0 ]] && printf false || printf true)" > "$crew_out/result.json"
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
create() {
  local name=$1
  shift
  as_exec timeout --kill-after=2s 10s docker inspect "$name" >/dev/null 2>&1 && fail 'unexpected preexisting container handle'
  local cid
  cid=$(as_exec timeout --kill-after=2s 15s docker create --name "$name" --network none --read-only \
    --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 \
    --memory 256m --memory-swap 256m --cpus 1 --pids-limit 64 \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env HOME=/tmp --env NODE_OPTIONS= --env NODE_PATH= \
    --mount "type=bind,source=$crew_programs,target=/probe,readonly" "$@")
  crew_created+=("$name")
  # Persist the known handle before any container command begins.
  printf '%s %s\n' "$name" "$cid" >> "$crew_out/handles.txt"
}
start() { as_exec timeout --kill-after=2s 10s docker start "$1" >/dev/null; }
finish() {
  local name=$1 expected=$2 code
  code=$(as_exec timeout --kill-after=2s 45s docker wait "$name")
  as_exec timeout --kill-after=2s 10s docker logs "$name" > "$crew_out/$name.log" 2>&1
  as_exec timeout --kill-after=2s 10s docker inspect "$name" > "$crew_out/$name.inspect.json"
  [[ $code == "$expected" ]] || fail "unexpected $name exit status"
  jq -e --argjson expected "$expected" '.[0].State|.Running==false and .Pid==0 and .ExitCode==$expected' "$crew_out/$name.inspect.json" >/dev/null || fail 'settled container receipt mismatch'
}

crew_phase=memory
create crew-adverse-memory --memory 128m --memory-swap 128m "$crew_image" node /probe/memory.mjs
start crew-adverse-memory
finish crew-adverse-memory 0
grep -q '^Confirmed 128MiB memory cgroup and no swap;' "$crew_out/crew-adverse-memory.log" || fail 'allocation phase did not start'
tail -n 1 "$crew_out/crew-adverse-memory.log" | jq -e '.kernelOomKillConfirmed==true and .childSignal=="SIGKILL" and .after.oom_kill>.before.oom_kill and .after.oom>.before.oom' >/dev/null || fail 'kernel OOM kill was not confirmed'

crew_phase=cpu
create crew-adverse-cpu --cpus 0.25 "$crew_image" node /probe/cpu.mjs
start crew-adverse-cpu
finish crew-adverse-cpu 0

crew_phase=pids
create crew-adverse-pids --pids-limit 32 "$crew_image" node /probe/pids.mjs
start crew-adverse-pids
finish crew-adverse-pids 0
jq -e '.[0].State.OOMKilled==false' "$crew_out/crew-adverse-pids.inspect.json" >/dev/null || fail 'PID fixture hit memory rather than PID limit'

crew_phase=landlock
create crew-adverse-landlock --mount "type=bind,source=$crew_work/landlock,target=/build" \
  "$crew_image" cc -static -O2 -Wall -Wextra -o /build/landlock-abi /probe/landlock-abi.c
start crew-adverse-landlock
finish crew-adverse-landlock 0
# Compile in the pinned no-network image, then run only this fixed trusted ABI
# query as the dedicated account. No repository commands run on the host.
install -m 0555 "$crew_work/landlock/landlock-abi" "$crew_runtime_root/landlock-abi"
as_exec "$crew_runtime_root/landlock-abi" > "$crew_out/landlock-abi.json"
jq -e '.landlockAbi>=.minimumPiAbi and .minimumPiAbi==3' "$crew_out/landlock-abi.json" >/dev/null || fail 'Landlock ABI below actual Pi prerequisite'
sha256sum "$crew_runtime_root/landlock-abi" > "$crew_out/landlock-binary.sha256"

crew_phase=filesystem-network
create crew-adverse-fs-a --mount "type=bind,source=$crew_work/job-a,target=/workspace" \
  --env CREW_EXPECTED_JOB=A --env "CREW_HOST_SENTINEL=$crew_runtime_root/host-private-sentinel" \
  --env "CREW_SIBLING_PATH=$crew_work/job-b/source.txt" --env "CREW_ROOTLESS_SOCKET=$crew_runtime_dir/docker.sock" \
  "$crew_image" node /probe/filesystem-network.mjs
create crew-adverse-fs-b --mount "type=bind,source=$crew_work/job-b,target=/workspace" \
  --env CREW_EXPECTED_JOB=B --env "CREW_HOST_SENTINEL=$crew_runtime_root/host-private-sentinel" \
  --env "CREW_SIBLING_PATH=$crew_work/job-a/source.txt" --env "CREW_ROOTLESS_SOCKET=$crew_runtime_dir/docker.sock" \
  "$crew_image" node /probe/filesystem-network.mjs
start crew-adverse-fs-a
start crew-adverse-fs-b
finish crew-adverse-fs-a 0
finish crew-adverse-fs-b 0
[[ $(cat "$crew_work/job-a/source.txt") == A-edited && $(cat "$crew_work/job-b/source.txt") == B-edited ]] || fail 'workspace changes were not independently retained'

crew_phase=termination
crew_marker="crew-adverse-${GITHUB_RUN_ID:-fixture}-$$"
create crew-adverse-termination --memory 512m --memory-swap 512m --stop-signal SIGTERM \
  --mount "type=bind,source=$crew_work/termination,target=/workspace" \
  "$crew_image" node /probe/termination-parent.mjs "$crew_marker"
start crew-adverse-termination
for _ in {1..100}; do [[ -s $crew_work/termination/heartbeat ]] && break; sleep 0.05; done
[[ -s $crew_work/termination/heartbeat ]] || fail 'orphan grandchild never became active'
crew_heartbeat_before=$(cat "$crew_work/termination/heartbeat")
sleep 0.15
[[ $(cat "$crew_work/termination/heartbeat") != "$crew_heartbeat_before" ]] || fail 'orphan did not keep running before termination'
crew_known_pid=$(as_exec docker inspect --format '{{.State.Pid}}' crew-adverse-termination)
crew_known_cid=$(as_exec docker inspect --format '{{.Id}}' crew-adverse-termination)
python3 "$crew_programs/process-proof.py" before "$crew_known_pid" "$crew_marker" "$crew_known_cid" "$crew_out/termination-processes-before.json"
as_exec timeout --kill-after=2s 15s docker stop --time 1 crew-adverse-termination > "$crew_out/termination-stop.log"
crew_heartbeat=$(cat "$crew_work/termination/heartbeat")
finish crew-adverse-termination 137
[[ -s $crew_work/termination/term-seen && -s $crew_work/termination/grandchild-term-seen ]] || fail 'both parent and orphan did not demonstrably ignore SIGTERM'
jq -e '.[0].State.OOMKilled==false' "$crew_out/crew-adverse-termination.inspect.json" >/dev/null || fail 'termination was confounded by OOM'
python3 "$crew_programs/process-proof.py" after "$crew_out/termination-processes-before.json" > "$crew_out/termination-processes-after.json"
sleep 0.3
[[ $(cat "$crew_work/termination/heartbeat") == "$crew_heartbeat" ]] || fail 'descendant continued writing after stop acknowledgment'
crew_complete=1
printf '%s\n' 'Adverse local tests settled; cleanup must also succeed. Public-only proxy/broker/Pi integration remain unrun.'
