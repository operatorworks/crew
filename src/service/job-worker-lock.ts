import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, lstat, realpath, readFile } from "node:fs/promises";
import { z } from "zod";
import { OperationRefused } from "./job-operations.ts";

const path = z.string().startsWith("/").refine(value => !value.includes("\0"));
const configuration = z.strictObject({ directory: path, helper: path });
const receipt = z.strictObject({ pid: z.int().positive(), device: z.string().regex(/^[0-9]+$/), inode: z.string().regex(/^[0-9]+$/) });
const hold = () => new OperationRefused("recovery_required");

/** The callback holds this job's exclusive scope across asynchronous model/tool
 * work. A second process cannot acquire it until every descriptor copy closes.
 * There is no stale-lock deletion or heartbeat-based acquisition path. */
export async function withJobWorkerLock<T>(input: unknown, run: () => Promise<T>) {
  const value = configuration.parse(input), uid = process.getuid?.();
  if (uid === undefined || uid < 1000 || uid !== process.geteuid?.() || process.getgid?.() !== process.getegid?.()) throw hold();
  const file = await open(value.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const metadata = await file.stat({ bigint: true }), helper = await lstat(value.helper);
    if (!metadata.isDirectory() || metadata.uid !== BigInt(uid) || (metadata.mode & 0o7777n) !== 0o700n || await realpath(value.directory) !== value.directory ||
        !helper.isFile() || helper.nlink !== 1 || (helper.uid !== 0 && helper.uid !== uid) || (helper.mode & 0o022) || !(helper.mode & 0o100) ||
        await realpath(value.helper) !== value.helper) throw hold();
    const result = await new Promise<{ code: number | null; pid: number | undefined; stdout: string }>((resolve, reject) => {
      const child = spawn(value.helper, [String(process.pid)], { env: {}, stdio: ["ignore", "pipe", "pipe", file.fd] });
      let stdout = "", bytes = 0;
      const bound = (chunk: Buffer) => { bytes += chunk.length; if (bytes > 4096) child.kill("SIGKILL"); };
      child.stdout?.on("data", (chunk: Buffer) => { bound(chunk); if (bytes <= 4096) stdout += chunk.toString("utf8"); });
      child.stderr?.on("data", bound);
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("close", code => { clearTimeout(timer); resolve({ code, pid: child.pid, stdout }); });
    });
    if (result.code === 73) throw new OperationRefused("operation_busy");
    if (result.code !== 0) throw hold();
    const locked = receipt.parse(JSON.parse(result.stdout));
    const info = await readFile(`/proc/self/fdinfo/${file.fd}`, "utf8");
    const lock = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+\S+:(\d+)\s+0\s+EOF$/m.exec(info);
    if (locked.pid !== result.pid || locked.device !== metadata.dev.toString() || locked.inode !== metadata.ino.toString() ||
        !lock || Number(lock[1]) !== result.pid || lock[2] !== metadata.ino.toString()) throw hold();
    return await run();
  } finally { await file.close(); }
}
