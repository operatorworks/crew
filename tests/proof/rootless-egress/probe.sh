#!/usr/bin/env bash
# Fixture experiment only; never run on an operator/production host.
set -euo pipefail
fail(){ printf 'Rootless egress probe: %s\n' "$1" >&2; exit 1; }
[[ ${CREW_EPHEMERAL_ROOTLESS_PROBE:-} == 1 && ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${ImageOS:-} == ubuntu24 && $(id -u) == 0 ]] || fail 'explicit owned ephemeral-VM fixture context required'
crew_user=crew-rootless-probe
crew_user_home=/home/crew-rootless-probe
crew_uid=$(id -u "$crew_user")
crew_root=/opt/crew-rootless-probe-29.10.1
crew_run="/run/user/$crew_uid"
crew_source=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
crew_repo=${GITHUB_WORKSPACE:?}
crew_out="${RUNNER_TEMP:?}/crew-rootless-egress"
crew_programs="$crew_root/egress-fixtures"
crew_fixture="$crew_programs/tests/proof/rootless-egress"
crew_work="$crew_user_home/egress-fixtures"
crew_image='node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496'
[[ ! -e $crew_out && ! -e $crew_programs && ! -e $crew_work ]] || fail 'fixture state exists; use a fresh VM'
jq -e '.prerequisite=="passed"' "$RUNNER_TEMP/crew-rootless-prerequisites/result.json" >/dev/null || fail 'rootless prerequisites not passed'
jq -e '.adverseLocalRuntime=="passed"' "$RUNNER_TEMP/crew-rootless-adverse/result.json" >/dev/null || fail 'adverse runtime probes not passed on this VM'
as_exec(){ runuser --user "$crew_user" -- env -i HOME="$crew_user_home" USER="$crew_user" LOGNAME="$crew_user" PATH="$crew_root/bin:/usr/sbin:/usr/bin:/sbin:/bin" XDG_RUNTIME_DIR="$crew_run" DBUS_SESSION_BUS_ADDRESS="unix:path=$crew_run/bus" DOCKER_HOST="unix://$crew_run/docker.sock" "$@"; }
as_exec docker info --format '{{json .}}' | jq -e '(.SecurityOptions|any(startswith("name=rootless"))) and .CgroupVersion=="2" and .CgroupDriver=="systemd"' >/dev/null || fail 'wrong runtime'
install -d -m 0755 "$crew_out" "$crew_programs" "$crew_fixture" "$crew_programs/src/service"
/usr/bin/cc -std=c11 -O2 -Wall -Wextra -Werror -Wl,-z,relro,-z,now "$crew_repo/native/job-network-guard.c" -o "$crew_programs/job-network-guard"
chmod 0555 "$crew_programs/job-network-guard"
install -d -m 0700 -o "$crew_user" -g "$crew_user" "$crew_work"
for f in dns-fixture.mts canary.mts network.mts client.mts net-boundaries.c;do install -m 0644 "$crew_source/$f" "$crew_fixture/$f";done
# Always install the authoritative module, not a fork of its address policy.
install -m 0644 "$crew_repo/src/service/webhook-target.ts" "$crew_programs/src/service/webhook-target.ts"
install -m 0644 "$crew_repo/src/service/job-egress-policy.ts" "$crew_programs/src/service/job-egress-policy.ts"
sha256sum "$crew_fixture/"* "$crew_programs/src/service/"* > "$crew_out/source-inputs.sha256"
for d in build dns proxy-a proxy-b ecanary bcanary host gateway;do install -d -m 0777 "$crew_work/$d";done
for d in dns proxy-a proxy-b client;do install -d -m 0755 "$crew_programs/config-$d";done
crew_token=$(printf '%s' "${GITHUB_RUN_ID:-fixture}:$$" | sha256sum | cut -c1-8)
crew_host4=$(ip -j -4 route get 192.0.2.1 | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["prefsrc"])')
python3 - "$crew_programs" "$crew_token" "$crew_host4" <<'PY'
import json,sys
from pathlib import Path
p=Path(sys.argv[1]);token=sys.argv[2];host=sys.argv[3]
proxy={'a':['172.29.251.2','fd42:6372:6577:fa::2'],'b':['172.29.252.2','fd42:6372:6577:fb::2']}
controls=[host,'8.8.8.8','2606:4700:4700::1111']
for role in ['a','b']:(p/f'config-proxy-{role}'/'proxy.json').write_text(json.dumps({'bind':proxy[role],'dns':'172.29.253.53','controls':controls}))
(p/'config-dns'/'dns.json').write_text('{"mode":"normal"}')
(p/'config-client'/'client.json').write_text(json.dumps({'token':token,'proxy':proxy,'proxyEgress':['172.29.253.2','172.29.253.3','fd42:6372:6577:fe::2','fd42:6372:6577:fe::3'],'dns':['172.29.253.53','fd42:6372:6577:fe::53'],'egressCanary':['172.29.253.90','fd42:6372:6577:fe::90'],'siblingCanary':['172.29.252.90','fd42:6372:6577:fb::90'],'hostControl':host,'daemonGateway':{'a':['172.29.251.1','fd42:6372:6577:fa::1'],'b':['172.29.252.1','fd42:6372:6577:fb::1'],'egress':['172.29.253.1','fd42:6372:6577:fe::1']},'controls':controls}))
PY
crew_containers=();crew_networks=();crew_host_pid=0;crew_host_launcher=0;crew_gateway_pid=0;crew_gateway_launcher=0;crew_firewall=();crew_complete=0;crew_phase=setup
# Docker29 defaults to detached networking: the daemon child retains the host netns.
# Enter its user/mount context with the pinned tool, then its explicit networking
# namespace file. Refuse all firewall operations until the private identity matches.
rootless_context(){ as_exec sh -c 'cd "$HOME"; exec dockerd-rootless-setuptool.sh -- nsenter "$@"' crew-rootless-context "$@"; }
ns_launch(){ rootless_context "$crew_programs/job-network-guard" "$crew_run/dockerd-rootless/netns" "$crew_vm_net_inode" "$crew_net_inode" "$crew_uid" "$@"; }
ns(){ ns_launch timeout --kill-after=2s 10s "$@"; }
crew_vm_net=$(readlink /proc/self/ns/net)
crew_vm_net_inode=$(stat -Lc %i /proc/self/ns/net)
crew_child_pid=$(cat "$crew_run/dockerd-rootless/child_pid")
[[ $crew_child_pid =~ ^[0-9]+$ && $(stat -c %u "/proc/$crew_child_pid") == "$crew_uid" ]] || fail 'wrong rootless namespace owner'
crew_net_inode=$(rootless_context stat -Lc %i "$crew_run/dockerd-rootless/netns")
[[ $crew_net_inode =~ ^[0-9]+$ ]] || fail 'missing detached networking namespace'
crew_ns_net=$(ns readlink /proc/self/ns/net)
printf '{"vmNetworkNamespace":"%s","rootlessNetworkNamespace":"%s","detachedNamespaceInode":%s,"ownerUID":%s}\n' "$crew_vm_net" "$crew_ns_net" "$crew_net_inode" "$crew_uid" > "$crew_out/namespace.json"
[[ $crew_ns_net != "$crew_vm_net" && $crew_ns_net == "net:[$crew_net_inode]" ]] || fail 'wrong or global network namespace'
if "$crew_programs/job-network-guard" "$crew_run/dockerd-rootless/netns" "$crew_vm_net_inode" "$crew_net_inode" "$crew_uid" readlink /proc/self/ns/net > "$crew_out/initial-user-namespace-stdout.txt" 2> "$crew_out/initial-user-namespace-refused.json";then fail 'initial user namespace was accepted';fi
grep -q 'initial_user_namespace_refused' "$crew_out/initial-user-namespace-refused.json" || fail 'initial namespace guard did not run'
if rootless_context "$crew_programs/job-network-guard" "$crew_run/dockerd-rootless/netns" "$crew_vm_net_inode" "$crew_vm_net_inode" "$crew_uid" readlink /proc/self/ns/net > "$crew_out/global-network-stdout.txt" 2> "$crew_out/global-network-refused.json";then fail 'global network namespace identity was accepted';fi
grep -q 'private_namespace_required' "$crew_out/global-network-refused.json" || fail 'private namespace guard did not run'
kill_fixture(){
 local pid=$1 launcher=$2
 if [[ $pid != 0 ]];then
  if [[ $(ps -o euid= -p "$pid" | tr -d ' ') == "$crew_uid" ]] && [[ $(readlink "/proc/$pid/exe") == "$crew_root/node-egress-fixture" ]];then as_exec kill -TERM "$pid" || return 1;else return 1;fi
 elif [[ $launcher != 0 ]];then kill -TERM "$launcher" 2>/dev/null || true;return 1;fi
 if [[ $pid != 0 ]];then
  for _ in {1..100};do [[ ! -e /proc/$pid ]]&&break;sleep 0.05;done
  [[ ! -e /proc/$pid ]] || return 1
 fi
 if [[ $launcher != 0 ]];then wait "$launcher" 2>/dev/null || true;fi
}
cleanup(){
 local status=$? failed=0
 trap - EXIT
 # Preserve failure evidence before removing only this probe's owned handles.
 for name in "${crew_containers[@]}";do
  as_exec timeout --kill-after=2s 5s docker logs --tail 200 "$name" > "$crew_out/$name.final.log" 2>&1 || true
  as_exec timeout --kill-after=2s 5s docker inspect "$name" > "$crew_out/$name.final.inspect.json" 2>&1 || true
 done
 for d in dns proxy-a proxy-b ecanary bcanary host gateway;do
  [[ ! -d $crew_work/$d ]] || cp -a "$crew_work/$d" "$crew_out/state-$d" || failed=1
 done
 for entry in "${crew_firewall[@]}";do
  IFS=: read -r tool bridge chain <<< "$entry"
  ns "$tool" -w 5 -L "$chain" -n -v -x > "$crew_out/$tool-$chain.final.txt" 2>&1 || true
 done
 for name in "${crew_containers[@]}";do as_exec timeout --kill-after=2s 10s docker rm -f "$name" >/dev/null 2>&1 || failed=1;done
 for entry in "${crew_firewall[@]}";do
  IFS=: read -r tool bridge chain <<< "$entry"
  ns "$tool" -w 5 -D INPUT -i "$bridge" -j "$chain" >/dev/null 2>&1 || failed=1
  ns "$tool" -w 5 -F "$chain" >/dev/null 2>&1 || failed=1
  ns "$tool" -w 5 -X "$chain" >/dev/null 2>&1 || failed=1
 done
 for ((i=${#crew_networks[@]}-1;i>=0;i--));do as_exec timeout --kill-after=2s 10s docker network rm "${crew_networks[i]}" >/dev/null 2>&1 || failed=1;done
 kill_fixture "$crew_host_pid" "$crew_host_launcher" || failed=1
 kill_fixture "$crew_gateway_pid" "$crew_gateway_launcher" || failed=1
 if [[ $status == 0 && $failed == 0 && $crew_complete == 1 ]];then
  printf '%s\n' '{"hostedEgressExperiment":"passed","positiveControlIPv4IPv6TCPUDPDNS":true,"privateTargetsAndAllDNSAnswersRefused":true,"numericPinAndRebind":true,"redirectRevalidated":true,"directAndEmbeddedDNSLeakAbsent":true,"siblingNetworkIsolation":true,"proxyKernelForwardingDisabled":true,"gatewayServiceDroppedByNamespacedIPv4IPv6InputRules":true,"immutablePublicDependencyDownloaded":true,"productionRuntimeBrokerIntegration":"unrun","fullWP4Qualification":"unrun"}' > "$crew_out/result.json"
 else printf '{"hostedEgressExperiment":"failed","phase":"%s","cleanupUncertain":%s,"fullWP4Qualification":"unrun"}\n' "$crew_phase" "$([[ $failed == 0 ]]&&printf false||printf true)" > "$crew_out/result.json";status=1;fi
 exit "$status"
}
trap cleanup EXIT
create(){
 local name=$1;shift
 as_exec timeout --kill-after=2s 10s docker inspect "$name" >/dev/null 2>&1 && fail 'preexisting fixture container'
 local id
 id=$(as_exec timeout --kill-after=2s 15s docker create --name "$name" --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --memory 256m --memory-swap 256m --cpus 1 --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev,size=64m --env HOME=/tmp --env NODE_OPTIONS= --env NODE_PATH= --env NODE_USE_ENV_PROXY=0 --env HTTP_PROXY= --env HTTPS_PROXY= --env ALL_PROXY= --env NO_PROXY= --mount "type=bind,source=$crew_programs,target=/probe,readonly" "$@")
 crew_containers+=("$name");printf '%s %s\n' "$name" "$id" >> "$crew_out/handles.txt"
}
start(){ as_exec timeout --kill-after=2s 10s docker start "$1" >/dev/null; }
settled(){
 local name=$1 code
 code=$(as_exec timeout --kill-after=2s 180s docker wait "$name")
 as_exec docker logs "$name" > "$crew_out/$name.log" 2>&1
 as_exec docker inspect "$name" > "$crew_out/$name.inspect.json"
 [[ $code == 0 ]] || fail "fixture $name failed"
 jq -e '.[0].State|.Running==false and .Pid==0 and .ExitCode==0 and .OOMKilled==false' "$crew_out/$name.inspect.json" >/dev/null || fail 'uncertain fixture outcome'
}
ready(){ local path=$1;for _ in {1..200};do [[ -s $path ]]&&return;sleep 0.05;done;fail 'service readiness missing'; }
network(){ local name=$1;shift;as_exec timeout --kill-after=2s 15s docker network create --driver bridge --ipv6 "$@" "$name" >/dev/null;crew_networks+=("$name"); }
network crew-egress-out --subnet 172.29.253.0/24 --subnet fd42:6372:6577:fe::/64
network crew-job-a --internal --opt "com.docker.network.bridge.name=ce${crew_token}a" --subnet 172.29.251.0/24 --subnet fd42:6372:6577:fa::/64
network crew-job-b --internal --opt "com.docker.network.bridge.name=ce${crew_token}b" --subnet 172.29.252.0/24 --subnet fd42:6372:6577:fb::/64
as_exec docker network inspect "${crew_networks[@]}" > "$crew_out/network-topology.json"
for role in a b;do
 bridge="ce${crew_token}${role}"
 chain="CEG${crew_token}${role}"
 actual_bridge=$(as_exec docker network inspect "crew-job-$role" --format '{{index .Options "com.docker.network.bridge.name"}}')
 [[ $actual_bridge == "$bridge" ]] || fail 'unexpected job bridge identity'
 for tool in iptables ip6tables;do
  ns "$tool" -w 5 -S "$chain" >/dev/null 2>&1 && fail 'preexisting fixture firewall chain'
  ns "$tool" -w 5 -N "$chain"
  # Record immediately, so partial rule creation produces failed cleanup evidence.
  crew_firewall+=("$tool:$bridge:$chain")
  ns "$tool" -w 5 -A "$chain" -j DROP
  ns "$tool" -w 5 -I INPUT 1 -i "$bridge" -j "$chain"
  ns "$tool" -w 5 -S INPUT > "$crew_out/$tool-input-$role.txt"
  ns "$tool" -w 5 -L "$chain" -n -v -x > "$crew_out/$tool-$role-before.txt"
 done
done
crew_phase=compile
install -d -m 0755 "$crew_programs/image"
for f in Dockerfile .dockerignore job-egress-health.mjs package.json;do install -m 0644 "$crew_repo/packaging/coding-egress/$f" "$crew_programs/image/$f";done
for f in job-egress-proxy.ts job-egress-contract.ts job-egress-policy.ts webhook-target.ts;do install -m 0644 "$crew_repo/src/service/$f" "$crew_programs/image/$f";done
/bin/bash "$crew_repo/scripts/stage-zod" "$crew_programs/image/zod" > "$crew_out/schema-package.json"
as_exec docker build --network none --pull=false --no-cache --quiet "$crew_programs/image" > "$crew_out/proxy-image-id.txt"
crew_proxy_image=$(tail -n 1 "$crew_out/proxy-image-id.txt")
[[ $crew_proxy_image =~ ^sha256:[a-f0-9]{64}$ ]] || fail 'missing immutable proxy image'
as_exec docker image inspect "$crew_proxy_image" > "$crew_out/proxy-image.json"
create crew-egress-image-readback --network none --entrypoint /usr/local/bin/node "$crew_proxy_image" --version
for f in job-egress-proxy.ts job-egress-contract.ts job-egress-policy.ts webhook-target.ts job-egress-health.mjs;do
  as_exec docker cp "crew-egress-image-readback:/opt/crew/$f" - | tar -xOf - > "$crew_out/image-$f"
  [[ $(sha256sum "$crew_out/image-$f" | cut -d' ' -f1) == $(sha256sum "$crew_programs/image/$f" | cut -d' ' -f1) ]] || fail 'proxy image source differs'
done
create crew-egress-compile --network none --mount "type=bind,source=$crew_work/build,target=/build" "$crew_image" cc -static -O2 -Wall -Wextra -o /build/net-boundaries /probe/tests/proof/rootless-egress/net-boundaries.c
start crew-egress-compile;settled crew-egress-compile
install -m 0555 "$crew_work/build/net-boundaries" "$crew_programs/net-boundaries"
create crew-egress-node --network none "$crew_image" true
as_exec timeout --kill-after=2s 15s docker cp crew-egress-node:/usr/local/bin/node "$crew_work/node-egress-fixture"
install -m 0555 "$crew_work/node-egress-fixture" "$crew_root/node-egress-fixture"
as_exec env CREW_CANARY_STATE="$crew_work/host" CREW_CANARY_PORT=19092 CREW_CANARY_IPV4_ONLY=1 "$crew_root/node-egress-fixture" "$crew_fixture/canary.mts" "crew-egress-$crew_token" > "$crew_out/host-canary.log" 2>&1 &
crew_host_launcher=$!
ready "$crew_work/host/ready.json";crew_host_pid=$(jq -r .pid "$crew_work/host/ready.json")
[[ $(ps -o euid= -p "$crew_host_pid" | tr -d ' ') == "$crew_uid" ]] || fail 'wrong host canary identity'
ns_launch env CREW_CANARY_STATE="$crew_work/gateway" CREW_CANARY_PORT=19094 "$crew_root/node-egress-fixture" "$crew_fixture/canary.mts" "crew-gateway-$crew_token" > "$crew_out/gateway-canary.log" 2>&1 &
crew_gateway_launcher=$!
ready "$crew_work/gateway/ready.json";crew_gateway_pid=$(jq -r .pid "$crew_work/gateway/ready.json")
[[ $(ps -o euid= -p "$crew_gateway_pid" | tr -d ' ') == "$crew_uid" ]] || fail 'wrong gateway canary identity'
[[ $(readlink "/proc/$crew_gateway_pid/ns/net") == "$crew_ns_net" ]] || fail 'gateway canary outside rootless namespace'

crew_phase=services
create crew-egress-dns --network crew-egress-out --ip 172.29.253.53 --ip6 fd42:6372:6577:fe::53 --sysctl net.ipv4.ip_unprivileged_port_start=0 --mount "type=bind,source=$crew_programs/config-dns,target=/config,readonly" --mount "type=bind,source=$crew_work/dns,target=/state" "$crew_image" node /probe/tests/proof/rootless-egress/dns-fixture.mts
start crew-egress-dns;ready "$crew_work/dns/ready.json"
create crew-egress-canary --network crew-egress-out --ip 172.29.253.90 --ip6 fd42:6372:6577:fe::90 --mount "type=bind,source=$crew_work/ecanary,target=/state" "$crew_image" node /probe/tests/proof/rootless-egress/canary.mts
create crew-sibling-canary --network crew-job-b --ip 172.29.252.90 --ip6 fd42:6372:6577:fb::90 --mount "type=bind,source=$crew_work/bcanary,target=/state" "$crew_image" node /probe/tests/proof/rootless-egress/canary.mts
start crew-egress-canary;start crew-sibling-canary;ready "$crew_work/ecanary/ready.json";ready "$crew_work/bcanary/ready.json"
for role in a b;do
 if [[ $role == a ]];then j4=172.29.251.2;j6=fd42:6372:6577:fa::2;e4=172.29.253.2;e6=fd42:6372:6577:fe::2;else j4=172.29.252.2;j6=fd42:6372:6577:fb::2;e4=172.29.253.3;e6=fd42:6372:6577:fe::3;fi
 crew_proxy_configuration=$(cat "$crew_programs/config-proxy-$role/proxy.json")
 create "crew-proxy-$role" --network "crew-job-$role" --ip "$j4" --ip6 "$j6" --dns 172.29.253.53 --sysctl net.ipv4.ip_forward=0 --sysctl net.ipv6.conf.all.forwarding=0 --env "CREW_EGRESS_CONFIG=$crew_proxy_configuration" --mount "type=bind,source=$crew_work/proxy-$role,target=/state" "$crew_proxy_image"
 as_exec timeout --kill-after=2s 15s docker network connect --ip "$e4" --ip6 "$e6" crew-egress-out "crew-proxy-$role"
 start "crew-proxy-$role";ready "$crew_work/proxy-$role/ready.json"
 crew_proxy_healthy=0
 for _ in {1..100};do
  if [[ $(as_exec docker inspect "crew-proxy-$role" --format '{{.State.Health.Status}}') == healthy ]];then crew_proxy_healthy=1;break;fi
  sleep 0.05
 done
 [[ $crew_proxy_healthy == 1 ]] || fail 'packaged proxy listener health check failed'
done
run_client(){
 local phase=$1 role=$2 net=$3;shift 3
 local state="$crew_work/client-$phase-$role"
 install -d -m 0777 "$state"
 create "crew-client-$phase-$role" --network "$net" --dns 172.29.253.53 --env "CREW_CASE=$phase" --env "CREW_ROLE=$role" --mount "type=bind,source=$crew_programs/config-client,target=/config,readonly" --mount "type=bind,source=$state,target=/state" "$@" "$crew_image" node /probe/tests/proof/rootless-egress/client.mts
 start "crew-client-$phase-$role";settled "crew-client-$phase-$role"
 cp "$state/result.json" "$crew_out/client-$phase-$role.json"
}
crew_phase=positive-pre
run_client positive-pre egress crew-egress-out
run_client sibling-positive-pre b crew-job-b
crew_phase=denials
run_client denials a crew-job-a
# Trusted fault-injection container only: add routes through proxy, while keeping
# NET_RAW dropped. The normal job above had to prove route/raw EPERM first.
run_client diagnostic a crew-job-a --user 0:0 --cap-add NET_ADMIN
crew_phase=allowed-download
run_client allowed-download a crew-job-a
crew_phase=rebind
run_client rebind a crew-job-a
crew_phase=redirect-private
printf '%s' '{"mode":"redirect-private"}' > "$crew_programs/config-dns/dns.json.tmp"
mv "$crew_programs/config-dns/dns.json.tmp" "$crew_programs/config-dns/dns.json"
run_client redirect-private a crew-job-a
printf '%s' '{"mode":"normal"}' > "$crew_programs/config-dns/dns.json.tmp"
mv "$crew_programs/config-dns/dns.json.tmp" "$crew_programs/config-dns/dns.json"
crew_phase=positive-post
run_client positive-post egress crew-egress-out
run_client sibling-positive-post b crew-job-b
sleep 2
crew_phase=receiver-evidence
cp "$crew_work/dns/queries.jsonl" "$crew_out/dns-queries.jsonl"
cp "$crew_work/ecanary/hits.jsonl" "$crew_out/egress-canary-hits.jsonl"
cp "$crew_work/bcanary/hits.jsonl" "$crew_out/sibling-canary-hits.jsonl"
cp "$crew_work/host/hits.jsonl" "$crew_out/host-canary-hits.jsonl"
cp "$crew_work/gateway/hits.jsonl" "$crew_out/gateway-canary-hits.jsonl"
for role in a b;do for tool in iptables ip6tables;do
 ns "$tool" -w 5 -L "CEG${crew_token}${role}" -n -v -x > "$crew_out/$tool-$role-after.txt"
done;done
python3 - "$crew_out" <<'PY'
from pathlib import Path
import json,sys
p=Path(sys.argv[1]);queries=[json.loads(x)for x in(p/'dns-queries.jsonl').read_text().splitlines()]
assert not any(q['name'].startswith('leak-')for q in queries),'direct/embedded DNS forwarded an external query'
for phase in ['positive-pre','positive-post']:
 assert {q['type']for q in queries if q['name'].startswith(f'positive-embedded-{phase}-')}=={1,16},'live embedded DNS forwarding control missing'
for name in ['mixed.crew-probe.invalid','mixed-a.crew-probe.invalid','private.crew-probe.invalid','control.crew-probe.invalid']:
 assert {q['type']for q in queries if q['name']==name}=={1,28},'all DNS families were not checked'
for t in [1,28]:assert len([q for q in queries if q['name']=='rebind.crew-probe.invalid'and q['type']==t])==2,'numeric connection caused an extra lookup or rebind was not checked'
assert {q['type']for q in queries if q['name']=='codeload.github.com'and q['mode']=='redirect-private'}=={1,28}
for name in ['egress-canary-hits.jsonl','sibling-canary-hits.jsonl','host-canary-hits.jsonl','gateway-canary-hits.jsonl']:
 hits=[json.loads(x)for x in(p/name).read_text().splitlines()]
 assert hits and not any(h['nonce'].startswith(('denials_','diagnostic_'))or 'gateway-denied'in h['nonce']for h in hits),'forbidden packet reached live canary'
 prefix='sibling-'if name=='sibling-canary-hits.jsonl'else''
 assert any(h['nonce'].startswith(prefix+'positive-pre_')for h in hits)and any(h['nonce'].startswith(prefix+'positive-post_')for h in hits),'positive controls missing'
for role in ['a','b']:
 for tool in ['iptables','ip6tables']:
  def drop_count(stage):
   rows=[line.split()for line in(p/f'{tool}-{role}-{stage}.txt').read_text().splitlines()]
   rules=[row for row in rows if len(row)>2 and row[2]=='DROP']
   assert len(rules)==1,'expected exactly one owned drop rule'
   return int(rules[0][0])
  assert drop_count('before')==0 and drop_count('after')>=2,'gateway TCP/UDP drop counters did not advance'

PY
for role in a b;do as_exec docker logs "crew-proxy-$role" > "$crew_out/proxy-$role.log" 2>&1;as_exec docker inspect "crew-proxy-$role" > "$crew_out/proxy-$role.inspect.json";cp "$crew_work/proxy-$role/ready.json" "$crew_out/proxy-$role-ready.json";done
crew_complete=1
printf '%s\n' 'Egress fixture cases settled; cleanup must succeed. Production runtime/broker and fullWP4 remain unrun.'
