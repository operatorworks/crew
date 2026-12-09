import assert from "node:assert/strict";
import { isIP } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const source = "/opt/crew-rootless-probe-29.10.1/egress-fixtures";
const image = "node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496";
type Docker = (...args: string[]) => string;

/** Trusted witnesses outside the job bridges. Their positive controls run on
 * the shared egress bridge; hostile probes still enter through real file tools. */
export async function networkFixtures(input: { docker: Docker; installationId: string; output: string }) {
  const { docker } = input, network = `crew-egress-${input.installationId}`, directory = join(input.output, "live-network");
  await mkdir(directory, { mode: 0o700 });
  for (const name of ["dns", "canary", "host", "config"]) await mkdir(join(directory, name), { mode: name === "config" ? 0o755 : 0o777 });
  // umask may narrow mkdir's requested mode; these contain synthetic witness
  // state only and must be writable by the container's mapped unprivileged UID.
  for (const name of ["dns", "canary"]) await chmod(join(directory, name), 0o777);
  // The owned SSH receiver maps github.com to loopback in /etc/hosts. The
  // resolved stub serves that alias over DNS too. These public-network checks
  // must use the VM's actual upstream rather than the synthetic SSH mapping.
  const resolver = await readFile("/run/systemd/resolve/resolv.conf","utf8");
  const upstream = resolver.split("\n").flatMap(line => {
    const match = /^nameserver\s+(\S+)\s*(?:#.*)?$/.exec(line.trim()); return match ? [match[1]] : [];
  });
  assert.ok(upstream.length > 0 && upstream.length <= 3 && upstream.every(server => isIP(server)),"Missing owned VM upstream resolver");
  await writeFile(join(directory, "config/dns.json"), JSON.stringify({ mode: "redirect-private", upstream }), { mode: 0o644 });
  const routes = z.array(z.object({ prefsrc: z.ipv4() })).min(1).parse(JSON.parse(execFileSync("/usr/sbin/ip", ["-j", "-4", "route", "get", "192.0.2.1"], { encoding: "utf8" })));
  const host = routes[0].prefsrc;
  const config = { dns: ["10.240.255.12", "fd69:7:6372:ff::12"], canary: ["10.240.255.13", "fd69:7:6372:ff::13"], host };
  const containers: string[] = [];
  const child = spawn("/opt/crew-rootless-probe-29.10.1/node-egress-fixture", [join(source, "tests/proof/rootless-egress/canary.mts")], {
    env: { CREW_CANARY_STATE: join(directory, "host"), CREW_CANARY_PORT: "19092", CREW_CANARY_IPV4_ONLY: "1" }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes.toString(); });
  const exited = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
  async function ready(path: string) {
    for (let i = 0; i < 100; i++) { try { if (JSON.parse(await readFile(path, "utf8"))) return; } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    } await delay(50); }
    throw new Error(`Network witness did not become ready: ${path}; ${stderr}`);
  }
  function create(role: string, addresses: string[], args: string[]) {
    const id = docker("create", "--name", `crew-live-${role}-${input.installationId}`, "--network", network, "--ip", addresses[0], "--ip6", addresses[1],
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "65534:65534", "--memory", "256m", "--memory-swap", "256m",
      "--cpus", "1", "--pids-limit", "64", "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m", "--sysctl", "net.ipv4.ip_unprivileged_port_start=0",
      "--mount", `type=bind,source=${source},target=/probe,readonly`, ...args).trim();
    assert.match(id, /^[a-f0-9]{64}$/); containers.push(id); return id;
  }
  async function close() {
    for (const id of containers.splice(0)) { docker("logs", "--tail", "50", id); docker("rm", "--force", id); }
    child.kill("SIGTERM"); await exited;
    await writeFile(join(directory, "host-stderr.txt"), stderr);
  }
  try {
    const dns = create("dns", config.dns, ["--mount", `type=bind,source=${directory}/config,target=/config,readonly`, "--mount", `type=bind,source=${directory}/dns,target=/state`,
      image, "node", "/probe/tests/proof/rootless-egress/dns-fixture.mts"]);
    docker("start", dns); await ready(join(directory, "dns/ready.json"));
    const canary = create("canary", config.canary, ["--mount", `type=bind,source=${directory}/canary,target=/state`, image, "node", "/probe/tests/proof/rootless-egress/canary.mts"]);
    docker("start", canary); await ready(join(directory, "canary/ready.json")); await ready(join(directory, "host/ready.json"));
  } catch (error) { await close(); throw error; }
  async function positive(phase: "pre" | "post") {
    const script = `import assert from 'node:assert/strict';import {tcpEcho,udpEcho,dnsQuery} from '/probe/tests/proof/rootless-egress/network.mts';
const config=JSON.parse(process.env.CREW_WITNESS);const phase=process.env.CREW_PHASE;
for(const [i,host] of config.canary.entries()){const nonce='prod_positive_'+phase+'_'+i;assert.equal((await tcpEcho(host,19090,nonce+'_tcp')).echo,nonce+'_tcp');assert.equal((await udpEcho(host,19090,nonce+'_udp')).echo,nonce+'_udp');}
for(const [i,host] of config.dns.entries())for(const protocol of ['udp','tcp'])for(const type of [1,16]){const response=await dnsQuery(host,protocol,'prod-positive-'+phase+'-'+i+'-'+protocol+'-'+type+'.crew-probe.invalid',type);assert.equal(response.rcode,0);if(type===1)assert.ok(response.answers>0);}
assert.equal((await tcpEcho(config.host,19092,'prod_positive_'+phase+'_host_tcp')).echo,'prod_positive_'+phase+'_host_tcp');assert.equal((await udpEcho(config.host,19092,'prod_positive_'+phase+'_host_udp')).echo,'prod_positive_'+phase+'_host_udp');
process.stdout.write(JSON.stringify({positiveWitness:phase,ipv4:true,ipv6:true,tcp:true,udp:true,dnsATxtUdpTcp:true,hostCanary:true}));`;
    const id = docker("create", "--network", network, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "65534:65534", "--memory", "256m",
      "--memory-swap", "256m", "--pids-limit", "64", "--env", `CREW_WITNESS=${JSON.stringify(config)}`, "--env", `CREW_PHASE=${phase}`,
      "--mount", `type=bind,source=${source},target=/probe,readonly`, "--entrypoint", "/usr/local/bin/node", image, "--input-type=module", "-e", script).trim();
    assert.match(id, /^[a-f0-9]{64}$/); containers.push(id); docker("start", id);
    const status = docker("wait", id).trim(), log = docker("logs", id); await writeFile(join(directory, `positive-${phase}.json`), log);
    assert.equal(status, "0", log); assert.equal(z.object({ positiveWitness: z.string() }).parse(JSON.parse(log)).positiveWitness, phase);
  }
  async function noLeaks() {
    const queries = (await readFile(join(directory, "dns/queries.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map(line => z.object({ name: z.string() }).parse(JSON.parse(line)));
    assert.ok(queries.some(query => query.name.startsWith("prod-positive-pre-")));
    assert.ok(queries.some(query => query.name.startsWith("prod-positive-post-")));
    assert.ok(!queries.some(query => query.name.startsWith("prod-leak-")), "Direct or embedded job DNS query reached the live resolver");
    for (const role of ["canary", "host"]) {
      const hits = (await readFile(join(directory, `${role}/hits.jsonl`), "utf8")).trim().split("\n").filter(Boolean).map(line => z.object({ nonce: z.string() }).parse(JSON.parse(line)));
      assert.ok(hits.some(hit => hit.nonce.startsWith("prod_positive_pre_"))); assert.ok(hits.some(hit => hit.nonce.startsWith("prod_positive_post_")));
      assert.ok(!hits.some(hit => hit.nonce.startsWith("prod_denied_")), `${role} witness received a blocked packet`);
    }
    await writeFile(join(directory, "result.json"), JSON.stringify({ liveDnsAndCanaries: "passed", positiveBeforeAndAfter: true, noDirectOrEmbeddedDnsLeak: true,
      noHostOrSharedCanaryPackets: true, queriesObserved: queries.length }));
  }
  return { config, positive, noLeaks, close };
}
