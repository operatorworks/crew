import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { chmod, chown, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { candidateReceipt } from "../../src/service/job-candidate-contract.ts";
import type { workspaceLease } from "../../src/service/job-workspace-contract.ts";
import { materializeCandidate, verifyMaterializedCandidate } from "../../src/service/job-candidate-materialization.ts";

/** Real Root retained-object reader and project quota, with an actual UID1000
 * process. This proves host file isolation, not a Docker qualification policy. */
export async function qualifyCandidateMaterialization(input: { source: Parameters<typeof materializeCandidate>[0]["source"]; receipt: z.infer<typeof candidateReceipt>;
  lease: z.infer<typeof workspaceLease>; helper: string; node: string }) {
  assert.equal(process.getuid?.(), 0);
  const sourcePath = join(input.lease.root, ".crew-candidate-source-" + randomUUID()), outputs = join(input.lease.root, ".crew-candidate-output-" + randomUUID());
  const config = { directory: sourcePath, device: input.lease.device };
  const usage = () => z.object({ spaceBytes: z.number().nonnegative(), hardBytes: z.number().positive() }).parse(JSON.parse(execFileSync(input.helper,
    ["usage", dirname(input.lease.root), input.lease.device, String(input.lease.projectId)], { env: {}, encoding: "utf8", timeout: 10000 })));
  const before = usage(), source = input.source;
  let child: ReturnType<typeof spawn> | undefined, closed: Promise<void> | undefined;
  try {
    await mkdir(sourcePath, { mode: 0o700 }); await mkdir(outputs, { mode: 0o700 }); await chown(outputs, 1000, 1000);
    const materialized = await materializeCandidate({ receipt: input.receipt, source, configuration: config, signal: AbortSignal.timeout(30000) });
    const manifest = source.manifest; assert.equal(manifest.entries.length, 1);
    const entry = manifest.entries[0]; assert.equal(entry.kind, "file");
    const after = usage(); assert.ok(after.spaceBytes >= before.spaceBytes + entry.bytes); assert.equal(after.hardBytes, before.hardBytes);
    const payload = { source: sourcePath, outputs, path: entry.path, bytes: entry.bytes, digest: entry.digest };
    const program = `const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
      const input=JSON.parse(process.argv[1]);assert.equal(process.getuid(),1000);assert.equal(process.getgid(),1000);
      assert.equal(process.getgroups().includes(2000),false);
      const path=input.source+'/'+input.path,bytes=fs.readFileSync(path);assert.equal(bytes.length,input.bytes);
      assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),input.digest);
      assert.equal(fs.statSync(path).uid,0);assert.equal(fs.statSync(path).mode&4095,292);
      for(const mutate of [()=>fs.writeFileSync(path,'changed'),()=>fs.chmodSync(path,420),()=>fs.unlinkSync(path),()=>fs.writeFileSync(input.source+'/extra','changed')])
        assert.throws(mutate,error=>error.code==='EACCES'||error.code==='EPERM');
      fs.writeFileSync(input.outputs+'/result','actual independent test output');
      process.stdout.write(JSON.stringify({testerUid:process.getuid(),sourceReadable:true,sourceMutationsDenied:true,separateOutputsWritable:true}));`;
    child = spawn(input.node, ["--disable-sigusr1", "-e", program, JSON.stringify(payload)], { uid: 1000, gid: 1000, env: {}, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout?.on("data", bytes => { stdout += bytes.toString(); }); child.stderr?.on("data", bytes => { stderr += bytes.toString(); });
    const current = child;
    closed = new Promise<void>((resolve, reject) => { current.once("error", reject); current.once("close", (code, signal) => {
      if (code === 0 && signal === null) resolve(); else reject(new Error("Owned candidate tester failed: " + stderr));
    }); });
    await closed;
    const tested = z.strictObject({ testerUid: z.literal(1000), sourceReadable: z.literal(true), sourceMutationsDenied: z.literal(true), separateOutputsWritable: z.literal(true) }).parse(JSON.parse(stdout));
    await verifyMaterializedCandidate({ receipt: materialized, manifest, configuration: config, signal: AbortSignal.timeout(30000) });
    assert.equal(await readFile(join(outputs, "result"), "utf8"), "actual independent test output");
    const path = join(sourcePath, entry.path), original = await readFile(path); await chmod(path, 0o600);
    const changed = Buffer.from(original); changed[0] ^= 1; await writeFile(path, changed); await chmod(path, 0o444);
    await assert.rejects(verifyMaterializedCandidate({ receipt: materialized, manifest, configuration: config, signal: AbortSignal.timeout(30000) }));
    return { ...tested, actualRootRetainedBytes: true, retainedCopyChargedToProjectQuota: true, postCheckMutationInvalidates: true,
      actualReadOnlyContainerBind: "not_exercised", sourceRootUid: (await lstat(sourcePath)).uid };
  } finally {
    if (child?.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await closed?.catch(() => {}); }
    await rm(sourcePath, { recursive: true, force: true }); await rm(outputs, { recursive: true, force: true });
  }
}
