import type { Pool, PoolClient } from "pg";

export async function referenceApplicationRoleIsSafe(db: Pool|PoolClient,role?:string) {
  const {rows:[permission]}=await db.query<{safe:boolean}>(`SELECT EXISTS(
    SELECT 1 FROM pg_roles login WHERE login.rolname=coalesce($1,session_user) AND login.rolcanlogin
    AND NOT EXISTS(SELECT 1 FROM pg_roles elevated
      WHERE (elevated.rolsuper OR elevated.rolcreaterole OR elevated.rolcreatedb OR elevated.rolreplication OR elevated.rolbypassrls
        OR elevated.rolname IN ('pg_execute_server_program','pg_read_server_files','pg_write_server_files'))
      AND pg_has_role(login.oid,elevated.oid,'MEMBER'))
    AND NOT pg_has_role(login.oid,(SELECT datdba FROM pg_database WHERE datname=current_database()),'MEMBER')
    AND NOT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='birbcrew_ts'
      AND (pg_has_role(login.oid,nspowner,'MEMBER') OR has_schema_privilege(login.oid,oid,'CREATE')))
    AND NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='birbcrew_ts' AND pg_has_role(login.oid,c.relowner,'MEMBER'))
    AND NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='birbcrew_ts' AND pg_has_role(login.oid,p.proowner,'MEMBER'))
  ) AS safe`,[role??null]);
  return permission.safe;
}
