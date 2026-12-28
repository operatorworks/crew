import type {MemberStore} from "./store.ts";
import {providerTemplates} from "./provider-templates.ts";
import {scopedSecretFields} from "./provider-wrapping-key.ts";

// The controller reserves against installation policy. Paid consent is spent
// in this transaction even if the controller dies before runner delivery.
export async function reserveValidation(store: MemberStore, profile: string) {
  const templates = await providerTemplates();
  return store.transaction(async db => {
    const {rows:[model]} = await db.query(`SELECT * FROM birbcrew_ts.provider_models
      WHERE profile=$1 AND status IN ('stored','checking','unavailable') FOR UPDATE`,[profile]);
    if (!model) return;
    const template = templates.find(t => t.id === model.template_id && t.provider === model.provider && t.policyDigest === model.policy_digest);
    if (!template) return;
    const open = await db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open' FOR SHARE");
    if (!open.rowCount) return;
    const paid = template.validation.kind === "paid_probe";
    if (paid && (!model.probe_consented_at || model.probe_consumed_at)) return;
    if (!paid && model.status === "checking") {
      const expired = await db.query(`SELECT 1 FROM birbcrew_ts.provider_validation_launches
        WHERE profile=$1 AND expires_at<=clock_timestamp()`,[profile]);
      if (!expired.rowCount) return;
    }
    const {rows:[ticket]} = await db.query(`INSERT INTO birbcrew_ts.provider_validation_launches(profile,revision,policy_digest)
      VALUES($1,$2,$3) ON CONFLICT(profile) DO UPDATE SET launch_id=excluded.launch_id,expires_at=excluded.expires_at
      WHERE provider_validation_launches.expires_at<=clock_timestamp() RETURNING launch_id`,
      [profile,model.revision,template.policyDigest]);
    if (!ticket) return;
    await db.query(`UPDATE birbcrew_ts.provider_models SET status='checking',
      probe_consumed_at=CASE WHEN $2 THEN clock_timestamp() ELSE probe_consumed_at END WHERE profile=$1`,[profile,paid]);
    return ticket.launch_id as string;
  });
}

// The caller must authenticate the designated launcher before consumption.
// Return only this model's declared fields when several models share a slot.
export async function consumeValidation(store: MemberStore, id: string) {
  const templates = await providerTemplates();
  return store.transaction(async db => {
    const open = await db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open' FOR SHARE");
    if (!open.rowCount) return;
    const {rows:[row]} = await db.query(`SELECT m.owner_id AS "ownerId",m.provider,m.slot_id AS "slotId",m.revision,
      m.profile,m.template_id,m.policy_digest,m.probe_consumed_at,s.wrapping_version AS version,s.nonce,s.ciphertext,s.tag
      FROM birbcrew_ts.provider_validation_launches l JOIN birbcrew_ts.provider_models m
      USING(profile,revision,policy_digest) JOIN birbcrew_ts.provider_secrets s USING(owner_id,provider,slot_id,revision)
      WHERE l.launch_id=$1 AND l.expires_at>clock_timestamp() AND m.status='checking' FOR UPDATE OF l,m`,[id]);
    if (!row) return;
    const template = templates.find(t => t.id === row.template_id && t.provider === row.provider && t.policyDigest === row.policy_digest);
    if (!template || (template.validation.kind === "paid_probe" && !row.probe_consumed_at)) return;
    const {rowCount} = await db.query("DELETE FROM birbcrew_ts.provider_validation_launches WHERE launch_id=$1 AND expires_at>clock_timestamp()",[id]);
    if (!rowCount) return;
    const secrets = await scopedSecretFields(row,template.secretFields);
    return {template,profile:row.profile as string,revision:row.revision as number,secrets};
  });
}
