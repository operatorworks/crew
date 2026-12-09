import { syntheticPublicationGrant, syntheticPublicationOwner } from "./job-publication-grant-fixture.ts";
import { brokerPublicationGrant } from "../../src/service/job-publication-grant-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { setImmediate } from "node:timers/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brokerIntent, brokerWorkspacePreparation } from "../../src/service/job-broker-contract.ts";
import { brokerApiRequest, brokerApiReplies, brokerApiReply, brokerCoverage, brokerCoverageSettledFor, brokerReplyMatches } from "../../src/service/job-broker-api-contract.ts";
import { JobBrokerClient, BrokerClientRefused } from "../../src/service/job-broker-client.ts";
import { jobBrokerConfiguration, jobBrokerPolicyDigest } from "../../src/service/job-broker-configuration.ts";
import { openJobBroker, readJobBrokerConfiguration, jobBrokerServer } from "../../src/service/job-broker-service.ts";
import { syntheticPushReadback } from "./job-push-readback-fixture.ts";
import { pushReadPermissionTarget } from "../../src/service/job-publication-readback-contract.ts";
import { brokerInventoryPolicy } from "../../src/service/job-broker-process-contract.ts";
import { brokerHttpPolicy, brokerHttpServer } from "../../src/service/job-broker-http.ts";

for (const disconnect of [true, false]) test(`HTTP work stays bounded with 32 ${disconnect ? "disconnected" : "connected"} unfinished ordinary requests`, { timeout: 15000 }, async () => {
  const release = Promise.withResolvers<void>();
  const started = Array.from({ length: brokerHttpPolicy.ordinary }, () => Promise.withResolvers<void>());
  let ordinary = 0, controls = 0, sockets = 0;
  const server = brokerHttpServer(async (request, response, classify) => {
    for await (const _chunk of request) { /* Consume the actual request body before classification. */ }
    const control = request.url === "/stop";
    if (!classify(control ? "control" : "ordinary")) { response.writeHead(429); response.end(); return; }
    if (control) { controls++; response.end(); return; }
    const index = ordinary++; started[index]?.resolve();
    await release.promise; response.end();
  });
  server.on("connection", socket => { sockets++; socket.once("close", () => sockets--); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") assert.fail();
  const clients: ReturnType<typeof call>[] = [];
  function call(path: string) {
    const result = Promise.withResolvers<number>();
    const request = httpRequest({ hostname: "127.0.0.1", port: typeof address === "object" && address ? address.port : 0, path, method: "POST", agent: false }, response => {
      response.resume(); response.once("end", () => result.resolve(response.statusCode ?? 0));
    });
    request.once("error", () => result.resolve(0));
    const closed = new Promise<void>(resolve => request.once("close", resolve));
    request.end("{}");
    return { request, result: result.promise, closed };
  }
  try {
    for (let index = 0; index < started.length; index++) {
      const client = call("/ordinary"); clients.push(client); await started[index].promise;
      if (disconnect) { client.request.destroy(); await client.closed; }
    }
    if (disconnect) {
      for (let turns = 0; sockets && turns < 100; turns++) await setImmediate();
      assert.equal(sockets, 0);
    } else assert.equal(sockets, brokerHttpPolicy.ordinary);
    assert.equal(await call("/ordinary").result, 429);
    assert.equal(ordinary, brokerHttpPolicy.ordinary, "An overflow request must not enter ordinary work");
    assert.equal(await call("/stop").result, 200);
    assert.equal(controls, 1, "Accepted control reaches its handler while all ordinary work is stalled");
    let stopped = false;
    const stopping = server.stop(); assert.equal(server.stop(), stopping);
    void stopping.then(() => { stopped = true; });
    await setImmediate(); assert.equal(stopped, false, "Socket closure cannot release unfinished handlers");
    release.resolve(); await stopping;
    if (!disconnect) assert.deepEqual(await Promise.all(clients.map(client => client.result)), Array.from({ length: started.length }, () => 200));
  } finally {
    release.resolve(); for (const client of clients) client.request.destroy();
    await server.stop();
  }
});

test("HTTP classification has four nonqueued body readers and shutdown joins their real completion", { timeout: 15000 }, async () => {
  const started = Array.from({ length: brokerHttpPolicy.control }, () => Promise.withResolvers<void>());
  let readers = 0;
  const server = brokerHttpServer(async (request, response, classify) => {
    started[readers++]?.resolve();
    for await (const _chunk of request) { /* Hold the registered reader until its real body ends. */ }
    if (!classify("ordinary")) { response.writeHead(429); response.end(); return; }
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") assert.fail();
  const clients = [];
  try {
    for (let index = 0; index < started.length; index++) {
      const request = httpRequest({ hostname: "127.0.0.1", port: address.port, method: "POST", agent: false, headers: { "content-length": "1" } });
      request.on("error", () => {}); request.on("response", response => response.resume());
      clients.push(request); request.flushHeaders(); await started[index].promise;
    }
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest({ hostname: "127.0.0.1", port: address.port, method: "POST", agent: false }, response => {
        response.resume(); response.once("end", () => resolve(response.statusCode ?? 0));
      });
      request.once("error", reject); request.end();
    });
    assert.equal(status, 429); assert.equal(readers, brokerHttpPolicy.control);
    const stopping = server.stop();
    for (const request of clients) request.end("x");
    await stopping; assert.equal(readers, brokerHttpPolicy.control);
  } finally {
    for (const request of clients) request.destroy(); await server.stop();
  }
});

const identity = () => ({ installationId: randomUUID(), instanceId: randomUUID(), policyDigest: "f".repeat(64) });
test("watch requests bind exact saved reads and cannot supply launch claims or credentials",()=>{
  const epoch=identity(),target={ownerId:"watch-owner",jobId:randomUUID(),watchId:randomUUID(),readId:randomUUID(),sequence:1,
    requestDigest:"1".repeat(64),registrationDigest:"2".repeat(64)};
  for(const action of ["watch_dispatch","watch_status","watch_retire","watch_cancel"] as const){
    const request=brokerApiRequest.parse({version:1,expectedIdentity:epoch,action,input:target});
    const reply=brokerApiReplies[action].parse({version:1,identity:epoch,action,result:{kind:"settled",target,observation:{kind:"deferred",reason:"github_unavailable",retryAfterMs:0}}});
    assert.equal(brokerReplyMatches(request,reply),true);
    assert.equal(brokerReplyMatches(request,brokerApiReply.parse({...reply,result:{...reply.result,target:{...target,readId:randomUUID()}}})),false);
    for(const extra of [{generation:1},{nonce:"3".repeat(64)},{credentials:{token:"caller-token"}},{slot:0}])
      assert.equal(brokerApiRequest.safeParse({...request,input:{...target,...extra}}).success,false);
  }
});
test("watch processes appear in global coverage without becoming coding writers or hiding changed scopes",()=>{
  const epoch=identity(),target={ownerId:"watch-owner",jobId:randomUUID(),watchId:randomUUID(),readId:randomUUID(),sequence:1,
    requestDigest:"1".repeat(64),registrationDigest:"2".repeat(64)},scope={attemptId:randomUUID(),cgroupInode:"10",populated:true,pids:[123]};
  scope.attemptId=target.readId;
  const read={target,slot:0,epoch:1,phase:"spent",physical:{attemptId:target.readId,bootId:randomUUID(),credentialUid:2000,cgroupInode:scope.cgroupInode},removed:false,cleanupFailed:false};
  const coverage={registry:{...epoch,version:1,jobs:[{jobId:target.jobId,generation:1,adoptionId:randomUUID(),phase:"quiesced"}],attempts:[]},
    scopes:[scope],orphanedScopes:[],changedScopes:[],preparations:[],artifactReads:[],inflight:[],watchReads:[read]};
  assert.equal(brokerCoverageSettledFor(brokerCoverage.parse(coverage),{jobId:target.jobId,generation:1},true),true);
  assert.equal(brokerCoverage.safeParse({...coverage,watchReads:[]}).success,false);
  assert.equal(brokerCoverage.safeParse({...coverage,watchReads:[{...read,physical:{...read.physical,cgroupInode:"11"}}]}).success,false);
  assert.ok(brokerCoverage.safeParse({...coverage,watchReads:[{...read,physical:{...read.physical,cgroupInode:"11"}}],changedScopes:[scope]}).success);
  assert.equal(brokerCoverage.safeParse({...coverage,watchReads:[{...read,removed:true}]}).success,false);
});
test("coverage accepts the native per-scope PID bound and rejects an oversized scope without truncation", () => {
  assert.equal(brokerInventoryPolicy.scopePids, 128);
  const entry = { attemptId: randomUUID(), cgroupInode: "10", populated: true, pids: Array.from({ length: 128 }, (_, index) => 4194304 - index) };
  const coverage = { registry: { ...identity(), version: 1, jobs: [], attempts: [] }, scopes: [entry], orphanedScopes: [entry], changedScopes: [],
    preparations: [], artifactReads: [], inflight: [] };
  assert.equal(brokerCoverage.parse(coverage).scopes[0].pids.length, 128);
  const overflow = { ...entry, pids: [...entry.pids, 1] };
  assert.equal(brokerCoverage.safeParse({ ...coverage, scopes: [overflow], orphanedScopes: [overflow] }).success, false);
  assert.equal(overflow.pids.length, 129);
});
test("ordinary callers cannot read Root configuration, open a backend, or start the private server", async () => {
  assert.notEqual(process.getuid?.(), 0);
  const unreadable = new Proxy({}, { get() { throw new Error("Root dependencies inspected before admission"); } });
  await assert.rejects(readJobBrokerConfiguration("/must-not-open/operator-configuration"), /broker_recovery_required/);
  await assert.rejects(openJobBroker(unreadable), /broker_recovery_required/);
  await assert.rejects(Reflect.apply(jobBrokerServer, undefined, [unreadable, unreadable]), /broker_recovery_required/);
});
test("configuration pins credential and control identities while password rotation preserves the public policy digest", () => {
  const { installationId, instanceId } = identity();
  const value = jobBrokerConfiguration.parse({ version: 1, installationId, instanceId, directory: "/var/lib/crew/broker", databaseUrl: "postgresql://broker:owned-password@localhost/fixture",
    executionUid: 1000, workspaces: { socket: "/run/allocator/socket", poolPath: "/pool", poolUuid: randomUUID(), device: "7", policyDigest: "a".repeat(64), executionGid: 1000, writableUid: 65536, writableGid: 65536 },
    credentials: { credentialUid: 2000, github: { kind: "gh_hosts_file", path: "/selected/hosts.yml", ownerUid: 1000, account: "selected" }, ssh: null },
    dispatch: { launcher: "/opt/crew/launch", node: "/opt/crew/node", worker: "/opt/crew/worker.ts", readWorker: "/opt/crew/read-worker.ts", watchWorker: "/opt/crew/watch-worker.ts", programs: { credentialHelper: "/opt/crew/helper", hooksDirectory: "/opt/crew/hooks" }, cgroupRoot: "/sys/fs/cgroup/crew", credentialUid: 2000, credentialGid: 2000 },
    api: { socket: "/run/broker/socket", clientGid: 3000 } });
  assert.equal(jobBrokerPolicyDigest(value), jobBrokerPolicyDigest({ ...value, databaseUrl: "postgresql://broker:rotated-password@localhost/fixture" }));
  assert.notEqual(jobBrokerPolicyDigest(value), jobBrokerPolicyDigest({ ...value, credentials: { ...value.credentials, github: { ...value.credentials.github, account: "other" } } }));
  for (const api of [{ ...value.api, clientGid: 1000 }, { ...value.api, clientGid: 2000 }]) assert.equal(jobBrokerConfiguration.safeParse({ ...value, api }).success, false);
  assert.equal(jobBrokerConfiguration.safeParse({ ...value, credentials: { ...value.credentials, credentialUid: 2001 } }).success, false);
  assert.equal(jobBrokerConfiguration.safeParse({ ...value, databaseUrl: "postgresql://broker@localhost/fixture" }).success, false);
  for (const socket of [value.directory + "/socket", value.workspaces.poolPath + "/socket"])
    assert.equal(jobBrokerConfiguration.safeParse({ ...value, api: { ...value.api, socket } }).success, false);
  assert.equal(jobBrokerConfiguration.parse({ ...value, installationId: value.installationId.toUpperCase() }).installationId, value.installationId);
});
test("coverage exposes orphan scopes and manager work, and quiescence is bound to the exact generation and service epoch", () => {
  const epoch = identity(), jobId = randomUUID(), scope = { jobId, generation: 1 }, empty = brokerCoverage.parse({ registry: { ...epoch, version: 1,
    jobs: [{ ...scope, adoptionId: randomUUID(), phase: "quiesced" }], attempts: [] }, scopes: [], orphanedScopes: [], changedScopes: [], preparations: [], artifactReads: [], inflight: [] });
  assert.equal(brokerCoverageSettledFor(empty, scope, true), true);
  const orphan = { attemptId: randomUUID(), cgroupInode: "3", populated: false, pids: [] };
  assert.equal(brokerCoverage.safeParse({ ...empty, scopes: [orphan] }).success, false);
  const occupied = brokerCoverage.parse({ ...empty, scopes: [orphan], orphanedScopes: [orphan] });
  assert.equal(brokerCoverageSettledFor(occupied, scope, true), false);
  const target = { ...scope, ownerId: "fixture", operationId: randomUUID(), attemptId: randomUUID(), backend: "broker", inputDigest: "a".repeat(64), preparedDigest: "b".repeat(64) };
  const remote = { original: target, probeId: randomUUID(), permissionDigest: "c".repeat(64) };
  const reconciling = brokerCoverage.parse({ ...empty, remoteReads: [{ target: remote, cleanupFailed: false }] });
  assert.equal(brokerCoverageSettledFor(reconciling, scope, true), false);
  const cleaning = brokerCoverage.parse({ ...empty, readRetirements: [{ target: remote, cleanupFailed: true }] });
  assert.equal(brokerCoverageSettledFor(cleaning, scope, true), false);
  assert.equal(brokerCoverage.safeParse({ ...cleaning, readRetirements: [...cleaning.readRetirements ?? [], ...cleaning.readRetirements ?? []] }).success, false);
  assert.equal(brokerCoverage.safeParse({ ...reconciling, remoteReads: [...reconciling.remoteReads ?? [], ...reconciling.remoteReads ?? []] }).success, false);
  const copying = brokerCoverage.parse({ ...empty, inflight: [{ target, cleanupFailed: false }] });
  assert.equal(brokerCoverageSettledFor(copying, scope, true), false);
  const preparing = brokerCoverage.parse({ ...empty, preparations: [{ ...scope, adoptionId: empty.registry.jobs[0].adoptionId }] });
  assert.equal(brokerCoverageSettledFor(preparing, scope, true), false);
  assert.equal(brokerCoverage.safeParse({ ...empty, preparations: [{ ...scope, adoptionId: randomUUID() }] }).success, false);
  const reading = brokerCoverage.parse({ ...empty, artifactReads: [{ readId: randomUUID(), scope: { ...scope, adoptionId: empty.registry.jobs[0].adoptionId }, cleanupFailed: false }] });
  assert.equal(brokerCoverageSettledFor(reading, scope, true), false);
  assert.equal(brokerCoverage.safeParse({ ...reading, artifactReads: [...reading.artifactReads, ...reading.artifactReads] }).success, false);
  assert.equal(brokerCoverage.safeParse({ ...reading, artifactReads: [{ ...reading.artifactReads[0], scope: { ...reading.artifactReads[0].scope, generation: 2 } }] }).success, false);
  const request = brokerApiRequest.parse({ version: 1, expectedIdentity: epoch, action: "quiesce", input: scope });
  const reply = brokerApiReply.parse({ version: 1, identity: epoch, action: "quiesce", scope, coverage: empty });
  if (reply.action !== "quiesce") assert.fail();
  assert.equal(brokerReplyMatches(request, reply), true);
  assert.equal(brokerReplyMatches(request, { ...reply, scope: { ...scope, generation: 2 } }), false);
  assert.equal(brokerReplyMatches(request, { ...reply, identity: { ...epoch, instanceId: randomUUID() } }), false);
});

test("workspace preparation replies bind the exact adoption and Root epoch without exposing paths", () => {
  const epoch = identity(), scope = { jobId: randomUUID(), generation: 1, adoptionId: randomUUID() };
  const request = brokerApiRequest.parse({ version: 1, expectedIdentity: epoch, action: "prepare_workspace", input: scope });
  const preparation = brokerWorkspacePreparation.parse({ version: 1, ...scope, identity: epoch, workspaceLeaseDigest: "a".repeat(64), preparedAt: new Date().toISOString() });
  const reply = brokerApiReply.parse({ version: 1, identity: epoch, action: "prepare_workspace", preparation });
  assert.equal(brokerReplyMatches(request, reply), true);
  if (reply.action !== "prepare_workspace") assert.fail();
  for (const wrong of [{ ...preparation, adoptionId: randomUUID() }, { ...preparation, generation: 2 },
    { ...preparation, identity: { ...epoch, instanceId: randomUUID() } }]) assert.equal(brokerReplyMatches(request, { ...reply, preparation: wrong }), false);
  assert.equal(brokerApiReply.safeParse({ ...reply, preparation: { ...preparation, root: "/private/repository" } }).success, false);
});
test("operation replies must retain the original owner, attempt and both compared digests", () => {
  const epoch = identity(), prepared = { version: 1, backend: "broker", kind: "read_github_issue", descriptorDigest: "c".repeat(64), bindingRevision: 1,
    authorizationDigest: "d".repeat(64), workspaceLeaseDigest: "e".repeat(64), recipe: { kind: "read_issue", plan: { repository: { host: "github.com", owner: "fixture", name: "repo" }, number: 1 } } };
  const input = brokerIntent.parse({ jobId: randomUUID(), generation: 1, ownerId: "fixture", operationId: randomUUID(), attemptId: randomUUID(), backend: "broker", inputDigest: "a".repeat(64), preparedDigest: canonicalDigest(prepared), prepared });
  const request = brokerApiRequest.parse({ version: 1, expectedIdentity: epoch, action: "dispatch", input });
  const reply = brokerApiReply.parse({ version: 1, identity: epoch, action: "dispatch", attempt: { ...input, phase: { kind: "intent" } } });
  assert.equal(brokerReplyMatches(request, reply), true);
  if (reply.action !== "dispatch") assert.fail();
  for (const changed of [{ ownerId: "another-owner" }, { attemptId: randomUUID() }, { inputDigest: "0".repeat(64) }])
    assert.equal(brokerReplyMatches(request, { ...reply, attempt: { ...reply.attempt, ...changed } }), false);
});
test("read replies bind the entire permission and status target without granting another read", () => {
  const { permission } = syntheticPushReadback(), epoch = { ...identity(), installationId: permission.installationId, instanceId: permission.instanceId };
  const probe = { permission, phase: { kind: "intent" as const } };
  const dispatch = brokerApiRequest.parse({ version: 1, expectedIdentity: epoch, action: "read_dispatch", input: permission });
  const reply = brokerApiReply.parse({ version: 1, identity: epoch, action: "read_dispatch", probe });
  assert.equal(brokerReplyMatches(dispatch, reply), true);
  if (reply.action !== "read_dispatch") assert.fail();
  for (const changed of [{ probeId: randomUUID() }, { authorizationDigest: "0".repeat(64) }, { readEpoch: permission.readEpoch - 1 }])
    assert.equal(brokerReplyMatches(dispatch, { ...reply, probe: { ...probe, permission: { ...permission, ...changed } } }), false);
  const target = pushReadPermissionTarget(permission);
  const status = brokerApiRequest.parse({ version: 1, expectedIdentity: epoch, action: "read_status", input: target });
  if (status.action !== "read_status") assert.fail();
  const statusReply = brokerApiReply.parse({ version: 1, identity: epoch, action: "read_status", probe, settled: false });
  assert.equal(brokerReplyMatches(status, statusReply), true);
  assert.equal(brokerReplyMatches(status, { ...statusReply, identity: { ...epoch, instanceId: randomUUID() } }), false);
  for (const changed of [{ probeId: randomUUID() }, { permissionDigest: "0".repeat(64) }, { original: { ...target.original, ownerId: "other-owner" } }])
    assert.equal(brokerReplyMatches({ ...status, input: { ...target, ...changed } }, statusReply), false);
  assert.equal(brokerApiRequest.safeParse({ ...status, input: { ...target, nonce: "0".repeat(64) } }).success, false);
  assert.equal(brokerApiReply.safeParse({ ...statusReply, settled: undefined }).success, false);
  const retire = brokerApiRequest.parse({ version: 1, expectedIdentity: epoch, action: "read_retire", input: target });
  const retired = brokerApiReply.parse({ version: 1, identity: epoch, action: "read_retire", result: { kind: "removed", target, certificateDigest: "a".repeat(64) } });
  assert.equal(brokerReplyMatches(retire, retired), true);
  if (retire.action !== "read_retire" || retired.action !== "read_retire") assert.fail();
  assert.equal(brokerReplyMatches(retire, { ...retired, result: { ...retired.result, target: { ...target, probeId: randomUUID() } } }), false);
  for (const supplied of [{ path: "/tmp/untrusted" }, { plan: {} }, { death: {} }, { cgroupInode: "1" }]) {
    assert.equal(brokerApiRequest.safeParse({ ...retire, input: { ...target, ...supplied } }).success, false);
  }
});
test("the client refuses an ordinary-owned Unix peer before sending a request", async t => {
  assert.notEqual(process.getuid?.(), 0);
  const directory = await mkdtemp(join(tmpdir(), "crew-broker-untrusted-peer-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const socket = join(directory, "socket"); let requests = 0;
  const server = createServer((_request, response) => { requests++; response.end("{}"); });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  try { await assert.rejects(new JobBrokerClient({ socket, clientGid: 3000, identity: identity() }).inventory(), BrokerClientRefused); assert.equal(requests, 0); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});


test("publication closure replies bind the exact original and Root identity", () => {
  const { permission } = syntheticPushReadback();
  const identity = { installationId: permission.installationId, instanceId: permission.instanceId, policyDigest: "a".repeat(64) };
  const request = brokerApiRequest.parse({ version: 1, expectedIdentity: identity, action: "inspect_publication_scope", input: permission.original });
  const scope = { version: 1, identity, original: permission.original, originalEvidenceDigest: permission.originalEvidenceDigest,
    closureDigest: "b".repeat(64), readerClosureDigest: "c".repeat(64), workspaceLeaseDigest: permission.workspaceLeaseDigest, noWritersDigest: "d".repeat(64) };
  const reply = brokerApiReplies.inspect_publication_scope.parse({ version: 1, identity, action: "inspect_publication_scope", scope });
  assert.equal(brokerReplyMatches(request,reply),true);
  for (const changed of [{ ...scope, original: { ...scope.original, inputDigest: "e".repeat(64) } },
    { ...scope, identity: { ...identity, policyDigest: "e".repeat(64) } }]) {
    assert.equal(brokerReplyMatches(request,brokerApiReplies.inspect_publication_scope.parse({ ...reply, scope: changed })),false);
  }
});

test("publication grants bind the preallocated child, applied command and Root identity",()=>{
  const {request:input,inspection}=syntheticPublicationGrant(),identity=inspection.grant.identity;
  const request=brokerApiRequest.parse({version:1,expectedIdentity:identity,action:"authorize_publication",input});
  const reply=brokerApiReplies.authorize_publication.parse({version:1,identity,action:"authorize_publication",grant:inspection.grant});
  assert.equal(brokerReplyMatches(request,reply),true);
  const {grantDigest:_,...body}=inspection.grant;
  for(const changed of [{...body,child:{...body.child,operationId:randomUUID()}},{...body,commandId:randomUUID()},
    {...body,scopeArtifactId:randomUUID()},{...body,scopeDigest:"3".repeat(64)},{...body,identity:{...identity,instanceId:randomUUID()}}]) {
    const wrong=brokerApiReplies.authorize_publication.parse({...reply,grant:{...changed,grantDigest:canonicalDigest(changed)}});
    assert.equal(brokerReplyMatches(request,wrong),false);
  }
  const escaped={...body,original:{...body.original,ownerId:"\u0001".repeat(256)}};
  const bounded=brokerPublicationGrant.parse({...escaped,grantDigest:canonicalDigest(escaped)});
  assert.ok(Buffer.byteLength(JSON.stringify(bounded))<8192);
  assert.equal(brokerPublicationGrant.safeParse({...bounded,grantDigest:"0".repeat(64)}).success,false);
});

test("named publication adoption replies require their exact retained owner marker",()=>{
  const {adoption,inspection}=syntheticPublicationOwner(),identity=inspection.identity;
  const {previousGeneration:_,jobId:_job,adoptionId:_adoption,...marker}=adoption;
  const authority={jobId:adoption.jobId,generation:adoption.previousGeneration+1,adoptionId:adoption.adoptionId,phase:"active",publicationOwner:marker};
  const coverage={registry:{version:1,...identity,jobs:[authority],attempts:[]},scopes:[],orphanedScopes:[],changedScopes:[],preparations:[],artifactReads:[],inflight:[]};
  const request=brokerApiRequest.parse({version:1,expectedIdentity:identity,action:"adopt",input:adoption});
  const reply=brokerApiReplies.adopt.parse({version:1,identity,action:"adopt",generation:authority.generation,coverage});
  assert.equal(brokerReplyMatches(request,reply),true);
  for(const publicationOwner of [undefined,{...marker,workerId:randomUUID()},{...marker,child:{...marker.child,operationId:randomUUID()}},
    {...marker,grantDigest:"0".repeat(64)}]) {
    const wrong=brokerApiReplies.adopt.parse({...reply,coverage:{...coverage,registry:{...coverage.registry,jobs:[{...authority,publicationOwner}]}}});
    assert.equal(brokerReplyMatches(request,wrong),false);
  }
  const ordinary=brokerApiRequest.parse({...request,input:{jobId:adoption.jobId,previousGeneration:adoption.previousGeneration,adoptionId:adoption.adoptionId}});
  assert.equal(brokerReplyMatches(ordinary,reply),false);
});
