import {randomUUID} from "node:crypto";
import {constants} from "node:fs";
import {open,readFile} from "node:fs/promises";
import {join} from "node:path";
import type {IncomingMessage} from "node:http";
import type {PoolClient} from "pg";
import {z} from "zod";
import {NativeApiError} from "./device-auth.ts";
import {canonicalDigest} from "./canonical-json.ts";
import {managedProfile,providerEngines} from "./provider-bindings.ts";
import {sealProviderSecret} from "./provider-secrets.ts";

import {providerName,providerTemplate,providerSave,providerTest} from "@birbcrew/client/contract";

async function templates() {
  const path = process.env.CREW_PROVIDER_TEMPLATES;
  if (!path) return [];
  try {
    const list = z.array(providerTemplate).max(128).parse(JSON.parse(await readFile(path, "utf8")));
    if (new Set(list.map(t => t.id)).size !== list.length ||
        new Set(list.map(t => JSON.stringify([t.provider,t.model]))).size !== list.length) throw new Error();
    for (const provider of providerName.options) {
      if (new Set(list.filter(t => t.provider === provider).flatMap(t => t.secretFields)).size > 8) throw new Error();
    }
    return list.map(t => ({...t,policyDigest:canonicalDigest(t)}));
  } catch {
    throw new NativeApiError(503, "provider_configuration_unavailable");
  }
}

async function installationKey() {
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (!directory) throw new NativeApiError(503,"provider_configuration_unavailable");
  const version = Number(process.env.CREW_PROVIDER_KEY_VERSION ?? 1);
  if (!Number.isSafeInteger(version) || version < 1 || version > 2147483647)
    throw new NativeApiError(503,"provider_configuration_unavailable");
  let file;
  try {
    file = await open(join(directory,"crew-provider-key-v"+version),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== 32 || (stat.mode & 0o077) !== 0 ||
        (stat.uid !== 0 && stat.uid !== process.getuid?.())) throw new NativeApiError(503,"provider_configuration_unavailable");
    return {key:await file.readFile(),version};
  } catch { throw new NativeApiError(503,"provider_configuration_unavailable"); }
  finally { await file?.close(); }
}

const publicReceipt = 'operation_id AS "operationId", provider, revision, status';
async function receipt(db: PoolClient, owner: string, id: string) {
  const {rows} = await db.query(`SELECT ${publicReceipt} FROM birbcrew_ts.provider_operations
    WHERE owner_id=$1 AND operation_id=$2 AND expires_at>clock_timestamp()`, [owner,id]);
  return rows[0];
}

export async function providerSettings(db: PoolClient, owner: string, request: IncomingMessage, path: string, input: unknown) {
  if (request.method === "GET" && path === "/v1/provider-settings") {
    const {rows: slots} = await db.query(`SELECT provider, revision, slot_id IS NULL AS disconnected
      FROM birbcrew_ts.provider_settings WHERE owner_id=$1 ORDER BY provider`, [owner]);
    const {rows: models} = await db.query(`SELECT provider,template_id AS "templateId",
      CASE WHEN status='ready' AND (lease_until IS NULL OR lease_until<=clock_timestamp()) THEN 'unavailable'
      ELSE status END AS status FROM birbcrew_ts.provider_models WHERE owner_id=$1 ORDER BY provider,template_id`, [owner]);
    return {status:200,body:{templates:await templates(),slots,models}};
  }
  const operation = /^\/v1\/provider-settings\/operations\/([^/]+)$/.exec(path);
  if (request.method === "GET" && operation) {
    const body = await receipt(db,owner,z.uuid().parse(operation[1]));
    if (!body) throw new NativeApiError(404,"not_found");
    return {status:200, body};
  }
  const match = /^\/v1\/provider-settings\/([^/]+)(\/test)?$/.exec(path);
  if (!match || !(match[2] ? request.method === "POST" : ["PUT","DELETE"].includes(request.method ?? ""))) throw new NativeApiError(404,"not_found");
  const provider = providerName.parse(match[1]);
  const data = request.method === "PUT" ? providerSave.parse(input) : undefined;
  const probe = match[2] ? providerTest.parse(input) : undefined;
  const id = probe?.operationId ?? data?.operationId ?? z.uuid().parse(request.headers["idempotency-key"]);
  const expected = probe?.expectedRevision ?? data?.expectedRevision ?? Number(z.string().regex(/^(0|[1-9][0-9]{0,9})$/).parse(request.headers["if-match"]));
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(["provider-operation",owner,id.toLowerCase()])]);
  const prior = await receipt(db,owner,id);
  if (prior) return prior.status === "revision_conflict" ? {status:409,body:{error:"revision_conflict"}} : {status:202,body:prior};
  if ((await db.query("SELECT 1 FROM birbcrew_ts.provider_consumed_operations WHERE owner_id=$1 AND operation_id=$2",[owner,id])).rowCount)
    throw new NativeApiError(409,"operation_expired");
  if (!(await db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open' FOR SHARE")).rowCount)
    throw new NativeApiError(409,"maintenance");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(["provider-slot",owner,provider])]);
  const {rows:[slot]} = await db.query("SELECT revision FROM birbcrew_ts.provider_settings WHERE owner_id=$1 AND provider=$2 FOR UPDATE",[owner,provider]);
  let revision = slot?.revision ?? 0;
  let status = "revision_conflict";
  if (probe && revision === expected) {
    const policy = (await templates()).find(t => t.provider === provider && t.id === probe.templateId);
    if (policy?.policyDigest !== probe.policyDigest || policy.validation.kind !== "paid_probe") throw new NativeApiError(400,"invalid_input");
    // Multiple explicit actions may acknowledge this one consent, but only one row can be dispatched.
    const {rowCount} = await db.query(`UPDATE birbcrew_ts.provider_models SET
      probe_consented_at=coalesce(probe_consented_at,clock_timestamp()),
      status=CASE WHEN probe_consented_at IS NULL THEN 'checking' ELSE status END
      WHERE owner_id=$1 AND provider=$2 AND revision=$3 AND template_id=$4 AND policy_digest=$5 AND probe_consented_at IS NULL AND status='stored'`,
      [owner,provider,revision,probe.templateId,probe.policyDigest]);
    if (!rowCount) throw new NativeApiError(409,"selected_model_unavailable");
    status = "checking";
  } else if (revision === expected) {
    revision++;
    const slotId = data ? randomUUID() : null;
    await db.query("DELETE FROM birbcrew_ts.provider_models WHERE owner_id=$1 AND provider=$2",[owner,provider]);
    await db.query("DELETE FROM birbcrew_ts.provider_secrets WHERE owner_id=$1 AND provider=$2",[owner,provider]);
    await db.query(`INSERT INTO birbcrew_ts.provider_settings(owner_id,provider,revision,slot_id) VALUES($1,$2,$3,$4)
      ON CONFLICT(owner_id,provider) DO UPDATE SET revision=excluded.revision,slot_id=excluded.slot_id`, [owner,provider,revision,slotId]);
    status = "disconnected";
    if (data && slotId) {
      const allowed = (await templates()).filter(t => t.provider === provider && data.templateIds.includes(t.id));
      const fields = new Set(allowed.flatMap(t => t.secretFields));
      if (allowed.length !== data.templateIds.length || fields.size !== Object.keys(data.secrets).length ||
          !Object.keys(data.secrets).every(field => fields.has(field) && data.secrets[field].trim()))
        throw new NativeApiError(400,"invalid_input");
      const {key,version} = await installationKey();
      const plain = Buffer.from(JSON.stringify(data.secrets));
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
