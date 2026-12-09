import { Pool } from "pg";
import { z } from "zod";
import { MemberStore } from "../../src/service/store.ts";

/** Provision a dedicated service login against a database owned by its operator. */
export async function provisionApplicationDatabase(pool: Pool, applicationRole: string) {
  const role=z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).parse(applicationRole);
  const {rows:[permission]}=await pool.query<{safe:boolean}>(`SELECT EXISTS(SELECT 1 FROM pg_roles
      WHERE rolname=session_user AND rolsuper)
    AND EXISTS(SELECT 1 FROM pg_roles WHERE rolname=$1 AND rolcanlogin
      AND NOT(rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
    AND NOT pg_has_role($1,(SELECT datdba FROM pg_database WHERE datname=current_database()),'MEMBER')
    AND NOT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='birbcrew_ts'
      AND (pg_has_role($1,nspowner,'MEMBER') OR has_schema_privilege($1,oid,'CREATE')))
    AND NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='birbcrew_ts' AND pg_has_role($1,c.relowner,'MEMBER'))
    AND NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='birbcrew_ts' AND pg_has_role($1,p.proowner,'MEMBER')) AS safe`,[role]);
  if(!permission.safe)throw new Error("Use a dedicated unprivileged login and an operator-owned database");
  const store=new MemberStore(pool);
  await store.migrate();
  await store.transaction(async db=>{
    await db.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA birbcrew_ts TO "${role}";
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA birbcrew_ts TO "${role}";
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA birbcrew_ts TO "${role}";
      REVOKE INSERT,UPDATE,DELETE ON
        birbcrew_ts.schema_versions,birbcrew_ts.recovery_control,birbcrew_ts.recovery_runs,
        birbcrew_ts.recovery_github_reviews,birbcrew_ts.recovery_reserved_jobs FROM "${role}";
      GRANT UPDATE(singleton) ON birbcrew_ts.recovery_control TO "${role}"`);
  });
}

if(import.meta.main){
  const role=process.argv[2];
  const database=process.env.BIRBCREW_DATABASE_URL;
  if(!database||!role||process.argv.length!==3)throw new Error("Supply the operator database connection and service role");
  const pool=new Pool({connectionString:database});
  try {await provisionApplicationDatabase(pool,role);} finally {await pool.end();}
}
