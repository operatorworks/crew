import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, chown, link, readFile, readdir, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import { Writable } from "node:stream";
import { z } from "zod";
import { JobBrokerClient } from "../../src/service/job-broker-client.ts";
import { JobWorkspaces } from "../../src/service/job-workspace-client.ts";
import { brokerFetchArtifactRead, brokerArtifactRead, brokerArtifactDescriptor, brokerArtifactSelection } from "../../src/service/job-broker-artifact-contract.ts";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { gitBundleHeader } from "../../src/service/job-git-bundle-contract.ts";
import { gitSourceTree, gitSourceTreeReceiptFor } from "../../src/service/job-git-source-tree.ts";
import { checkoutImport } from "../../src/service/job-checkout-contract.ts";
import { qualifyCheckoutImport } from "./checkout-import-guest.mts";

type DirectReader = { readArtifact(input: unknown, destination: Writable, hooks: { ready(): void; verified(): void }, signal: AbortSignal): Promise<z.infer<typeof brokerArtifactDescriptor>> };

async function malformedResponses(client: JobBrokerClient, read: z.infer<typeof brokerArtifactRead>, bytes: Buffer, source?: z.infer<typeof gitSourceTree>) {
  const descriptor = brokerArtifactSelection(read), socket = join(dirname(client.config.socket), "owned-artifact-response-" + randomUUID());
  let mode = "", requests = 0; const blockedWrite = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    requests++; request.resume(); response.on("error", () => {});
    const headers: Record<string, string> = { "content-type": "application/octet-stream", connection: "close", trailer: "x-crew-artifact-verified",
      "x-crew-broker-identity": canonicalDigest(client.config.identity), "x-crew-artifact-descriptor": canonicalDigest(descriptor) };
    if (mode === "identity") headers["x-crew-broker-identity"] = "0".repeat(64);
    if (mode === "descriptor") headers["x-crew-artifact-descriptor"] = "0".repeat(64);
    if (mode === "content_length") { delete headers.trailer; headers["content-length"] = String(bytes.length); }
    response.writeHead(200, headers);
    if (mode === "blocked_disconnect") { response.write(bytes.subarray(0, 4096)); void blockedWrite.promise.then(() => response.destroy()); return; }
    if (mode === "disconnect") { response.write(bytes.subarray(0, 1)); setImmediate(() => response.destroy()); return; }
    const body = mode === "short" ? bytes.subarray(0, -1) : mode === "long" ? Buffer.concat([bytes, Buffer.of(0)]) : Buffer.from(bytes);
    if (mode === "digest") body[body.length - 1] ^= 1;
    response.write(body);
    if (mode !== "missing_trailer" && mode !== "content_length") response.addTrailers({ "x-crew-artifact-verified": mode === "wrong_trailer" ? "0".repeat(64) : descriptor.digest });
    response.end();
  });
  await new Promise<void>(resolve => server.listen(socket, resolve)); await chown(socket, 0, client.config.clientGid); await chmod(socket, 0o660);
  try {
    const peer = new JobBrokerClient({ ...client.config, socket });
    const modes = ["identity", "descriptor", "short", "long", "digest", "missing_trailer", "wrong_trailer", "content_length", "disconnect"];
    for (mode of modes) await assert.rejects(read.artifact === "source" ? peer.readSourceTree(read, AbortSignal.timeout(5000)) :
      read.artifact === "configuration" && source ? peer.readConfiguration({read,source,signal:AbortSignal.timeout(5000)}) :
      peer.readArtifact(read, new Writable({ write(_chunk, _encoding, done) { done(); } }), AbortSignal.timeout(5000)), mode);
    mode = "blocked_disconnect"; let destinationClosed = false;
    const blocked = new Writable({ highWaterMark: 1, write() { blockedWrite.resolve(); }, destroy(error, done) { destinationClosed = true; done(error); } });
    await assert.rejects(peer.readArtifact(read, blocked, AbortSignal.timeout(5000)));
    assert.equal(destinationClosed, true, "A transport failure closes the blocked destination before returning");
    assert.equal(requests, modes.length + 1, "Malformed responses never trigger a transport retry");
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(socket, { force: true }); }
}

/** Actual Root files and private Unix IPC, using only the owned SQL+SSH seed. */
export async function qualifyBrokerArtifacts(input: { client: JobBrokerClient; direct: DirectReader; workspaces: JobWorkspaces; read: z.infer<typeof brokerArtifactRead> }) {
  const { client, direct, workspaces } = input, read = brokerFetchArtifactRead.parse(input.read), descriptor = brokerArtifactSelection(read), operationId = descriptor.operationId;
  const originalOperations = (await client.inventory()).registry.attempts.filter(attempt => attempt.jobId === read.scope.jobId)
    .map(attempt => attempt.operationId).sort();
  async function collect(request: typeof read) {
    const chunks: Buffer[] = []; let bytes = 0;
    const sink = new Writable({ write(chunk, _encoding, done) { bytes += chunk.length; if (bytes > 2 * 1024 ** 2) { done(new Error("Owned fixture unexpectedly large")); return; } chunks.push(Buffer.from(chunk)); done(); } });
    const receipt = await client.readArtifact(request, sink, AbortSignal.timeout(10000));
    const body = Buffer.concat(chunks); assert.equal(body.length, receipt.bytes); assert.equal(createHash("sha256").update(body).digest("hex"), receipt.digest);
    assert.deepEqual(receipt, brokerArtifactSelection(request)); return body;
  }
  const bundle = await collect(read);
  await malformedResponses(client, read, bundle);
  assert.ok(bundle.length > 256 * 1024, "A real multichunk bundle exercises bounded reads and backpressure");
  const evidence = read.completion.evidence;
  assert.equal(evidence.backend, "broker"); if (evidence.backend !== "broker" || evidence.worker?.facts.kind !== "fetch" || !evidence.worker.facts.sourceTree) throw new Error("Missing owned fetch receipt");
  const facts = evidence.worker.facts, header = gitBundleHeader(facts.bundle);
  assert.ok(bundle.subarray(0, header.length).equals(header));
  const source = gitSourceTree.parse(JSON.parse((await collect({ ...read, artifact: "source" })).toString("utf8")));
  assert.deepEqual(await client.readSourceTree({ ...read, artifact: "source" }, AbortSignal.timeout(10000)), source);
  await malformedResponses(client, { ...read, artifact: "source" }, Buffer.from(canonical(source)));
  assert.deepEqual(gitSourceTreeReceiptFor({ sourceId: facts.sourceTree!.sourceId, source }), facts.sourceTree);
  assert.deepEqual(source.entries.map(entry => entry.path), ["README.md", "payload.bin"]);
  assert.ok(facts.configuration);
  const configurationRead = { ...read, artifact: "configuration" } satisfies typeof read;
  const configuration = await client.readConfiguration({read:configurationRead,source,signal:AbortSignal.timeout(10000)});
  assert.equal(configuration.kind,"complete"); assert.ok(configuration.kind === "complete" && configuration.files.length === 0);
  assert.equal(canonicalDigest(configuration),facts.configuration.digest);
  await malformedResponses(client,configurationRead,Buffer.from(canonical(configuration)),source);
  const lease = await workspaces.inspectBroker(read.scope.jobId);
  const configurationPath = join(lease.root,"work/repository",`crew-config-${operationId}.json`);
  const savedConfiguration = await readFile(configurationPath);
  await chmod(configurationPath,0o600); await writeFile(configurationPath,"{}"); await chmod(configurationPath,0o444);
  try { await assert.rejects(client.readConfiguration({read:configurationRead,source,signal:AbortSignal.timeout(10000)})); }
  finally { await chmod(configurationPath,0o600); await writeFile(configurationPath,savedConfiguration); await chmod(configurationPath,0o444); }
  const runtimeLease = await workspaces.inspectForBroker(read.scope.jobId, 1000), importRequest = checkoutImport.parse({ version: 1, operationId: randomUUID(), bundle: facts.bundle, source: facts.sourceTree });
  const stageRequest = { ...read.scope, operationId: importRequest.operationId, attemptId: randomUUID(), leaseDigest: canonicalDigest(runtimeLease) };
  const stage = await workspaces.prepareCheckoutStage(stageRequest); assert.equal(stage.kind, "created"); if (stage.kind !== "created") assert.fail();
  assert.deepEqual(await workspaces.prepareCheckoutStage(stageRequest), { ...stage, kind: "retained" });
  assert.deepEqual(await workspaces.inspectCheckoutStage(stageRequest, read.scope), { ...stage, kind: "retained" });
  await assert.rejects(workspaces.prepareCheckoutStage({ ...stageRequest, leaseDigest: "0".repeat(64) }));
  await assert.rejects(workspaces.prepareCheckoutStage({ ...stageRequest, adoptionId: randomUUID() }));
  const imported = await qualifyCheckoutImport({ request: importRequest, source, bundle, lease, runtimeLease, stageReceipt: stage.receipt });
  await assert.rejects(collect({ ...read, scope: { ...read.scope, adoptionId: randomUUID() } }));
  await assert.rejects(collect({ ...read, scope: { ...read.scope, generation: 2 } }));
  await assert.rejects(collect({ ...read, completion: { ...read.completion, evidence: { ...evidence, outputDigest: "0".repeat(64) } } }));

  const path = join(lease.root, "work/repository", `crew-bundle-${operationId}.bundle`), alias = path + ".owned-test";
  await link(path, alias);
  try { await assert.rejects(collect(read)); } finally { await unlink(alias); }
  await rename(path, alias); await symlink(alias, path);
  try { await assert.rejects(collect(read)); } finally { await unlink(path); await rename(alias, path); }
  await chmod(path, 0o600); await writeFile(path, bundle.subarray(0, 1)); await chmod(path, 0o400);
  try { await assert.rejects(collect(read)); }
  finally { await chmod(path, 0o600); await writeFile(path, bundle); await chmod(path, 0o400); }
  const corrupted = Buffer.from(bundle); corrupted[corrupted.length - 1] ^= 1;
  await chmod(path, 0o600); await writeFile(path, corrupted); await chmod(path, 0o400);
  try { await assert.rejects(collect(read)); }
  finally { await chmod(path, 0o600); await writeFile(path, bundle); await chmod(path, 0o400); }
  assert.ok((await readFile(path)).equals(bundle)); await collect(read);

  const cancellation = new AbortController();
  const cancelledSink = new Writable({ write(_chunk, _encoding, done) { cancellation.abort(); done(); } });
  await assert.rejects(client.readArtifact(read, cancelledSink, cancellation.signal));

  async function openBundleDescriptors() {
    const descriptors = await Promise.allSettled((await readdir("/proc/self/fd")).map(fd => readlink(`/proc/self/fd/${fd}`)));
    return descriptors.filter(result => result.status === "fulfilled" && result.value === path).length;
  }
  // A deliberately blocked destination keeps actual Root source descriptors
  // live; Stop must abort the pipeline, not merely remove an inventory row.
  const started = Promise.withResolvers<void>(), sink = new Writable({ highWaterMark: 1, write() { started.resolve(); } });
  const pending = direct.readArtifact(read, sink, { ready() {}, verified() { throw new Error("A blocked read cannot qualify"); } }, AbortSignal.timeout(10000));
  const outcome = Promise.allSettled([pending]);
  await Promise.race([started.promise, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("Source never streamed")), 5000); timer.unref(); })]);
  const active = await client.inventory(); assert.ok(active.artifactReads.some(task => task.scope.jobId === read.scope.jobId));
  assert.ok(await openBundleDescriptors() > 0);
  await client.adopt({ jobId: read.scope.jobId, previousGeneration: 0, adoptionId: read.scope.adoptionId });
  assert.ok(await openBundleDescriptors() > 0, "Repeating the same adoption must preserve the current generation's read");
  const scope = { jobId: read.scope.jobId, generation: read.scope.generation };
  await client.terminate(scope); assert.equal((await outcome)[0].status, "rejected");
  assert.equal(await openBundleDescriptors(), 0); assert.equal((await client.inventory()).artifactReads.length, 0);
  await client.quiesce(scope); await assert.rejects(collect(read));

  const adoptionId = randomUUID(); await client.adopt({ jobId: read.scope.jobId, previousGeneration: 1, adoptionId });
  await assert.rejects(collect(read));
  const historical = { ...read, scope: { ...read.scope, generation: 2, adoptionId } };
  await assert.rejects(client.terminate(scope));
  assert.equal(canonicalDigest(await collect(historical)), canonicalDigest(bundle));
  const nextScope = { jobId: historical.scope.jobId, generation: historical.scope.generation };
  await client.terminate(nextScope); await client.quiesce(nextScope);
  assert.deepEqual((await client.inventory()).registry.attempts.filter(attempt => attempt.jobId === read.scope.jobId)
    .map(attempt => attempt.operationId).sort(), originalOperations);
  return { completedProducerReadAfterAck: true, historicalProducerReadUnderCurrentFence: true, actualBundleAndSourceStream: true, actualConfigurationStream: true,
    tamperedOrLinkedArtifactsRefused: true, malformedResponsesRejectedWithoutRetry: true, consumerCancellationClosed: true, stopWaitedForActualArtifactDescriptors: true,
    duplicateAdoptionPreservedRead: true, staleStopDidNotSealCurrentGeneration: true, checkoutImport: imported };
}
