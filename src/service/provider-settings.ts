import {maintenanceAdmissionOpen} from "./installation-maintenance.ts";
import {randomUUID} from "node:crypto";
import {providerTemplates} from "./provider-templates.ts";
import {installationKey} from "./provider-wrapping-key.ts";
import type {IncomingMessage} from "node:http";
import type {PoolClient} from "pg";
import {z} from "zod";
import {NativeApiError} from "./device-auth.ts";
import {managedProfile,providerEngines,runnableBinding} from "./provider-bindings.ts";
import {sealProviderSecret} from "./provider-secrets.ts";

import {providerName,providerSave,providerTest} from "@birbcrew/client/contract";

const publicReceipt = 'operation_id AS "operationId", provider, revision, status';
async function receipt(db: PoolClient, owner: string, id: string) {
  const {rows} = await db.query(`SELECT ${publicReceipt} FROM birbcrew_ts.provider_operations
    WHERE owner_id=$1 AND operation_id=$2 AND expires_at>clock_timestamp()`, [owner,id]);
  return rows[0];
}

function parseCommand(request:IncomingMessage,path:string,input:unknown) {
  const match = /^\/v1\/provider-settings\/([^/]+)(\/test)?$/.exec(path);
  if (!match || !(match[2] ? request.method === "POST" : ["PUT","DELETE"].includes(request.method ?? ""))) throw new NativeApiError(404,"not_found");
  const provider = providerName.parse(match[1]);
  if (request.method === "PUT") return {kind:"save" as const,provider,...providerSave.parse(input)};
  if (request.method === "POST") return {kind:"test" as const,provider,...providerTest.parse(input)};
  const operationId = z.uuid().parse(request.headers["idempotency-key"]);
  const expectedRevision = Number(z.string().regex(/^(0|[1-9][0-9]{0,9})$/).parse(request.headers["if-match"]));
  return {kind:"disconnect" as const,provider,operationId,expectedRevision};
}

export async function providerSettings(db: PoolClient, owner: string, request: IncomingMessage, path: string, input: unknown) {
  if (request.method === "GET" && path === "/v1/provider-settings") {
    const {rows: slots} = await db.query(`SELECT provider, revision, slot_id IS NULL AS disconnected
      FROM birbcrew_ts.provider_settings WHERE owner_id=$1 ORDER BY provider`, [owner]);
    const templates = await providerTemplates();
    const {rows: models} = await db.query(`SELECT provider,template_id AS "templateId",
      CASE WHEN NOT (policy_digest=ANY($2::text[])) THEN 'unavailable' WHEN status='ready' AND NOT coalesce(${runnableBinding("m",2)},false) THEN 'unavailable'
      ELSE status END AS status FROM birbcrew_ts.provider_models m WHERE owner_id=$1 ORDER BY provider,template_id`, [owner,templates.map(t => t.policyDigest)]);
    return {status:200,body:{templates,slots,models}};
  }
  const operation = /^\/v1\/provider-settings\/operations\/([^/]+)$/.exec(path);
  if (request.method === "GET" && operation) {
    const body = await receipt(db,owner,z.uuid().parse(operation[1]));
    if (!body) throw new NativeApiError(404,"not_found");
    return {status:200, body};
  }
  const command = parseCommand(request,path,input);
  const {provider,operationId:id,expectedRevision:expected} = command;
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(["provider-operation",owner,id.toLowerCase()])]);
  const prior = await receipt(db,owner,id);
  if (prior) return prior.status === "revision_conflict" ? {status:409,body:{error:"revision_conflict"}} : {status:202,body:prior};
  if ((await db.query("SELECT 1 FROM birbcrew_ts.provider_consumed_operations WHERE owner_id=$1 AND operation_id=$2",[owner,id])).rowCount)
    throw new NativeApiError(409,"operation_expired");
  if (!await maintenanceAdmissionOpen(db,"share"))
    throw new NativeApiError(409,"maintenance");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(["provider-slot",owner,provider])]);
  const {rows:[slot]} = await db.query("SELECT revision FROM birbcrew_ts.provider_settings WHERE owner_id=$1 AND provider=$2 FOR UPDATE",[owner,provider]);
  let revision = slot?.revision ?? 0;
  let status = "revision_conflict";
  if (command.kind === "test" && revision === expected) {
    const policy = (await providerTemplates()).find(t => t.provider === provider && t.id === command.templateId);
    if (policy?.policyDigest !== command.policyDigest || policy.validation.kind !== "paid_probe") throw new NativeApiError(400,"invalid_input");
    // Multiple explicit actions may acknowledge this one consent, but only one row can be dispatched.
    const {rowCount} = await db.query(`UPDATE birbcrew_ts.provider_models SET
      probe_consented_at=coalesce(probe_consented_at,clock_timestamp()),
      status=CASE WHEN probe_consented_at IS NULL THEN 'checking' ELSE status END
      WHERE owner_id=$1 AND provider=$2 AND revision=$3 AND template_id=$4 AND policy_digest=$5 AND probe_consented_at IS NULL AND status='stored'`,
      [owner,provider,revision,command.templateId,command.policyDigest]);
    if (!rowCount) throw new NativeApiError(409,"selected_model_unavailable");
    status = "checking";
  } else if (revision === expected) {
    revision++;
    const slotId = command.kind === "save" ? randomUUID() : null;
    await db.query("DELETE FROM birbcrew_ts.provider_models WHERE owner_id=$1 AND provider=$2",[owner,provider]);
    await db.query("DELETE FROM birbcrew_ts.provider_secrets WHERE owner_id=$1 AND provider=$2",[owner,provider]);
    await db.query(`INSERT INTO birbcrew_ts.provider_settings(owner_id,provider,revision,slot_id) VALUES($1,$2,$3,$4)
      ON CONFLICT(owner_id,provider) DO UPDATE SET revision=excluded.revision,slot_id=excluded.slot_id`, [owner,provider,revision,slotId]);
    status = "disconnected";
    if (command.kind === "save" && slotId) {
      const allowed = (await providerTemplates()).filter(t => t.provider === provider && command.templateIds.includes(t.id));
      const fields = new Set(allowed.flatMap(t => t.secretFields));
      if (allowed.length !== command.templateIds.length || fields.size !== Object.keys(command.secrets).length ||
          !Object.keys(command.secrets).every(field => fields.has(field) && command.secrets[field].trim()))
        throw new NativeApiError(400,"invalid_input");
      const policy = await db.query("SELECT version FROM birbcrew_ts.provider_wrapping_policy WHERE singleton FOR SHARE");
      const {key,version} = await installationKey(policy.rows[0]?.version).catch(() => { throw new NativeApiError(503,"provider_configuration_unavailable"); });
      const plain = Buffer.from(JSON.stringify(command.secrets));
      try {
        const sealed = sealProviderSecret({ownerId:owner,provider,revision,slotId},plain,key,version);
        await db.query(`INSERT INTO birbcrew_ts.provider_secrets(owner_id,provider,revision,slot_id,wrapping_version,nonce,ciphertext,tag)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [owner,provider,revision,slotId,sealed.version,sealed.nonce,sealed.ciphertext,sealed.tag]);
      } finally { key.fill(0); plain.fill(0); }
      const engine = providerEngines[provider];
      for (const choice of allowed) {
        await db.query(`INSERT INTO birbcrew_ts.provider_models(owner_id,provider,revision,slot_id,template_id,engine,model,profile,policy_digest,status)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'stored')`,[owner,provider,revision,slotId,choice.id,engine,choice.model,
            managedProfile(owner,slotId,engine,choice.model),choice.policyDigest]);
      }
      status = "stored";
    }
  }
  await db.query("INSERT INTO birbcrew_ts.provider_consumed_operations VALUES($1,$2)",[owner,id]);
  await db.query("DELETE FROM birbcrew_ts.provider_operations WHERE owner_id=$1 AND expires_at<=clock_timestamp()", [owner]);
  await db.query(`INSERT INTO birbcrew_ts.provider_operations(owner_id,operation_id,provider,revision,status)
    VALUES($1,$2,$3,$4,$5)`, [owner,id,provider,revision,status]);
  return status === "revision_conflict" ? {status:409,body:{error:"revision_conflict"}} : {status:202,body:{operationId:id,provider,revision,status}};
}
