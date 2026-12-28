import { appendAudit } from "./audit.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { z } from "zod";
import type { PoolClient } from "pg";
import { createMemberSchema, memberSchema, memberPageSchema, listMembersSchema } from "@birbcrew/client/contract";
import { NativeApiError, type DeviceActor } from "./device-auth.ts";
import type { MemberStore } from "./store.ts";
import { isTextEngine } from "./domain.ts";
import { effectiveRequestTextBytes } from "./text-profile-validation.ts";
import { readModelCatalog } from "./model-catalog.ts";
import { instructionsSummarySql } from "./instructions.ts";
import { memberSubagents } from "./child-target.ts";

import { availableImageModel } from "./member-images.ts";

// The phone can complete conversation turns without operator tool decisions.
export const phoneProfilesSql = `SELECT engine,name,request_text_bytes FROM birbcrew_ts.profiles
  WHERE protected_tool IS NULL AND human_tool IS NULL AND NOT delegate_task`;

const creationProfilesSql = `SELECT l.label,p.engine,p.name AS profile,coalesce(a.complete,false) AS discovered FROM birbcrew_ts.profiles p
  JOIN birbcrew_ts.creation_leases l ON l.engine=p.engine AND l.profile=p.name AND l.expires_at>now()
  LEFT JOIN birbcrew_ts.claude_availability a ON p.engine='claude' AND a.scope=encode(p.account_digest,'hex')
  WHERE p.protected_tool IS NULL AND p.human_tool IS NULL AND NOT p.delegate_task
    AND (CASE WHEN a.scope IS NOT NULL THEN p.name=ANY(a.profiles) AND a.expires_at>now()
         ELSE p.engine <> 'claude' OR p.name NOT LIKE 'discovered-%' END)`;

export async function readCreationChoices(db: PoolClient, catalog: Awaited<ReturnType<typeof readModelCatalog>>) {
  const coding = catalog.models.filter(model => model.readiness === "ready").map(model => ({
    engine: model.engine, profile: model.profileId, label: model.modelId, launchMode: "coding" as const,
  }));
  const {rows} = await db.query<{engine:string; profile:string; label:string; discovered:boolean}>(
    `SELECT * FROM (${creationProfilesSql}) p ORDER BY engine,profile LIMIT 258`);
  const hosted = rows.filter(row => !catalog.models.some(model => model.engine === row.engine && model.profileId === row.profile))
    .map(row => {
      const label = row.discovered ? row.label : row.label + " · Configured";
      return { engine:row.engine, profile:row.profile, label:Buffer.byteLength(label) <= 256 ? label : row.profile,
        launchMode:"hosted" as const };
    });
  return [...coding,...hosted].slice(0,256);
}

export class NativeAgents {
  private readonly store:MemberStore;
  constructor(store:MemberStore) {this.store=store;}
  async create(db:PoolClient,actor:DeviceActor,input:unknown) {
    const value=createMemberSchema.parse(input);
    if(value.engine==="image") {
      if(value.instructions!==undefined || value.instructionPacks!==undefined)throw new NativeApiError(400,"invalid_input");
      const owner=actor.ownerId, digest=canonicalDigest({ownerId:owner,...value});
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["agent-create:"+owner+":"+value.requestId]);
      const {rows:[prior]}=await db.query("SELECT member_id,payload_digest FROM birbcrew_ts.agent_creation_receipts WHERE owner_id=$1 AND request_id=$2",[owner,value.requestId]);
      if(prior && prior.payload_digest!==digest)throw new NativeApiError(409,"command_conflict");
      let memberId=prior?.member_id;
      if(!prior) {
        const open=await db.query("SELECT FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open' FOR SHARE");
        if(!open.rowCount)throw new NativeApiError(409,"maintenance");
        if(!await availableImageModel(db,owner,value.profile))throw new NativeApiError(409,"selected_model_unavailable");
        const {rows:[created]}=await db.query(`INSERT INTO birbcrew_ts.members(owner_id,spawn_request_id,engine,profile)
          VALUES($1,$2,'image',$3) RETURNING member_id`,[owner,value.requestId,value.profile]);
        memberId=created.member_id;
        if(value.displayName)await db.query("INSERT INTO birbcrew_ts.agent_metadata VALUES($1,$2,$3)",[owner,memberId,value.displayName]);
        await appendAudit(db,{type:"member.spawned",ownerId:owner,memberId,payload:{spawnRequestId:value.requestId,engine:"image",profile:value.profile}});
        await db.query("INSERT INTO birbcrew_ts.agent_creation_receipts VALUES($1,$2,$3,$4)",[owner,value.requestId,memberId,digest]);
      }
      return memberSchema.parse({memberId,engine:"image",profile:value.profile,displayName:value.displayName});
    }
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["agent-create:"+actor.ownerId+":"+value.requestId]);
    const replay=await db.query("SELECT 1 FROM birbcrew_ts.agent_creation_receipts WHERE owner_id=$1 AND request_id=$2",[actor.ownerId,value.requestId]);
    // Lost acknowledgments remain recoverable if the chosen model later becomes
    // unavailable. The store verifies the entire original creation payload.
    let coding = false;
    if(!replay.rowCount) {
      const choices = await readCreationChoices(db,await readModelCatalog(db));
      const selected = choices.find(choice => choice.engine === value.engine && choice.profile === value.profile);
      if (!selected) throw new NativeApiError(409,"selected_model_unavailable");
      coding = selected.launchMode === "coding";
    }
    const member = await this.store.spawnWithin(db,{...value,engine:value.engine,ownerId:actor.ownerId});
    if (coding) await db.query("UPDATE birbcrew_ts.agent_creation_receipts SET coding=true WHERE owner_id=$1 AND request_id=$2",[actor.ownerId,value.requestId]);
    return memberSchema.parse(member);
  }
  async list(db:PoolClient,actor:DeviceActor,input:unknown) {
    const {limit=100,after}=listMembersSchema.parse(input),position=after===undefined ? null : z.uuid().parse(after);
    const {rows}=await db.query(`SELECT m.member_id AS "memberId",m.engine,m.profile,m.child_target_consent AS consent,
      CASE WHEN m.engine='image' THEN 'image' WHEN r.coding THEN 'coding' ELSE 'hosted' END AS "launchMode",
      p.request_text_bytes AS "requestTextBytes",p.child_target_seal AS seal,p.child_target_active AS active,a.display_name AS "displayName",
      CASE WHEN i.member_id IS NOT NULL THEN ${instructionsSummarySql} END AS instructions,
      (SELECT array_agg(pack_id::text ORDER BY position) FROM birbcrew_ts.member_instruction_packs packs
        WHERE packs.owner_id=m.owner_id AND packs.member_id=m.member_id) AS packs
      FROM birbcrew_ts.members m LEFT JOIN birbcrew_ts.profiles p ON p.engine=m.engine AND p.name=m.profile
      LEFT JOIN birbcrew_ts.agent_creation_receipts r ON r.owner_id=m.owner_id AND r.request_id=m.spawn_request_id
      LEFT JOIN birbcrew_ts.agent_metadata a ON a.owner_id=m.owner_id AND a.member_id=m.member_id
      LEFT JOIN birbcrew_ts.member_instructions i ON i.owner_id=m.owner_id AND i.member_id=m.member_id
      WHERE m.owner_id=$1 AND ($2::uuid IS NULL OR m.member_id>$2) ORDER BY m.member_id LIMIT $3`,[actor.ownerId,position,limit+1]);
    const members=rows.slice(0,limit).map(row=>memberSchema.parse({memberId:row.memberId,engine:row.engine,profile:row.profile,launchMode:row.launchMode,
      ...(isTextEngine(row.engine) ? {requestTextBytes:effectiveRequestTextBytes(row.requestTextBytes === null ? undefined : {request_text_bytes:row.requestTextBytes})} : {}),
      ...(row.displayName===null ? {} : {displayName:row.displayName}),...(row.instructions===null ? {} : {instructions:row.instructions}),
      ...(row.packs===null ? {} : {instructionPacks:row.packs}),...(row.engine==="pi" ? {subagents:memberSubagents("pi",row.consent,row.seal,row.active)} : {})}));
    return memberPageSchema.parse({apiVersion:"1",members,next:rows.length>limit ? members.at(-1)?.memberId ?? null : null});
  }
}
