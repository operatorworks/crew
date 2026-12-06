import { lstat, realpath } from "node:fs/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { constants as osConstants } from "node:os";
import { z } from "zod";
import { brokerLaunchReceipt, brokerViewReceipt } from "./job-broker-launch-contract.ts";
import { brokerExit } from "./job-broker-process-contract.ts";
import { brokerWorkerDiagnostic } from "./job-broker-worker-contract.ts";
import { pushReadWorkerDiagnostic } from "./job-push-read-worker-contract.ts";
import { brokerWatchWorkerDiagnostic } from "./job-watch-broker-contract.ts";
import type { brokerDispatchConfiguration } from "./job-broker-program-contract.ts";
import type { brokerWorkspaceLease } from "./job-workspace-contract.ts";
import { BrokerStateRefused } from "./job-broker-state.ts";

const hold = () => new BrokerStateRefused("broker_recovery_required");
const nativeDiagnostic = z.union([brokerWorkerDiagnostic, pushReadWorkerDiagnostic,brokerWatchWorkerDiagnostic]);
export async function requireProtectedBrokerProgram(path: string, executable: boolean, directory = false) {
  if (await realpath(path) !== path) throw hold();
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = await lstat(parent); if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw hold();
    if (parent === "/") break;
  }
  const info = await lstat(path);
  if (info.uid !== 0 || (info.mode & 0o022) || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1 || (executable && !(info.mode & 0o111)))) throw hold();
}

/** Fixed native launch only. The Root dispatchers supply their own retained
 * state writer; no launch or SQL callback is accepted over the service API. */
export function launchBrokerNative(input: { task: { cancellation: AbortController; child: ChildProcessWithoutNullStreams | null };
  attemptId: string; jobId: string; configuration: z.infer<typeof brokerDispatchConfiguration>; worker: string;
  lease: z.infer<typeof brokerWorkspaceLease>; mode: z.infer<typeof brokerViewReceipt>["mode"];
  recordExit(observed: z.infer<typeof brokerExit> | null): Promise<unknown> }) {
  const { task, attemptId, jobId, configuration: config, worker, lease, mode, recordExit } = input;
  task.cancellation.signal.throwIfAborted();
  const nonce = randomBytes(32).toString("hex");
  const child = spawn(config.launcher, [config.cgroupRoot, attemptId, String(config.credentialUid), String(config.credentialGid), config.node, worker,
    nonce, lease.root, String(lease.projectId), lease.rootInode, mode, String(process.pid)], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
  task.child = child;
  const ready = Promise.withResolvers<z.infer<typeof brokerLaunchReceipt>>(), closed = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let pending = Buffer.alloc(0), received = false, diagnostics = 0;
  const fail = () => { clearTimeout(timer); ready.reject(hold()); task.cancellation.abort(); child.stdin.destroy(); child.kill("SIGKILL"); };
  const timer = setTimeout(fail, 10000);
  child.stdin.on("error", () => {});
  child.once("error", fail);
  let diagnosticBytes=Buffer.alloc(0);
  child.stderr.on("data", bytes => {
    diagnostics += bytes.length;if(diagnostics>16384){fail();return;}
    diagnosticBytes=Buffer.concat([diagnosticBytes,bytes]);
    for(let newline=diagnosticBytes.indexOf(10);newline>=0;newline=diagnosticBytes.indexOf(10)) {
      const line=diagnosticBytes.subarray(0,newline);diagnosticBytes=diagnosticBytes.subarray(newline+1);
      try {const diagnostic=nativeDiagnostic.safeParse(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(line)));
        if(diagnostic.success)process.stderr.write(JSON.stringify({...diagnostic.data,jobId:jobId,attemptId:attemptId})+"\n");
      } catch {}
    }
  });
  child.stdout.on("data", bytes => {
    if (received || pending.length + bytes.length > 16384) { fail(); return; }
    pending = Buffer.concat([pending, bytes]); const newline = pending.indexOf(10); if (newline < 0) return;
    try {
      if (newline !== pending.length - 1) throw hold();
      const value = brokerLaunchReceipt.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pending.subarray(0, newline))));
      if (value.attemptId !== attemptId || value.nonce !== nonce || value.pid !== child.pid) throw hold();
      received = true; clearTimeout(timer); ready.resolve(value);
    } catch { fail(); }
  });
  const cancel = () => fail(); task.cancellation.signal.addEventListener("abort", cancel, { once: true });
  child.once("close", (code, signal) => {
    clearTimeout(timer); task.cancellation.signal.removeEventListener("abort", cancel); ready.reject(hold());
    const parsed = brokerExit.safeParse(code !== null && signal === null ? { kind: "exit", code } :
      code === null && signal !== null ? { kind: "signal", signal: osConstants.signals[signal] } : null);
    const observed = parsed.success ? parsed.data : null;
    void Promise.resolve().then(() => recordExit(observed)).then(
      () => closed.resolve({ code, signal }), () => closed.reject(hold()));
  });
  ready.promise.catch(() => {}); closed.promise.catch(() => {});
  return { child, ready: ready.promise, closed: closed.promise, nonce };
}
