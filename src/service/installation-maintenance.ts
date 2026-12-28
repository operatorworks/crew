import type { Pool, PoolClient, Client } from "pg";
import { z } from "zod";

const hold = z.strictObject({ holdId: z.uuid(), purpose: z.enum(["backup", "rollback"]) });
const state = z.strictObject({ phase: z.enum(["open", "held"]), holdId: z.uuid().nullable(),
  purpose: z.enum(["backup", "rollback"]).nullable() });
const columns = 'phase,hold_id AS "holdId",purpose';

/** An admission check only. Existing work may complete while maintenance is held. */
export async function maintenanceAdmissionOpen(db: Pool | PoolClient | Client, lock?: "share") {
  return Boolean((await db.query(`SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open' ${lock === "share" ? "FOR SHARE" : ""}`)).rowCount);
}

/** Private operator control. A hold is neither a process-death certificate nor
 * an external deployment fence. Releasing requires the exact current hold ID. */
export class InstallationMaintenance {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }
  async status() {
    return state.parse((await this.pool.query(`SELECT ${columns} FROM birbcrew_ts.installation_maintenance WHERE singleton`)).rows[0]);
  }
  private async change<T>(run: (db: PoolClient) => Promise<T>) {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN"); await db.query("SET LOCAL lock_timeout='10s'");
      if (!(await db.query("SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active' FOR SHARE")).rowCount)
        throw new Error("Maintenance control requires the active recovery timeline");
      const value = await run(db); await db.query("COMMIT"); return value;
    } catch (error) { await db.query("ROLLBACK"); throw error; }
    finally { db.release(); }
  }
  begin(input: unknown) {
    const requested = hold.parse(input);
    return this.change(async db => {
      const current = state.parse((await db.query(`SELECT ${columns} FROM birbcrew_ts.installation_maintenance WHERE singleton FOR UPDATE`)).rows[0]);
      if (current.phase === "held") {
        if (current.holdId !== requested.holdId || current.purpose !== requested.purpose) throw new Error("Another maintenance hold is active");
        return current;
      }
      if (current.holdId === requested.holdId) throw new Error("A released maintenance identity cannot be reused");
      if (!(await db.query(`INSERT INTO birbcrew_ts.installation_maintenance_identities(hold_id,purpose) VALUES($1,$2)
        ON CONFLICT DO NOTHING RETURNING 1`, [requested.holdId, requested.purpose])).rowCount)
        throw new Error("A released maintenance identity cannot be reused");
      const result = await db.query(`UPDATE birbcrew_ts.installation_maintenance SET phase='held',hold_id=$1,purpose=$2,
        held_at=clock_timestamp(),released_at=NULL WHERE singleton RETURNING ${columns}`, [requested.holdId, requested.purpose]);
      return state.parse(result.rows[0]);
    });
  }
  release(input: unknown) {
    const holdId = z.uuid().parse(input);
    return this.change(async db => {
      const current = state.parse((await db.query(`SELECT ${columns} FROM birbcrew_ts.installation_maintenance WHERE singleton FOR UPDATE`)).rows[0]);
      if (current.holdId !== holdId) throw new Error("Maintenance release identity does not match");
      if (current.phase === "open") return current;
      return state.parse((await db.query(`UPDATE birbcrew_ts.installation_maintenance SET phase='open',released_at=clock_timestamp()
        WHERE singleton RETURNING ${columns}`)).rows[0]);
    });
  }
}
