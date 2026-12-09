import { Pool } from "pg";
import { z } from "zod";
import { MemberStore } from "../../src/service/store.ts";
import { operatorTables, referenceApplicationRoleIsSafe, referenceOperatorTablesAreProtected } from "../../src/service/reference-database-role.ts";

/** Provision a dedicated service login against a database owned by its operator. */
export async function provisionApplicationDatabase(pool: Pool, applicationRole: string) {
  const role=z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).parse(applicationRole);
  const store=new MemberStore(pool);
  const {rows:[operator]}=await pool.query<{rolsuper:boolean}>("SELECT rolsuper FROM pg_roles WHERE rolname=session_user");
  if(!operator.rolsuper||!await referenceApplicationRoleIsSafe(pool,role))
    throw new Error("Use a dedicated unprivileged login and an operator-owned database");
  await store.migrate();
  await store.transaction(async db=>{
    const {rows:[database]}=await db.query<{identifier:string}>("SELECT quote_ident(current_database()) AS identifier");
    await db.query(`GRANT CONNECT ON DATABASE ${database.identifier} TO "${role}";
      GRANT USAGE ON SCHEMA birbcrew_ts TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA birbcrew_ts TO "${role}";
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA birbcrew_ts TO "${role}";
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA birbcrew_ts TO "${role}";
      REVOKE INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER ON ${operatorTables.map(table=>`birbcrew_ts.${table}`).join(",")} FROM "${role}";
      GRANT UPDATE(singleton) ON birbcrew_ts.recovery_control,birbcrew_ts.installation_maintenance TO "${role}"`);
    if(!await referenceOperatorTablesAreProtected(db,role))
      throw new Error("Remove inherited or public write privileges from operator tables");
  });
}

if(import.meta.main){
  const role=process.argv[2];
  const database=process.env.BIRBCREW_DATABASE_URL;
  if(!database||!role||process.argv.length!==3)throw new Error("Supply the operator database connection and service role");
  const pool=new Pool({connectionString:database});
  try {await provisionApplicationDatabase(pool,role);} finally {await pool.end();}
}
