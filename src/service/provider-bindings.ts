import type {Pool, PoolClient} from "pg";
import {canonicalDigest} from "./canonical-json.ts";
import {MemberStoreError, type Engine} from "./domain.ts";

export const providerEngines = {
  openai:"codex", anthropic:"claude", "opencode-go":"pi", cursor:"cursor", opencode:"opencode",
} as const;

export function managedProfile(ownerId:string, slotId:string, engine:Engine, model:string) {
  return "managed-" + canonicalDigest([ownerId,slotId,engine,model]);
}

export const readyBindingsSql = `SELECT m.* FROM birbcrew_ts.provider_models m
  WHERE m.status='ready' AND m.lease_until>clock_timestamp()`;

export async function requireManagedBinding(db:Pool | PoolClient, member:{ownerId:string;engine:Engine;profile:string}) {
  if (!member.profile.startsWith("managed-")) return;
  const {rowCount} = await db.query(`SELECT 1 FROM (${readyBindingsSql}) b
    WHERE b.owner_id=$1 AND b.engine=$2 AND b.profile=$3 FOR SHARE`,[member.ownerId,member.engine,member.profile]);
  if (!rowCount) throw new MemberStoreError("request_rejected");
}
