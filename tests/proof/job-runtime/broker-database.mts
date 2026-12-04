import assert from "node:assert/strict";
import { Pool } from "pg";
import { z } from "zod";
import { MemberStore } from "../../../src/service/store.ts";

/** Bind the empty, disposable CI database before creating any job. The real
 * physical broker and SQL admission must use the same installation epoch. */
export async function initializeBrokerDatabase(input: unknown) {
  const config = z.strictObject({ databaseUrl: z.url(), installationId: z.uuid() }).parse(input);
  const url = new URL(config.databaseUrl);
  assert.equal(url.protocol, "postgres:"); assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.username, "postgres"); assert.equal(url.password, "fixture-only");
  assert.match(url.pathname, /^\/(?:postgres|crew_runtime_probe_[a-f0-9]{32})$/);
  assert.equal(url.search, ""); assert.equal(url.hash, "");
  const pool = new Pool({ connectionString: config.databaseUrl, max: 1, connectionTimeoutMillis: 10000, query_timeout: 30000 });
  try {
    const store = new MemberStore(pool); await store.migrate();
    return await store.transaction(async db => {
      // A replay after any job exists cannot rotate its physical identity.
      await db.query("LOCK TABLE birbcrew_ts.job_executions IN EXCLUSIVE MODE");
      const { rows: [count] } = await db.query("SELECT count(*)::int AS jobs FROM birbcrew_ts.job_executions");
      assert.equal(count.jobs, 0, "Existing fixture executions must retain their epoch");
      const { rows: [identity] } = await db.query(`UPDATE birbcrew_ts.recovery_control SET installation_id=$1
        WHERE singleton RETURNING installation_id AS "installationId",instance_id AS "instanceId"`, [config.installationId]);
      return z.strictObject({ installationId: z.uuid(), instanceId: z.uuid() }).parse(identity);
    });
  } finally { await pool.end(); }
}
