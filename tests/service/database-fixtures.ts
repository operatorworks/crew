import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { readFile, readdir } from "node:fs/promises";
import { appendAudit } from "../../src/service/audit.ts";
import type { Engine } from "../../src/service/domain.ts";
import type { MemberStore } from "../../src/service/store.ts";

export function testDatabaseName(defaultPrefix: string) {
  const prefix = process.env.BIRBCREW_TEST_DATABASE_PREFIX ?? defaultPrefix;
  if (!/^[a-z][a-z0-9_]{0,30}$/.test(prefix)) throw new Error("Invalid test database prefix");
  return prefix + randomUUID().replaceAll("-", "");
}

export async function migrateThrough(store: MemberStore, version: number) {
  const directory = new URL("../../src/service/sql/", import.meta.url);
  await store.transaction(async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('birbcrew_ts.migration',0))");
    for (const file of (await readdir(directory)).sort()) {
      const next = Number(file.slice(0, 3));
      if (next > version || (await db.query("SELECT 1 FROM birbcrew_ts.schema_versions WHERE version=$1", [next])).rowCount) continue;
      await db.query(await readFile(new URL(file, directory), "utf8"));
      await db.query("INSERT INTO birbcrew_ts.schema_versions VALUES($1)", [next]);
    }
  });
}


export async function spawnHistoricalMember(store: MemberStore, input: { ownerId: string; requestId: string; engine: Engine; profile: string }) {
  return store.transaction(async db => {
    const { rows: [member] } = await db.query<{ memberId: string }>(`INSERT INTO birbcrew_ts.members(owner_id,spawn_request_id,engine,profile)
      VALUES($1,$2,$3,$4) RETURNING member_id AS "memberId"`, [input.ownerId, input.requestId, input.engine, input.profile]);
    await appendAudit(db, { type: "member.spawned", ownerId: input.ownerId, memberId: member.memberId,
      payload: { spawnRequestId: input.requestId, engine: input.engine, profile: input.profile } });
    return { ...member, ownerId: input.ownerId };
  });
}

/** Hold, on a separate session, the table locks a running native turn's admission holds for the
 * driver's lifetime: ACCESS SHARE on members, conversations, native_launches,
 * native_stop_requests and recovery_control, and ROW SHARE on turns (native_launches instead for
 * codex). Historical-schema tests use this instead of withNativeAdmission, because current
 * admission also reads birbcrew_ts.installation_maintenance, which migration 145 creates. */
export async function withHistoricalAdmissionLocks(pool: Pool, body: (db: PoolClient) => Promise<void>, engine: "pi" | "codex" = "pi") {
  const db = await pool.connect();
  let broken = false, failed = false;
  try {
    await db.query("BEGIN");
    await db.query("LOCK TABLE birbcrew_ts.members, birbcrew_ts.conversations, birbcrew_ts.native_stop_requests,"
      + " birbcrew_ts.recovery_control IN ACCESS SHARE MODE");
    await db.query(engine === "codex"
      ? "LOCK TABLE birbcrew_ts.turns IN ACCESS SHARE MODE; LOCK TABLE birbcrew_ts.native_launches IN ROW SHARE MODE"
      : "LOCK TABLE birbcrew_ts.native_launches IN ACCESS SHARE MODE; LOCK TABLE birbcrew_ts.turns IN ROW SHARE MODE");
    try { await body(db); } catch (error) { failed = true; throw error; }
  } finally {
    // A failed ROLLBACK discards the connection; it only becomes the error when body succeeded.
    try { await db.query("ROLLBACK"); } catch (error) { broken = true; if (!failed) throw error; }
    finally { db.release(broken); }
  }
}

/** Hold, on a separate session, the ACCESS SHARE locks a running trusted-context turn's lease holds
 * on its request and session tables. trusted.admitted cannot run on a historical schema for the
 * same reason as withHistoricalAdmissionLocks. */
export async function withHistoricalTrustedLeaseLocks(pool: Pool, body: (db: PoolClient) => Promise<void>) {
  const db = await pool.connect();
  let broken = false, failed = false;
  try {
    await db.query("BEGIN");
    await db.query("LOCK TABLE birbcrew_ts.trusted_requests, birbcrew_ts.trusted_sessions, birbcrew_ts.conversations,"
      + " birbcrew_ts.members, birbcrew_ts.recovery_control IN ACCESS SHARE MODE");
    try { await body(db); } catch (error) { failed = true; throw error; }
  } finally {
    // A failed ROLLBACK discards the connection; it only becomes the error when body succeeded.
    try { await db.query("ROLLBACK"); } catch (error) { broken = true; if (!failed) throw error; }
    finally { db.release(broken); }
  }
}
