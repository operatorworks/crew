import type { Pool, PoolClient } from "pg";

export const operatorTables=["schema_versions","recovery_control","recovery_runs","recovery_github_reviews",
  "recovery_reserved_jobs","installation_maintenance","installation_maintenance_identities"];

export async function referenceApplicationRoleIsSafe(db: Pool|PoolClient,role?:string) {
  const {rows:[permission]}=await db.query<{safe:boolean}>(`SELECT EXISTS(
    SELECT 1 FROM pg_roles login WHERE login.rolname=coalesce($1,session_user) AND login.rolcanlogin
    AND NOT EXISTS(SELECT 1 FROM pg_roles elevated
      WHERE (elevated.rolsuper OR elevated.rolcreaterole OR elevated.rolcreatedb OR elevated.rolreplication OR elevated.rolbypassrls
        OR elevated.rolname IN ('pg_execute_server_program','pg_read_server_files','pg_write_server_files','pg_write_all_data'))
      AND pg_has_role(login.oid,elevated.oid,'MEMBER'))
    AND NOT pg_has_role(login.oid,(SELECT datdba FROM pg_database WHERE datname=current_database()),'MEMBER')
    AND NOT EXISTS(SELECT 1 FROM pg_namespace schema CROSS JOIN pg_roles reachable
      WHERE schema.nspname='birbcrew_ts' AND pg_has_role(login.oid,reachable.oid,'MEMBER')
        AND (reachable.oid=schema.nspowner OR has_schema_privilege(reachable.oid,schema.oid,'CREATE')))
    AND NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='birbcrew_ts' AND pg_has_role(login.oid,c.relowner,'MEMBER'))
    AND NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='birbcrew_ts' AND pg_has_role(login.oid,p.proowner,'MEMBER'))
  ) AS safe`,[role??null]);
  return permission.safe;
}

export async function referenceOperatorTablesAreProtected(db:PoolClient, role?:string) {
  const {rows:[permission]}=await db.query<{safe:boolean}>(`SELECT NOT EXISTS(
    SELECT 1 FROM pg_class relation JOIN pg_namespace schema ON schema.oid=relation.relnamespace
      JOIN pg_roles login ON login.rolname=coalesce($1,session_user)
      CROSS JOIN pg_roles reachable
    WHERE schema.nspname='birbcrew_ts' AND relation.relname=ANY($2::name[])
      AND pg_has_role(login.oid,reachable.oid,'MEMBER')
      AND (has_table_privilege(reachable.oid,relation.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
        OR has_any_column_privilege(reachable.oid,relation.oid,'INSERT')
        OR EXISTS(SELECT 1 FROM pg_attribute column_access
          WHERE column_access.attrelid=relation.oid AND column_access.attnum>0 AND NOT column_access.attisdropped
            AND (column_access.attname<>'singleton' OR relation.relname NOT IN ('recovery_control','installation_maintenance'))
            AND has_column_privilege(reachable.oid,relation.oid,column_access.attnum,'UPDATE')))
  ) AS safe`,[role??null,operatorTables]);
  return permission.safe;
}
