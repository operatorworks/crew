import {providerTemplates} from "./provider-templates.ts";
import type {Pool, PoolClient} from "pg";
import {canonicalDigest} from "./canonical-json.ts";
import {MemberStoreError, type Engine} from "./domain.ts";

export const providerEngines = {
  openai:"codex", anthropic:"claude", "opencode-go":"pi", cursor:"cursor", opencode:"opencode",
} as const;

export function managedProfile(ownerId:string, slotId:string, engine:Engine, model:string) {
  return "managed-" + canonicalDigest([ownerId,slotId,engine,model]);
}

// A missing manifest closes managed admissions while operator profiles remain available.
export async function currentPolicyDigests() {
  return (await providerTemplates().catch(() => [])).map(t => t.policyDigest);
}

export const runnableBinding = (alias:"b"|"m",parameter:number) => `(${alias}.policy_digest=ANY($${parameter}::text[])
  AND ${alias}.status='ready' AND ${alias}.lease_until>clock_timestamp()
  AND EXISTS (SELECT FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active')
  AND EXISTS (SELECT FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open'))`;
export const readyBindingsSql = (parameter:number) => `SELECT m.* FROM birbcrew_ts.provider_models m WHERE ${runnableBinding("m",parameter)}`;

export async function requireManagedBinding(db:Pool | PoolClient, member:{ownerId:string;engine:Engine;profile:string}) {
  if (!member.profile.startsWith("managed-")) return;
  const {rowCount} = await db.query(`SELECT 1 FROM (${readyBindingsSql(4)}) b
    WHERE b.owner_id=$1 AND b.engine=$2 AND b.profile=$3 FOR SHARE`,[member.ownerId,member.engine,member.profile,await currentPolicyDigests()]);
  if (!rowCount) throw new MemberStoreError("request_rejected");
}
