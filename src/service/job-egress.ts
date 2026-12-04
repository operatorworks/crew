import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { JobDocker, type NetworkObservation, type ContainerObservation } from "./job-docker.ts";
import { egressProxyConfig, egressLease } from "./job-egress-contract.ts";
import { egressCoverage } from "./job-egress-coverage.ts";
import { JobFirewall, jobFirewallIdentity } from "./job-egress-firewall.ts";
import { RootlessNetworkNamespace, networkNamespaceConfiguration } from "./job-network-namespace.ts";
import { sameAddress } from "./job-egress-policy.ts";
import { RuntimeState, RuntimeRefused } from "./job-runtime-state.ts";
import type { JobNetworks } from "./job-runtime.ts";

export const egressConfiguration = z.strictObject({ imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/), namespace: networkNamespaceConfiguration,
  ipv4Prefix: z.string().regex(/^(?:10\.[0-9]{1,3}|172\.(?:1[6-9]|2[0-9]|3[01])|192\.168)$/).refine(value => isIP(`${value}.1.0`) === 4),
  ipv6Prefix: z.string().regex(/^fd[a-f0-9]{2}:[a-f0-9]{1,4}:[a-f0-9]{1,4}$/),
  dns: egressProxyConfig.shape.dns, controls: egressProxyConfig.shape.controls,
});
export const jobEgressPolicyDigest = (input: unknown) => canonicalDigest(egressConfiguration.parse(input));
type Lease = z.infer<typeof egressLease>;
type Options = { state: RuntimeState; docker: JobDocker };
const hold = () => new RuntimeRefused("runtime_recovery_required");

/** Physical networks/proxies share the runtime's durable registry and kernel
 * lock. Runtime transitions are their single writer. No credential, workspace,
 * control socket or operator configuration enters a proxy container. */
export class JobEgress implements JobNetworks {
  readonly config: z.infer<typeof egressConfiguration>;
  readonly policyDigest: string;
  private readonly options: Options;
  private readonly firewall: JobFirewall;
  private constructor(options: Options, config: z.infer<typeof egressConfiguration>, firewall: JobFirewall) {
    this.options = options; this.config = config; this.firewall = firewall; this.policyDigest = jobEgressPolicyDigest(config);
  }
  static async open(options: Options, input: unknown) {
    const config = egressConfiguration.parse(input), { state, docker } = options;
    if (docker.config.socket !== `/run/user/${process.getuid?.()}/docker.sock`) throw new RuntimeRefused("host_unqualified");
    const image = await docker.image(config.imageId);
    if (image.Config.User !== "65534:65534" || JSON.stringify(image.Config.Entrypoint) !== JSON.stringify(["/usr/local/bin/node", "/opt/crew/job-egress-proxy.ts"])) throw new RuntimeRefused("host_unqualified");
    const namespace = await RootlessNetworkNamespace.open(state, config.namespace);
    const egress = new JobEgress(options, config, new JobFirewall(namespace)), installationId = state.snapshot().installationId;
    if (!state.networkState()) {
      if ((await docker.networks(installationId)).length || (await docker.managed({ installationId, role: "proxy" })).length) throw hold();
      await state.updateNetworkState({ sharedNetworkId: null, leases: [] });
    }
    const known = egress.records();
    for (const network of await docker.networks(installationId)) {
      if (network.Name !== egress.sharedName && !known.leases.some(lease => network.Name === egress.jobName(lease.jobId))) throw hold();
    }
    for (const id of await docker.managed({ installationId, role: "proxy" })) {
      const observed = await docker.inspect(id); if (!observed) throw hold();
      const lease = known.leases.find(lease => observed.Name === `/${egress.proxyName(lease.jobId)}`);
      if (!lease) throw hold(); egress.verifyProxy(lease, observed);
    }
    await egress.shared();
    return egress;
  }
  private get installationId() { return this.options.state.snapshot().installationId; }
  private get sharedName() { return `crew-egress-${this.installationId}`; }
  private jobName(jobId: string) { return `crew-job-${jobId}`; }
  private proxyName(jobId: string) { return `crew-proxy-${jobId}`; }
  private records() { const saved = this.options.state.networkState(); if (!saved) throw hold(); return saved; }
  async inventory() {
    const { docker } = this.options, records = this.records();
    const proxyIdentities = new Set(await docker.managed({ installationId: this.installationId, role: "proxy" }));
    const networkIdentities = new Set((await docker.networks(this.installationId)).map(network => network.Id));
    networkIdentities.add(records.sharedNetworkId ?? this.sharedName);
    for (const lease of records.leases) { proxyIdentities.add(lease.proxyId ?? this.proxyName(lease.jobId)); networkIdentities.add(lease.networkId ?? this.jobName(lease.jobId)); }
    const proxies: z.infer<typeof egressCoverage>["proxies"] = [], networks: z.infer<typeof egressCoverage>["networks"] = [];
    const unverifiedResources: z.infer<typeof egressCoverage>["unverifiedResources"] = [];
    for (const identity of proxyIdentities) {
      const proxy = await docker.inspect(identity); if (!proxy || proxies.some(item => item.id === proxy.Id)) continue;
      const lease = records.leases.find(lease => lease.proxyId === proxy.Id || proxy.Name === `/${this.proxyName(lease.jobId)}`);
      let verified = false;
      if (lease) try { this.verifyProxy(lease, proxy); verified = true; } catch { /* Retain the changed identity in coverage. */ }
      proxies.push({ id: proxy.Id, name: proxy.Name, jobId: lease?.jobId ?? null, verified, running: proxy.State.Running, pid: proxy.State.Pid });
      if (!verified) unverifiedResources.push({ kind: "proxy", id: proxy.Id });
    }
    for (const lease of records.leases) if (lease.proxyId && !proxies.some(proxy => proxy.id === lease.proxyId)) await docker.confirmEmpty(lease.proxyId);
    for (const identity of networkIdentities) {
      const network = await docker.network(identity); if (!network || networks.some(item => item.id === network.Id)) continue;
      const lease = records.leases.find(lease => lease.networkId === network.Id || network.Name === this.jobName(lease.jobId));
      const shared = !lease && (network.Id === records.sharedNetworkId || network.Name === this.sharedName);
      let verified = false;
      if (lease || shared) try { this.verifyNetwork(network, lease?.jobId ?? null, lease?.index ?? 255, lease ? lease.networkId : records.sharedNetworkId); verified = true; }
      catch { /* Unknown or changed bridges cannot be reported as settled. */ }
      networks.push({ id: network.Id, name: network.Name, jobId: lease?.jobId ?? null, verified, containerIds: Object.keys(network.Containers).sort() });
      if (!verified) unverifiedResources.push({ kind: "network", id: network.Id });
    }
    return egressCoverage.parse({ proxies, networks, unverifiedResources });
  }
  private labels(role: "egress" | "job-network" | "proxy", jobId?: string) {
    return { "crew.installation": this.installationId, "crew.policy": this.options.state.snapshot().policyDigest, "crew.role": role, ...(jobId ? { "crew.job": jobId } : {}) };
  }
  private addresses(index: number) {
    const prefix4 = `${this.config.ipv4Prefix}.${index}`, prefix6 = `${this.config.ipv6Prefix}:${index.toString(16)}`;
    return { subnets: [{ Subnet: `${prefix4}.0/28`, Gateway: `${prefix4}.1` }, { Subnet: `${prefix6}::/64`, Gateway: `${prefix6}::1` }], ipv4: `${prefix4}.2`, ipv6: `${prefix6}::2` };
  }
  private verifyNetwork(observed: NetworkObservation, jobId: string | null, index: number, expectedId: string | null) {
    const name = jobId ? this.jobName(jobId) : this.sharedName, identity = jobFirewallIdentity({ installationId: this.installationId, jobId: jobId ?? "shared" });
    const labels = this.labels(jobId ? "job-network" : "egress", jobId ?? undefined), expected = this.addresses(index).subnets;
    if ((expectedId && observed.Id !== expectedId) || observed.Name !== name || observed.Internal !== Boolean(jobId) || !observed.EnableIPv6 ||
        observed.Options["com.docker.network.bridge.name"] !== identity.bridge || Object.entries(labels).some(([key, value]) => observed.Labels[key] !== value) ||
        observed.IPAM.Config.length !== 2 || !expected.every(subnet => observed.IPAM.Config.some(actual => actual.Subnet.split("/")[1] === subnet.Subnet.split("/")[1] &&
          sameAddress(actual.Subnet.split("/")[0], subnet.Subnet.split("/")[0]) && sameAddress(actual.Gateway, subnet.Gateway)))) throw hold();
  }
  private async shared() {
    const { docker, state } = this.options, previous = this.records(), identity = jobFirewallIdentity({ installationId: this.installationId, jobId: "shared" });
    let observed = await docker.network(this.sharedName);
    if (!observed) {
      if (previous.sharedNetworkId) throw hold();
      const id = await docker.createNetwork({ name: this.sharedName, internal: false, bridge: identity.bridge, labels: this.labels("egress"), subnets: this.addresses(255).subnets });
      observed = await docker.network(id); if (!observed) throw hold();
    }
    this.verifyNetwork(observed, null, 255, previous.sharedNetworkId);
    if (!previous.sharedNetworkId) await state.updateNetworkState({ ...this.records(), sharedNetworkId: observed.Id });
    await this.firewall.ensure(identity);
    return observed;
  }
  private async saveLease(lease: Lease) {
    const records = this.records();
    await this.options.state.updateNetworkState({ ...records, leases: [...records.leases.filter(previous => previous.jobId !== lease.jobId), lease] });
    return lease;
  }
  private proxyConfig(lease: Lease) { const addresses = this.addresses(lease.index); return egressProxyConfig.parse({ bind: [addresses.ipv4, addresses.ipv6], dns: this.config.dns, controls: this.config.controls }); }
  private verifyProxy(lease: Lease, observed: ContainerObservation) {
    const labels = { ...this.labels("proxy", lease.jobId), "crew.proxy-config": canonicalDigest(this.proxyConfig(lease)) }, host = observed.HostConfig;
    if ((lease.proxyId && observed.Id !== lease.proxyId) || observed.Name !== `/${this.proxyName(lease.jobId)}` || observed.Image !== this.config.imageId || observed.Config.User !== "65534:65534" ||
        observed.Config.OpenStdin || observed.Config.Tty || Object.entries(labels).some(([key, value]) => observed.Config.Labels[key] !== value) || !host.ReadonlyRootfs || host.Privileged ||
        host.AutoRemove || host.RestartPolicy.Name !== "no" || host.NetworkMode !== this.jobName(lease.jobId) || host.PidMode !== "" || host.IpcMode !== "private" || observed.Mounts.length ||
        host.Memory !== 256 * 1024 ** 2 || host.MemorySwap !== 256 * 1024 ** 2 || host.NanoCpus !== 1000000000 || host.PidsLimit !== 64 ||
        host.CapDrop.length !== 1 || host.CapDrop[0] !== "ALL" || !host.SecurityOpt.includes("no-new-privileges")) throw hold();
  }
  async acquire(input: string) {
    const jobId = z.uuid().parse(input), { docker } = this.options;
    let lease = this.records().leases.find(lease => lease.jobId === jobId);
    if (lease?.phase === "revoking") throw hold();
    if (!lease) {
      const index = [1, 2].find(index => !this.records().leases.some(lease => lease.index === index));
      if (!index) throw new RuntimeRefused("runtime_busy");
      lease = await this.saveLease(egressLease.parse({ jobId, index, phase: "building", networkId: null, proxyId: null }));
    }
    const shared = await this.shared(), identity = jobFirewallIdentity({ installationId: this.installationId, jobId });
    let network = await docker.network(this.jobName(jobId));
    if (!network) {
      if (lease.networkId) throw hold();
      const id = await docker.createNetwork({ name: this.jobName(jobId), internal: true, bridge: identity.bridge, labels: this.labels("job-network", jobId), subnets: this.addresses(lease.index).subnets });
      network = await docker.network(id); if (!network) throw hold();
    }
    this.verifyNetwork(network, jobId, lease.index, lease.networkId);
    if (!lease.networkId) lease = await this.saveLease(egressLease.parse({ ...lease, networkId: network.Id }));
    await this.firewall.ensure(identity);
    const config = this.proxyConfig(lease);
    let proxy = await docker.inspect(lease.proxyId ?? this.proxyName(jobId));
    if (!proxy) {
      if (lease.proxyId) throw hold();
      const id = await docker.create(this.proxyName(jobId), { Image: this.config.imageId, User: "65534:65534", OpenStdin: false, Tty: false,
        Labels: { ...this.labels("proxy", jobId), "crew.proxy-config": canonicalDigest(config) },
        Env: ["CREW_EGRESS_PROXY=1", `CREW_EGRESS_CONFIG=${JSON.stringify(config)}`, "HOME=/tmp", "NODE_OPTIONS=", "NODE_PATH=", "NODE_USE_ENV_PROXY=0", "HTTP_PROXY=", "HTTPS_PROXY=", "http_proxy=", "https_proxy=", "ALL_PROXY=", "NO_PROXY="],
        NetworkingConfig: { EndpointsConfig: { [this.jobName(jobId)]: { IPAMConfig: { IPv4Address: config.bind[0], IPv6Address: config.bind[1] } } } },
        HostConfig: { NetworkMode: this.jobName(jobId), ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], Memory: 256 * 1024 ** 2,
          MemorySwap: 256 * 1024 ** 2, NanoCpus: 1000000000, PidsLimit: 64, Init: true, IpcMode: "private", AutoRemove: false, RestartPolicy: { Name: "no" },
          Sysctls: { "net.ipv4.ip_forward": "0", "net.ipv6.conf.all.forwarding": "0" }, Tmpfs: { "/tmp": "rw,nosuid,nodev,size=16m,mode=1777", "/state": "rw,nosuid,nodev,size=64k,mode=1777" },
          LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } } },
      });
      lease = await this.saveLease(egressLease.parse({ ...lease, proxyId: id }));
      proxy = await docker.inspect(id); if (!proxy) throw hold();
    }
    this.verifyProxy(lease, proxy);
    if (!proxy.NetworkSettings.Networks[this.sharedName]) await docker.connectNetwork({ networkId: shared.Id, containerId: proxy.Id, addresses: null });
    if (proxy.State.Status === "created") await docker.start(proxy.Id);
    for (let count = 0; count < 50; count++) {
      const observed = await docker.inspect(proxy.Id); if (!observed) throw hold(); this.verifyProxy(lease, observed);
      if (!observed.State.Running) throw hold();
      if (observed.State.Health?.Status === "healthy") {
        const expectedNetworks = [this.jobName(jobId), this.sharedName];
        const attached = observed.NetworkSettings.Networks, job = attached[this.jobName(jobId)], addresses = this.addresses(lease.index);
        if (Object.keys(attached).length !== 2 || !expectedNetworks.every(name => attached[name]) || job.NetworkID !== network.Id || attached[this.sharedName].NetworkID !== shared.Id ||
            !sameAddress(job.IPAddress, addresses.ipv4) || !sameAddress(job.GlobalIPv6Address, addresses.ipv6)) throw hold();
        await this.saveLease(egressLease.parse({ ...lease, phase: "ready", networkId: network.Id, proxyId: proxy.Id }));
        return { jobId, name: this.jobName(jobId), proxy: `http://${addresses.ipv4}:8080` };
      }
      await delay(200);
    }
    throw hold();
  }
  async release(input: string) {
    const jobId = z.uuid().parse(input), { docker, state } = this.options;
    let lease = this.records().leases.find(lease => lease.jobId === jobId); if (!lease) return;
    lease = await this.saveLease(egressLease.parse({ ...lease, phase: "revoking" }));
    const proxy = await docker.inspect(lease.proxyId ?? this.proxyName(jobId));
    if (proxy) { this.verifyProxy(lease, proxy); await docker.remove(proxy.Id); if (await docker.inspect(proxy.Id)) throw hold(); await docker.confirmEmpty(proxy.Id); }
    const network = await docker.network(lease.networkId ?? this.jobName(jobId));
    if (network) {
      this.verifyNetwork(network, jobId, lease.index, lease.networkId);
      // Terminate revokes proxy traffic before removing the still-running job.
      // Retain its bridge reservation until that job endpoint has disappeared.
      if (Object.keys(network.Containers).length) return;
      await docker.removeNetwork(network.Id);
    }
    await this.firewall.remove(jobFirewallIdentity({ installationId: this.installationId, jobId }));
    const records = this.records(); await state.updateNetworkState({ ...records, leases: records.leases.filter(lease => lease.jobId !== jobId) });
  }
  async decommission() {
    const { docker, state } = this.options, records = this.records();
    if (records.leases.length || (await docker.managed({ installationId: this.installationId, role: "attempt" })).length ||
        (await docker.managed({ installationId: this.installationId, role: "proxy" })).length) throw hold();
    const shared = await docker.network(records.sharedNetworkId ?? this.sharedName);
    if (shared) {
      this.verifyNetwork(shared, null, 255, records.sharedNetworkId);
      if (Object.keys(shared.Containers).length) throw hold(); await docker.removeNetwork(shared.Id);
    }
    await this.firewall.remove(jobFirewallIdentity({ installationId: this.installationId, jobId: "shared" }));
    await state.updateNetworkState({ sharedNetworkId: null, leases: [] });
  }
}
