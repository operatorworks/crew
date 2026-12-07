import { brokerFetchSeed } from "./broker-fetch-seed.mts";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { githubReadWitness } from "./broker-github-witness.mts";
import { positiveBrokerJournal } from "./broker-positive-journal.mts";
import { refusedBrokerJournal } from "./broker-refused-journal.mts";
import { publicationBrokerBridge } from "./broker-publication-bridge.ts";
import { watchBrokerBridge } from "./broker-watch-bridge.ts";
import type { publicationProofScenario } from "./broker-publication-proof-contract.ts";
import type { z } from "zod";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { MemberStore } from "../../src/service/store.ts";
import { DeviceAuth } from "../../src/service/device-auth.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { enrolled } from "../service/native-fixtures.ts";

/** A disposable database for refused starts and one exact authorized read. */
export async function brokerDispatchDatabase(options:{publication?:z.infer<typeof publicationProofScenario>;watch?:boolean}={}) {
  const url = process.env.BIRBCREW_TEST_DATABASE_URL; assert.ok(url);
  const selected = new URL(url); assert.ok(["127.0.0.1", "localhost"].includes(selected.hostname), "Use the owned local fixture only");
  const admin = new Pool({ connectionString: url }), database = "broker_dispatch_" + randomUUID().replaceAll("-", "");
  await admin.query(`CREATE DATABASE "${database}"`);
  selected.pathname = "/" + database;
  const pool = new Pool({ connectionString: selected.toString() });
  let witness:Awaited<ReturnType<typeof githubReadWitness>>|null=null,positive:Awaited<ReturnType<typeof positiveBrokerJournal>>|null=null,fetchJournal:Awaited<ReturnType<typeof positiveBrokerJournal>>|null=null;
  let refused: Awaited<ReturnType<typeof refusedBrokerJournal>> | null = null, facade: Awaited<ReturnType<typeof refusedBrokerJournal>> | null = null;
  let publication:Awaited<ReturnType<typeof publicationBrokerBridge>>|null=null;
  let watch:Awaited<ReturnType<typeof watchBrokerBridge>>|null=null;
  const close = async () => { await watch?.close();await publication?.close();await facade?.close(); await refused?.close(); await fetchJournal?.close();await positive?.close();await witness?.close();await pool.end(); try { await admin.query(`DROP DATABASE "${database}"`); } finally { await admin.end(); } };
  try {
    const store = new MemberStore(pool); await store.migrate();
    const auth = new DeviceAuth(store), actor = await enrolled(auth), jobs = new JobStore(), journal = new JobOperations();
    const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" }), jobId = randomUUID();
    await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId, { jobId, commandId: randomUUID(), title: "Broker start refusal", text: "Owned SQL and native gate qualification" }));
    const job = await store.transaction(db => jobs.get(db, actor.ownerId, jobId));
    const generation = await store.transaction(db => journal.adopt(db, { ownerId: actor.ownerId, jobId, previousGeneration: 0, adoptionId: randomUUID() }));
    const scope = { ownerId: actor.ownerId, jobId, generation };
    const operation = await store.transaction(db => journal.reserve(db, { ...scope, episodeId: job.activeEpisode, nativeCallId: "runtime-only-row", kind: "command",
      input: { command: "printf must-not-run", purpose: "test", cwd: "." }, firstStart: "sql_nonce_v1" }));
    await store.transaction(db => journal.claimStart(db, { ...scope, operationId: operation.operationId, attemptId: operation.attemptId, firstStart: "sql_nonce_v1" }));
    const { rows: [control] } = await pool.query('SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control WHERE singleton');
    const before = await pool.query("SELECT to_jsonb(operation) AS value FROM birbcrew_ts.job_operations operation WHERE operation_id=$1",[operation.operationId]);
    const refusedInput = { store, pool, auth, authorization: actor.header, ownerId: actor.ownerId, memberId: member.memberId, installationId: control.installationId, instanceId: control.instanceId };
    refused = await refusedBrokerJournal({ ...refusedInput, role: "dispatch", reads: 2 });
    facade = await refusedBrokerJournal({ ...refusedInput, role: "facade", reads: 1 });
    witness=await githubReadWitness();
    positive=await positiveBrokerJournal({store,pool,auth,authorization:actor.header,ownerId:actor.ownerId,memberId:member.memberId,installationId:control.installationId,
      request:publicationToolRequests.read_github_issue.parse({kind:"read_github_issue",repository:{host:"github.com",owner:"fixture",name:"repository"},number:1})});
    fetchJournal=await positiveBrokerJournal({store,pool,auth,authorization:actor.header,ownerId:actor.ownerId,memberId:member.memberId,installationId:control.installationId,
      request:publicationToolRequests.fetch_repository.parse({kind:"fetch_repository",repository:{host:"github.com",owner:"fixture",name:"repository"},branch:"main",transport:"ssh"})});
    const qualifiedWitness=witness,qualifiedPositive=positive,qualifiedFetch=fetchJournal,qualifiedRefused=refused,qualifiedFacade=facade,seed=await brokerFetchSeed();
    if(!options.watch)qualifiedWitness.publicationRead(qualifiedFetch.configuration.jobId,seed.commit.hex);
    if(options.publication)publication=await publicationBrokerBridge(options.publication);
    if(options.watch)watch=await watchBrokerBridge({configure:binding=>qualifiedWitness.watch(binding),hold:expected=>qualifiedWitness.holdWatchReads(expected)});
    const guest = new URL(selected); guest.hostname = "proof-sql.internal"; guest.port = "5432";
    return { close, mapping: { "proof-sql.internal:5432": `${selected.hostname}:${selected.port || "5432"}`,...qualifiedWitness.mapping,...qualifiedPositive.mapping,...qualifiedFetch.mapping,...qualifiedRefused.mapping,...qualifiedFacade.mapping,...publication?.mapping,...watch?.mapping },
      qualificationPrograms:{seedBundle:seed.bundle,gh:qualifiedWitness.gh,certificate:qualifiedWitness.certificate,evidence:qualifiedWitness.evidence},
      configuration: { connectionString: guest.toString(), ...control, ownerId:actor.ownerId, ...qualifiedRefused.configuration, refused:qualifiedRefused.configuration, facade:qualifiedFacade.configuration,
        diagnostic: { ...scope, operationId: operation.operationId, attemptId: operation.attemptId }, positive:qualifiedPositive.configuration,positiveFetch:qualifiedFetch.configuration,seedCommit:seed.commit,syntheticGithubToken:qualifiedWitness.token,publication:publication?.configuration,watch:watch?.configuration },
      async verify() {
        assert.deepEqual((await pool.query("SELECT to_jsonb(operation) AS value FROM birbcrew_ts.job_operations operation WHERE operation_id=$1",[operation.operationId])).rows, before.rows);
        const { rows: [row] } = await pool.query("SELECT count(*)::int AS claims FROM birbcrew_ts.job_operations WHERE physical_start_nonce IS NOT NULL");
        if(watch){assert.equal(row.claims,0);return {watchAuthority:await watch.verify(),legacyFixturePhysicalClaims:0,githubWitness:qualifiedWitness.verify()};}
        if(publication) {
          assert.equal(row.claims,0,"Publication qualification uses its own Native journal and no legacy fixture launches");
          return {publicationAuthority:await publication.verify(),legacyFixturePhysicalClaims:0};
        }
        assert.equal(row.claims, 7);
        return { actualSqlRefusedReservedBroker:true,logicalRuntimeRowUnchanged:true,refusedPreparedReads:await qualifiedRefused.verify(),facadePreparedRead:await qualifiedFacade.verify(),...await qualifiedPositive.verify({kind:"read_issue",body:qualifiedWitness.body}),fetchProof:await qualifiedFetch.verify({kind:"fetch",commit:seed.commit}),committedPhysicalClaims:7,githubWitness:qualifiedWitness.verify(),qualifiedPrograms:qualifiedWitness.evidence };
      } };
  } catch (error) { await close(); throw error; }
}
