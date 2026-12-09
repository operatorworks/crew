#!/usr/bin/env bash
set -Eeuo pipefail
fail() { printf 'Coding tools proof: %s\n' "$1" >&2; exit 1; }
[[ ${CREW_EPHEMERAL_ROOTLESS_PROBE:-} == 1 && ${GITHUB_ACTIONS:-} == true &&
   ${RUNNER_ENVIRONMENT:-} == github-hosted && ${ImageOS:-} == ubuntu24 && $(id -u) == 0 ]] || fail 'explicit owned ephemeral VM required'
crew_exec_user=crew-rootless-probe
crew_exec_home=/home/crew-rootless-probe
crew_exec_uid=$(id -u "$crew_exec_user")
crew_run=/run/user/$crew_exec_uid
crew_runtime=/opt/crew-rootless-probe-29.10.1
crew_programs=$crew_runtime/coding-tools
crew_work=$crew_exec_home/coding-tool-workspaces
crew_export=${RUNNER_TEMP:?}/crew-coding-tools
crew_out=$crew_exec_home/crew-coding-tools
crew_source=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
crew_base='node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496'
[[ ! -e $crew_programs && ! -e $crew_work && ! -e $crew_out && ! -e $crew_export ]] || fail 'fixture state already exists'
jq -e '.prerequisite=="passed" and .rootlessSocket==true and .cgroupV2Delegation==true' "$RUNNER_TEMP/crew-rootless-prerequisites/result.json" >/dev/null || fail 'rootless prerequisites missing'
as_exec() {
  runuser --user "$crew_exec_user" -- env -i HOME="$crew_exec_home" USER="$crew_exec_user" LOGNAME="$crew_exec_user" \
    PATH="$crew_runtime/bin:/usr/sbin:/usr/bin:/sbin:/bin" XDG_RUNTIME_DIR="$crew_run" \
    DOCKER_HOST="unix://$crew_run/docker.sock" "$@"
}
as_exec docker info --format '{{json .}}' | jq -e '(.SecurityOptions|any(startswith("name=rootless"))) and .CgroupVersion=="2" and .CgroupDriver=="systemd"' >/dev/null || fail 'wrong daemon'
install -d -m 0755 "$crew_programs" "$crew_programs/image"
install -d -m 0700 -o "$crew_exec_user" -g "$crew_exec_user" "$crew_work"
install -d -m 0755 -o "$crew_exec_user" -g "$crew_exec_user" "$crew_out"
crew_copy_id=''
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n $crew_copy_id ]]; then as_exec docker rm --force "$crew_copy_id" >/dev/null 2>&1 || status=1; fi
  # The execution account never needs traversal permission through the runner's
  # private home. Export only this trusted controller's fixed evidence files.
  install -d -m 0755 "$crew_export" || status=1
  cp -a "$crew_out/." "$crew_export/" || status=1
  chmod -R a+rX "$crew_export" || status=1
  exit "$status"
}
trap cleanup EXIT
# The clean Root environment has no runner Node on PATH. Bootstrap the same
# pinned runtime from the already cached base before staging the offline image.
crew_copy_id=$(as_exec docker create --name crew-coding-bootstrap-node --pull never --network none --entrypoint /usr/local/bin/node "$crew_base" --version)
[[ $crew_copy_id =~ ^[a-f0-9]{64}$ ]] || fail 'bootstrap handle missing'
as_exec docker cp "$crew_copy_id:/usr/local/bin/node" - | tar -xOf - > "$crew_programs/node"
chmod 0555 "$crew_programs/node"
as_exec docker rm "$crew_copy_id" >/dev/null
crew_copy_id=''
[[ $("$crew_programs/node" --version) == v24.22.3 ]] || fail 'wrong staging Node version'
for source in Dockerfile .dockerignore tool.mjs tool-launch.c checkout-launch.c quota-guard.h; do
  install -m 0644 "$GITHUB_WORKSPACE/packaging/coding-tools/$source" "$crew_programs/image/$source"
done
"$crew_programs/node" "$GITHUB_WORKSPACE/scripts/stage-checkout-worker.mjs" "$crew_programs/image/checkout" > "$crew_out/checkout-sources.json"
install -m 0644 "$crew_source/driver.mjs" "$crew_programs/driver.mjs"
install -m 0644 "$crew_source/checkout.mjs" "$crew_programs/checkout.mjs"
install -m 0644 "$crew_source/../quota-guard-syscalls.c" "$crew_programs/quota-guard-syscalls.c"
find "$crew_programs/image" -type f -print0 | sort -z | xargs -0 sha256sum > "$crew_out/sources.sha256"
sha256sum "$crew_programs/driver.mjs" "$crew_programs/checkout.mjs" "$crew_programs/quota-guard-syscalls.c" >> "$crew_out/sources.sha256"
as_exec docker build --network none --pull=false --no-cache --quiet "$crew_programs/image" > "$crew_out/image-id.txt"
crew_image=$(tail -n 1 "$crew_out/image-id.txt")
[[ $crew_image =~ ^sha256:[a-f0-9]{64}$ ]] || fail 'image ID missing'
as_exec docker image inspect "$crew_image" > "$crew_out/image.json"

# Run only this fixed trusted controller on the host. Repository commands remain
# inside its rootless containers. Copy Node from the already pinned base image.
crew_copy=crew-coding-copy-node
crew_copy_id=$(as_exec docker create --name "$crew_copy" --network none --entrypoint /usr/local/bin/node "$crew_image" --version)
[[ $crew_copy_id =~ ^[a-f0-9]{64}$ ]] || fail 'copy handle missing'
as_exec docker cp "$crew_copy_id:/usr/local/bin/node" - | tar -xOf - > "$crew_programs/node"
as_exec docker cp "$crew_copy_id:/opt/crew-tool.mjs" - | tar -xOf - > "$crew_programs/image-tool.mjs"
[[ $(sha256sum "$crew_programs/image-tool.mjs" | cut -d' ' -f1) == $(sha256sum "$crew_programs/image/tool.mjs" | cut -d' ' -f1) ]] || fail 'image tool bytes differ from source'
as_exec docker cp "$crew_copy_id:/opt/crew-checkout/src/service/job-checkout-worker.ts" - | tar -xOf - > "$crew_programs/image-checkout-worker.ts"
[[ $(sha256sum "$crew_programs/image-checkout-worker.ts" | cut -d' ' -f1) == $(sha256sum "$crew_programs/image/checkout/src/service/job-checkout-worker.ts" | cut -d' ' -f1) ]] || fail 'image checkout entry differs from source'
chmod 0555 "$crew_programs/node"
as_exec docker rm "$crew_copy_id" >/dev/null
crew_copy_id=''
[[ $(as_exec "$crew_programs/node" --version) == v24.22.3 ]] || fail 'wrong Node version'
crew_child_pid=$(cat "$crew_run/dockerd-rootless/child_pid")
[[ $crew_child_pid =~ ^[0-9]+$ && $(stat -c %u "/proc/$crew_child_pid") == "$crew_exec_uid" ]] || fail 'namespace owner mismatch'
crew_write_uid=$(awk '$1<=65534&&65534<$1+$3{print $2+65534-$1}' "/proc/$crew_child_pid/uid_map")
crew_write_gid=$(awk '$1<=65534&&65534<$1+$3{print $2+65534-$1}' "/proc/$crew_child_pid/gid_map")
[[ $crew_write_uid =~ ^[0-9]+$ && $crew_write_gid =~ ^[0-9]+$ && $crew_write_uid -ge 65536 && $crew_write_gid -ge 65536 ]] || fail 'writable mapping unavailable'
cp "/proc/$crew_child_pid/uid_map" "$crew_out/checkout-uid-map.txt"
cp "/proc/$crew_child_pid/gid_map" "$crew_out/checkout-gid-map.txt"
install -d -m 0700 -o "$crew_write_uid" -g "$crew_write_gid" "$crew_work/checkout-stage" "$crew_work/checkout-rejected-stage"
as_exec env CREW_EPHEMERAL_ROOTLESS_PROBE=1 CREW_CODING_PROOF_ROOT="$crew_work" \
  CREW_CODING_IMAGE_ID="$crew_image" CREW_CODING_OUTPUT="$crew_out" \
  "$crew_programs/node" "$crew_programs/driver.mjs"
jq -e '.codingContainerTools=="passed" and .allKnownContainersRemoved==true' "$crew_out/result.json" >/dev/null || fail 'container tools proof incomplete'
