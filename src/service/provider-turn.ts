import type {PoolClient} from "pg";
import type {Launch} from "./supervisor.ts";
import type {Conversation} from "./domain.ts";
import type {MemberStore} from "./store.ts";
import {scopedSecretFields} from "./provider-wrapping-key.ts";
import {providerTemplates} from "./provider-templates.ts";

// Issued in the same transaction as the one-shot native launch reservation.
export async function issueTurnLaunch(db: PoolClient, member: Conversation, launch: Launch) {
  if (launch.childId) throw new Error("managed_child_unavailable");
  const {rows:[ticket]} = await db.query(`INSERT INTO birbcrew_ts.provider_turn_launches
    (conversation_id,request_id,token,profile,revision,poller_id)
    SELECT c.conversation_id,$2,$3,b.profile,b.revision,b.poller_id FROM birbcrew_ts.conversations c
    JOIN birbcrew_ts.members m USING(owner_id,member_id)
    JOIN birbcrew_ts.provider_models b USING(owner_id,engine,profile)
    WHERE c.conversation_id=$1 AND c.owner_id=$4 AND c.member_id=$5 AND m.profile=$6 AND m.engine=$7
      AND b.status='ready' AND b.lease_until>clock_timestamp() AND b.poller_id=$8
    FOR SHARE OF b RETURNING launch_id`,
    [launch.conversationId,launch.requestId,launch.token,member.ownerId,member.memberId,member.profile,member.engine,launch.managedPoller]);
  if (!ticket) throw new Error("managed_launch_unavailable");
  return ticket.launch_id as string;
}

export async function issueRecoveryLaunch(db:PoolClient, member:Conversation, requestId:string, token:string, poller:string) {
  const {rows:[ticket]} = await db.query(`INSERT INTO birbcrew_ts.provider_turn_launches
    (conversation_id,request_id,token,profile,revision,poller_id,purpose)
    SELECT l.conversation_id,l.request_id,l.token,b.profile,b.revision,b.poller_id,'recovery'
    FROM birbcrew_ts.provider_turn_launches l JOIN birbcrew_ts.provider_models b USING(profile,revision)
    JOIN birbcrew_ts.native_launches n USING(conversation_id,request_id,token)
    JOIN birbcrew_ts.turns t USING(conversation_id,request_id,token)
    JOIN birbcrew_ts.profiles p ON p.name=b.profile AND p.engine=b.engine
    WHERE l.purpose='turn' AND l.consumed AND l.conversation_id=$1 AND l.request_id=$2 AND l.token=$3
      AND b.owner_id=$4 AND b.profile=$5 AND b.poller_id=$6 AND b.engine='claude'
      AND b.status='ready' AND b.lease_until>clock_timestamp() AND n.stopped AND NOT n.recovery_closed AND t.phase='uncertain'
      AND (p.protected_tool='record_work_item' OR p.human_tool='choose_next_step')
    ON CONFLICT DO NOTHING RETURNING launch_id`,[member.conversationId,requestId,token,member.ownerId,member.profile,poller]);
  return ticket?.launch_id as string | undefined;
}

export async function consumeTurnLaunch(store: MemberStore, launchId: string) {
  const templates = await providerTemplates();
  return store.transaction(async db => {
    const open = await db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open' FOR SHARE");
    if (!open.rowCount) return;
    const {rows:[row]} = await db.query(`SELECT l.purpose,coalesce(p.protected_tool,p.human_tool) AS tool,b.profile,b.engine,b.owner_id AS "ownerId",b.slot_id AS "slotId",
      b.revision,b.provider,b.policy_digest,m.member_id AS "memberId",l.conversation_id AS "conversationId",
      l.request_id AS "requestId",encode(t.prompt_digest,'hex') AS "promptDigest",s.wrapping_version AS version,s.nonce,s.ciphertext,s.tag
      FROM birbcrew_ts.provider_turn_launches l
      JOIN birbcrew_ts.provider_models b USING(profile,revision,poller_id)
      JOIN birbcrew_ts.profiles p ON p.name=b.profile AND p.engine=b.engine
      JOIN birbcrew_ts.provider_secrets s USING(owner_id,provider,slot_id,revision)
      JOIN birbcrew_ts.conversations c ON (c.owner_id,c.conversation_id)=(b.owner_id,l.conversation_id)
      JOIN birbcrew_ts.members m ON (m.owner_id,m.member_id,m.engine,m.profile)=(b.owner_id,c.member_id,b.engine,b.profile)
      JOIN birbcrew_ts.native_launches n ON (n.conversation_id,n.request_id,n.token)=(l.conversation_id,l.request_id,l.token)
      JOIN birbcrew_ts.turns t ON (t.conversation_id,t.request_id,t.token)=(l.conversation_id,l.request_id,l.token)
      WHERE l.launch_id=$1 AND NOT l.consumed AND l.expires_at>clock_timestamp()
      AND n.child_id IS NULL AND ((l.purpose='turn' AND t.phase='started' AND NOT n.stopped)
        OR (l.purpose='recovery' AND b.engine='claude' AND n.stopped AND NOT n.recovery_closed AND t.phase='uncertain'
          AND (p.protected_tool='record_work_item' OR p.human_tool='choose_next_step')))
      AND b.status='ready' AND b.lease_until>clock_timestamp()
      AND (l.purpose='recovery' OR NOT EXISTS (SELECT FROM birbcrew_ts.native_stop_requests x
        WHERE (x.conversation_id,x.request_id,x.token)=(l.conversation_id,l.request_id,l.token)))
      FOR UPDATE OF l FOR SHARE OF b`,[launchId]);
    if (!row) return;
    const template = templates.find(t => t.policyDigest === row.policy_digest);
    if (!template) return;
    const consumed = await db.query(`UPDATE birbcrew_ts.provider_turn_launches SET consumed=true
      WHERE launch_id=$1 AND NOT consumed AND expires_at>clock_timestamp()`,[launchId]);
    if (!consumed.rowCount) return;
    const {ownerId,memberId,conversationId,profile,engine} = row;
    const identity = {member:{ownerId,memberId,conversationId,profile,engine},template,runId:row.requestId as string,promptDigest:row.promptDigest};
    if (row.purpose === "recovery") return {...identity,recoveryTool:row.tool,secrets:{}};
    const secrets = await scopedSecretFields(row,template.secretFields);
    return {...identity,secrets};
  });
}
