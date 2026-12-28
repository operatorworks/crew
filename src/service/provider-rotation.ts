import {Pool} from "pg";
import {openProviderSecret, sealProviderSecret} from "./provider-secrets.ts";
import {installationKey} from "./provider-wrapping-key.ts";

export async function rotateProviderKeys(pool: Pool, version: number) {
  const target = await installationKey(version);
  const keys = new Map([[version,target.key]]);
  const db = await pool.connect().catch(error => { target.key.fill(0); throw error; });
  try {
    await db.query("BEGIN");
    await db.query("LOCK TABLE birbcrew_ts.provider_secrets IN EXCLUSIVE MODE");
    const policy = await db.query("SELECT version FROM birbcrew_ts.provider_wrapping_policy WHERE singleton FOR UPDATE");
    if (policy.rows.length !== 1 || policy.rows[0].version > version) throw new Error("invalid_rotation_target");
    await db.query("UPDATE birbcrew_ts.provider_wrapping_policy SET version=$1 WHERE singleton",[version]);
    const records = await db.query(`SELECT owner_id AS "ownerId", provider, revision, slot_id AS "slotId",
      wrapping_version AS version, nonce, ciphertext, tag FROM birbcrew_ts.provider_secrets`);
    for (const row of records.rows) {
      if (!keys.has(row.version)) keys.set(row.version,(await installationKey(row.version)).key);
      const plain = openProviderSecret(row,row,keys);
      try {
        if (row.version === version) continue;
        const sealed = sealProviderSecret(row,plain,target.key,version);
        const updated = await db.query(`UPDATE birbcrew_ts.provider_secrets SET wrapping_version=$1,nonce=$2,ciphertext=$3,tag=$4
          WHERE owner_id=$5 AND provider=$6 RETURNING wrapping_version AS version,nonce,ciphertext,tag`,
          [version,sealed.nonce,sealed.ciphertext,sealed.tag,row.ownerId,row.provider]);
        const verified = openProviderSecret(row,updated.rows[0],keys);
        try {
          if (!plain.equals(verified)) throw new Error("rotation_verification_failed");
        } finally { verified.fill(0); }
      } finally { plain.fill(0); }
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
    for (const key of keys.values()) key.fill(0);
  }
}

if (import.meta.main) {
  const pool = new Pool({connectionString:process.env.BIRBCREW_DATABASE_URL});
  try {
    if (!process.env.BIRBCREW_DATABASE_URL) throw new Error();
    await rotateProviderKeys(pool,Number(process.argv[2]));
  } catch {
    console.error("Provider wrapping-key rotation failed");
    process.exitCode = 1;
  } finally { await pool.end(); }
}
