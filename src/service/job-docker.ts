import { request } from "node:http";
import { lstat, readFile, realpath } from "node:fs/promises";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { RuntimeRefused } from "./job-runtime-refusal.ts";
import { dockerLogText, lastCommandProgress } from "./job-tool-progress-protocol.ts";

const containerId = z.string().regex(/^[a-f0-9]{64}$/);
const absolute = z.string().startsWith("/").refine(value => !value.includes("\0"));
export const dockerConfiguration = z.strictObject({ socket: absolute, imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/) });
export const containerObservation = z.object({ Id: containerId, Name: z.string(), Image: z.string(),
  Config: z.object({ User: z.string(), Labels: z.record(z.string(), z.string()), OpenStdin: z.boolean(), Tty: z.boolean(), Entrypoint: z.array(z.string()), Cmd: z.array(z.string()).nullable().default(null), Env: z.array(z.string()).optional(), WorkingDir: z.string().optional() }),
  State: z.object({ Status: z.string(), Running: z.boolean(), Restarting: z.boolean(), Dead: z.boolean(), Pid: z.int().nonnegative(), ExitCode: z.int(), FinishedAt: z.string(), StartedAt: z.string(), OOMKilled: z.boolean(), Health: z.object({ Status: z.string() }).optional() }),
  HostConfig: z.object({ ReadonlyRootfs: z.boolean(), Privileged: z.boolean(), NetworkMode: z.string(), PidMode: z.string(), IpcMode: z.string(), AutoRemove: z.boolean(),
    Memory: z.number(), MemorySwap: z.number(), NanoCpus: z.number(), PidsLimit: z.number(), CapDrop: z.array(z.string()), SecurityOpt: z.array(z.string()), RestartPolicy: z.object({ Name: z.string() }),
    CapAdd: z.array(z.string()).nullable().optional(), GroupAdd: z.array(z.string()).nullable().optional(), Devices: z.array(z.unknown()).nullable().optional(), DeviceRequests: z.array(z.unknown()).nullable().optional(),
    UsernsMode: z.string().optional(), UTSMode: z.string().optional(), CgroupnsMode: z.string().optional(), Init: z.boolean().nullable().optional(), Tmpfs: z.record(z.string(), z.string()).nullable().optional() }),
  Mounts: z.array(z.object({ Type: z.string(), Source: z.string(), Destination: z.string(), RW: z.boolean() })),
  NetworkSettings: z.object({ Networks: z.record(z.string(), z.object({ NetworkID: z.string(), IPAddress: z.string(), GlobalIPv6Address: z.string() })) }),
});
export type ContainerObservation = z.infer<typeof containerObservation>;
export const networkObservation = z.object({ Id: containerId, Name: z.string(), Driver: z.literal("bridge"), Internal: z.boolean(), EnableIPv6: z.boolean(),
  Labels: z.record(z.string(), z.string()), Options: z.record(z.string(), z.string()), IPAM: z.object({ Driver: z.literal("default"), Config: z.array(z.object({ Subnet: z.string(), Gateway: z.string() })) }),
  Containers: z.record(z.string(), z.object({ Name: z.string() })),
});
export type NetworkObservation = z.infer<typeof networkObservation>;
const hold = () => new RuntimeRefused("runtime_recovery_required");

/** Talks only to a verified, execution-account-owned rootless Unix socket.
 * A timed-out mutation may still have reached Docker; callers must persist its
 * intent first and reconcile its known identity, never repeat a start. */
export class JobDocker {
  readonly config: z.infer<typeof dockerConfiguration>;
  readonly uid: number;
  private constructor(config: z.infer<typeof dockerConfiguration>, uid: number) { this.config = config; this.uid = uid; }
  static async open(input: unknown, installationId: string) {
    const config = dockerConfiguration.parse(input), uid = process.getuid?.();
    if (uid === undefined || uid < 1000 || uid !== process.geteuid?.()) throw new RuntimeRefused("host_unqualified");
    const metadata = await lstat(config.socket);
    if (!metadata.isSocket() || metadata.uid !== uid || (metadata.mode & 0o007) || await realpath(config.socket) !== config.socket) throw new RuntimeRefused("host_unqualified");
    const docker = new JobDocker(config, uid);
    const info = z.object({ ServerVersion: z.literal("29.10.1"), SecurityOptions: z.array(z.string()), CgroupVersion: z.literal("2"), CgroupDriver: z.literal("systemd") })
      .parse(JSON.parse((await docker.call("GET", "/info")).toString("utf8")));
    if (!info.SecurityOptions.some(value => value.startsWith("name=rootless")) || !info.SecurityOptions.some(value => value.startsWith("name=seccomp"))) throw new RuntimeRefused("host_unqualified");
    z.object({ Id: z.literal(config.imageId), Config: z.object({ User: z.literal("65534:65534"), Entrypoint: z.tuple([z.literal("/usr/local/bin/crew-tool-launch"), z.literal("/usr/local/bin/node"), z.literal("--disable-sigusr1"), z.literal("/opt/crew-tool.mjs")]) }) })
      .parse(JSON.parse((await docker.call("GET", `/images/${config.imageId}/json`)).toString("utf8")));
    await docker.qualifyCgroup(z.uuid().parse(installationId));
    return docker;
  }
  private call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, accepted = [200, 201, 204], timeout = 10000): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const operation = request({ socketPath: this.config.socket, path: `/v1.53${path}`, method,
        headers: encoded ? { "content-type": "application/json", "content-length": encoded.length } : {} }, response => {
        const chunks: Buffer[] = []; let size = 0;
        response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 1024 ** 2 + 65536) operation.destroy(hold()); else chunks.push(chunk); });
        response.once("error", () => reject(hold()));
        response.once("end", () => {
          if (!accepted.includes(response.statusCode ?? 0)) { reject(hold()); return; }
          resolve(Buffer.concat(chunks));
        });
      });
      const timer = setTimeout(() => operation.destroy(hold()), timeout);
      operation.once("close", () => clearTimeout(timer));
      operation.once("error", () => reject(hold())); operation.end(encoded);
    });
  }
  async managed(input: { installationId: string; role: "attempt" | "proxy" }) {
    const filters = encodeURIComponent(JSON.stringify({ label: [`crew.installation=${z.uuid().parse(input.installationId)}`, `crew.role=${input.role}`] }));
    return z.array(z.object({ Id: containerId })).parse(JSON.parse((await this.call("GET", `/containers/json?all=1&filters=${filters}`)).toString("utf8"))).map(value => value.Id);
  }
  async inspect(idOrName: string): Promise<ContainerObservation | null> {
    if (!/^(?:[a-f0-9]{64}|crew-(?:attempt|preflight|proxy)-[a-f0-9-]{36})$/.test(idOrName)) throw hold();
    const bytes = await this.call("GET", `/containers/${idOrName}/json`, undefined, [200, 404]);
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    const observed = containerObservation.safeParse(value);
    if (observed.success) return observed.data;
    // Docker's exact missing-container response has no successful inspect shape.
    if (z.object({ message: z.string().startsWith("No such container:") }).safeParse(value).success) return null;
    process.stderr.write(JSON.stringify({ event: "crew.runtime.inspect_refused", fields: observed.error.issues.map(issue => ({ path: issue.path, code: issue.code })) }) + "\n");
    throw hold();
  }
  async create(name: string, body: unknown) {
    if (!/^crew-(?:attempt|preflight|proxy)-[a-f0-9-]{36}$/.test(name)) throw hold();
    return z.object({ Id: containerId }).parse(JSON.parse((await this.call("POST", `/containers/create?name=${name}`, body)).toString("utf8"))).Id;
  }
  async start(id: string) { await this.call("POST", `/containers/${containerId.parse(id)}/start`); }
  async stop(id: string) { await this.call("POST", `/containers/${containerId.parse(id)}/stop?t=5`, undefined, [204, 304]); }
  async remove(id: string) { await this.call("DELETE", `/containers/${containerId.parse(id)}?force=1`, undefined, [204, 404]); }
  async image(id: string) {
    if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw hold();
    return z.object({ Id: z.literal(id), Config: z.object({ User: z.string(), Entrypoint: z.array(z.string()) }) })
      .parse(JSON.parse((await this.call("GET", `/images/${id}/json`)).toString("utf8")));
  }
  async networks(installationId: string) {
    const filters = encodeURIComponent(JSON.stringify({ label: [`crew.installation=${z.uuid().parse(installationId)}`] }));
    return z.array(z.object({ Id: containerId, Name: z.string() })).parse(JSON.parse((await this.call("GET", `/networks?filters=${filters}`)).toString("utf8")));
  }
  async network(idOrName: string): Promise<NetworkObservation | null> {
    if (!/^(?:[a-f0-9]{64}|crew-(?:job|egress)-[a-f0-9-]{36})$/.test(idOrName)) throw hold();
    const value: unknown = JSON.parse((await this.call("GET", `/networks/${idOrName}`, undefined, [200, 404])).toString("utf8"));
    const parsed = networkObservation.safeParse(value); if (parsed.success) return parsed.data;
    if (z.object({ message: z.string().regex(/^network .+ not found$/) }).safeParse(value).success) return null;
    throw hold();
  }
  async createNetwork(input: { name: string; internal: boolean; labels: Record<string, string>; bridge: string; subnets: Array<{ Subnet: string; Gateway: string }> }) {
    if (!/^crew-(?:job|egress)-[a-f0-9-]{36}$/.test(input.name) || !/^cw[je][a-f0-9]{10}$/.test(input.bridge)) throw hold();
    return z.object({ Id: containerId }).parse(JSON.parse((await this.call("POST", "/networks/create", { Name: input.name, Driver: "bridge", CheckDuplicate: true,
      Internal: input.internal, EnableIPv6: true, Labels: input.labels, Options: { "com.docker.network.bridge.name": input.bridge }, IPAM: { Driver: "default", Config: input.subnets } })).toString("utf8"))).Id;
  }
  async connectNetwork(input: { networkId: string; containerId: string; addresses: { ipv4: string; ipv6: string } | null }) {
    await this.call("POST", `/networks/${containerId.parse(input.networkId)}/connect`, { Container: containerId.parse(input.containerId),
      EndpointConfig: { IPAMConfig: input.addresses ? { IPv4Address: input.addresses.ipv4, IPv6Address: input.addresses.ipv6 } : {} } }, [200, 201, 204]);
  }
  async removeNetwork(id: string) { await this.call("DELETE", `/networks/${containerId.parse(id)}`, undefined, [204, 404]); }
  async logs(id: string) {
    const bytes = await this.call("GET", `/containers/${containerId.parse(id)}/logs?stdout=1&stderr=0`);
    return dockerLogText(bytes, 1, 32769);
  }
  async commandProgress(id: string) {
    const bytes = await this.call("GET", `/containers/${containerId.parse(id)}/logs?stdout=0&stderr=1&tail=64`, undefined, [200], 1000);
    return lastCommandProgress(dockerLogText(bytes, 2, 1_048_576));
  }
  async confirmEmpty(id: string) {
    containerId.parse(id);
    const path = `/sys/fs/cgroup/user.slice/user-${this.uid}.slice/user@${this.uid}.service/user.slice/docker-${id}.scope`;
    try {
      const events = await readFile(`${path}/cgroup.events`, "utf8");
      if (!/^populated 0$/m.test(events)) throw hold();
      return { path, observation: "empty" } as const;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      return { path, observation: "absent" } as const;
    }
  }
  async confirmProcessScope(observation: ContainerObservation) {
    if (!observation.State.Running || observation.State.Pid <= 0) throw hold();
    const expected = `/user.slice/user-${this.uid}.slice/user@${this.uid}.service/user.slice/docker-${observation.Id}.scope`;
    if ((await readFile(`/proc/${observation.State.Pid}/cgroup`, "utf8")).trim() !== `0::${expected}`) throw hold();
  }
  private async qualifyCgroup(installationId: string) {
    // A fixed credential-free process, no repository mounts and no networking.
    // Its exact name/labels allow cleanup after an interrupted preflight. No job
    // effect or start receipt is inferred from this separate host qualification.
    const name = `crew-preflight-${installationId}`;
    const verify = (observation: ContainerObservation) => {
      if (observation.Name !== `/${name}` || observation.Image !== this.config.imageId || observation.Config.Labels["crew.role"] !== "preflight" ||
          observation.Config.Labels["crew.installation"] !== installationId || observation.Config.User !== "65534:65534" ||
          observation.Mounts.length || observation.HostConfig.NetworkMode !== "none" || !observation.HostConfig.ReadonlyRootfs || observation.HostConfig.Privileged) throw hold();
    };
    const previous = await this.inspect(name);
    if (previous) { verify(previous); await this.remove(previous.Id); await this.confirmEmpty(previous.Id); }
    let id: string | undefined;
    try {
      id = await this.create(name, { Image: this.config.imageId, Entrypoint: ["/usr/local/bin/node", "-e", "setInterval(()=>{},1000)"], User: "65534:65534",
        Labels: { "crew.role": "preflight", "crew.installation": installationId }, HostConfig: { NetworkMode: "none", ReadonlyRootfs: true,
          CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], Memory: 128 * 1024 ** 2, MemorySwap: 128 * 1024 ** 2, NanoCpus: 250000000, PidsLimit: 32,
          RestartPolicy: { Name: "no" }, LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } } } });
      await this.start(id);
      const observation = await this.inspect(id); if (!observation) throw hold(); verify(observation);
      await this.confirmProcessScope(observation);
    } finally {
      const observation = await this.inspect(id ?? name);
      if (observation) {
        verify(observation); await this.remove(observation.Id);
        // Scope teardown can finish just after Docker acknowledges removal.
        for (let attempt = 0; ; attempt++) {
          try { await this.confirmEmpty(observation.Id); break; }
          catch (error) { if (attempt >= 20) throw error; await delay(50); }
        }
      }
    }
  }
}
