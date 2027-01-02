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


// The phone can complete conversation turns without operator tool decisions.
export const phoneProfilesSql = `SELECT engine,name,request_text_bytes FROM birbcrew_ts.profiles
  WHERE protected_tool IS NULL AND human_tool IS NULL AND NOT delegate_task`;

export class NativeAgents {
  private readonly store:MemberStore;
  constructor(store:MemberStore) {this.store=store;}
  async create(db:PoolClient,actor:DeviceActor,input:unknown) {
    const value=createMemberSchema.parse(input);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["agent-create:"+actor.ownerId+":"+value.requestId]);
    const replay=await db.query("SELECT 1 FROM birbcrew_ts.agent_creation_receipts WHERE owner_id=$1 AND request_id=$2",[actor.ownerId,value.requestId]);
    // Lost acknowledgments remain recoverable if the chosen model later becomes
    // unavailable. The store verifies the entire original creation payload.
    if(!replay.rowCount) {
      const selected=(await readModelCatalog(db)).models.find(model=>model.profileId===value.profile);
      const available = selected?.engine === value.engine
        ? selected.readiness === "ready"
        : (await db.query(`SELECT 1 FROM (${phoneProfilesSql}) p WHERE engine=$1 AND name=$2`, [value.engine,value.profile])).rowCount;
      if(!available)throw new NativeApiError(409,"selected_model_unavailable");
    }
    return memberSchema.parse(await this.store.spawnWithin(db,{...value,ownerId:actor.ownerId}));
  }
  async list(db:PoolClient,actor:DeviceActor,input:unknown) {
    const {limit=100,after}=listMembersSchema.parse(input),position=after===undefined ? null : z.uuid().parse(after);
    const {rows}=await db.query(`SELECT m.member_id AS "memberId",m.engine,m.profile,m.child_target_consent AS consent,
      p.request_text_bytes AS "requestTextBytes",p.child_target_seal AS seal,p.child_target_active AS active,a.display_name AS "displayName",
      CASE WHEN i.member_id IS NOT NULL THEN ${instructionsSummarySql} END AS instructions,
      (SELECT array_agg(pack_id::text ORDER BY position) FROM birbcrew_ts.member_instruction_packs packs
        WHERE packs.owner_id=m.owner_id AND packs.member_id=m.member_id) AS packs
      FROM birbcrew_ts.members m LEFT JOIN birbcrew_ts.profiles p ON p.engine=m.engine AND p.name=m.profile
      LEFT JOIN birbcrew_ts.agent_metadata a ON a.owner_id=m.owner_id AND a.member_id=m.member_id
      LEFT JOIN birbcrew_ts.member_instructions i ON i.owner_id=m.owner_id AND i.member_id=m.member_id
      WHERE m.owner_id=$1 AND ($2::uuid IS NULL OR m.member_id>$2) ORDER BY m.member_id LIMIT $3`,[actor.ownerId,position,limit+1]);
    const members=rows.slice(0,limit).map(row=>memberSchema.parse({memberId:row.memberId,engine:row.engine,profile:row.profile,
      ...(isTextEngine(row.engine) ? {requestTextBytes:effectiveRequestTextBytes(row.requestTextBytes === null ? undefined : {request_text_bytes:row.requestTextBytes})} : {}),
      ...(row.displayName===null ? {} : {displayName:row.displayName}),...(row.instructions===null ? {} : {instructions:row.instructions}),
      ...(row.packs===null ? {} : {instructionPacks:row.packs}),...(row.engine==="pi" ? {subagents:memberSubagents("pi",row.consent,row.seal,row.active)} : {})}));
    return memberPageSchema.parse({apiVersion:"1",members,next:rows.length>limit ? members.at(-1)?.memberId ?? null : null});
  }
}
