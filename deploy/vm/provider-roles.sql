-- Apply as schema owner after migrations. The arguments identify existing,
-- separate runtime roles. Preserve the existing application DML for the
-- paired gateway and member worker. Keep DDL, provider state and recovery
-- control out of that shared grant.
\set ON_ERROR_STOP on
BEGIN;
CREATE FUNCTION pg_temp.require_isolated_login(runtime_role name) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=runtime_role AND rolcanlogin AND NOT
        (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication))
        OR EXISTS (SELECT FROM pg_auth_members WHERE member=runtime_role::regrole)
        OR has_schema_privilege(runtime_role,'birbcrew_ts','CREATE')
        OR has_database_privilege(runtime_role,current_database(),'CREATE')
        OR EXISTS (SELECT FROM pg_class WHERE relnamespace='birbcrew_ts'::regnamespace
            AND relowner=runtime_role::regrole) THEN
        RAISE EXCEPTION 'Expected a separate unprivileged login';
    END IF;
END;
$$;
SELECT pg_temp.require_isolated_login(role) FROM unnest(ARRAY[:'writer',:'resolver',:'supervisor']::name[]) AS role;
SELECT 1/(count(DISTINCT role)=3)::integer FROM unnest(ARRAY[:'writer',:'resolver',:'supervisor']) AS role;
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO %I,%I',c.oid::regclass,:'writer',:'supervisor')
    FROM pg_class c WHERE c.relnamespace='birbcrew_ts'::regnamespace AND c.relkind='r'
      AND c.relname !~ '^(provider_|recovery_|installation_maintenance|schema_versions$)'
\gexec
GRANT SELECT ON birbcrew_ts.delegation_settlement TO :"writer", :"supervisor";
GRANT SELECT, INSERT, UPDATE, DELETE ON birbcrew_ts.protected_calls TO :"writer", :"supervisor";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA birbcrew_ts TO :"writer", :"supervisor";
GRANT SELECT, UPDATE(singleton) ON birbcrew_ts.recovery_control,birbcrew_ts.installation_maintenance TO :"supervisor";
GRANT USAGE ON SCHEMA birbcrew_ts TO :"writer", :"resolver";
GRANT SELECT ON birbcrew_ts.schema_versions TO :"writer", :"resolver";
GRANT SELECT, UPDATE(singleton) ON birbcrew_ts.recovery_control,
    birbcrew_ts.installation_maintenance TO :"writer", :"resolver";
GRANT SELECT, UPDATE(singleton) ON birbcrew_ts.provider_wrapping_policy TO :"writer";
GRANT SELECT, INSERT, UPDATE ON birbcrew_ts.provider_settings TO :"writer";
GRANT SELECT, INSERT(owner_id,provider,revision,slot_id,template_id,engine,model,profile,policy_digest,status), DELETE, UPDATE(status,probe_consented_at)
    ON birbcrew_ts.provider_models TO :"writer";
GRANT SELECT, INSERT, DELETE ON birbcrew_ts.provider_operations TO :"writer";
GRANT SELECT, INSERT ON birbcrew_ts.provider_consumed_operations TO :"writer";
GRANT SELECT(owner_id,provider), INSERT, DELETE ON birbcrew_ts.provider_secrets TO :"writer";
GRANT SELECT ON birbcrew_ts.provider_settings,birbcrew_ts.provider_secrets TO :"resolver";
GRANT SELECT, UPDATE(status,probe_consumed_at,validated_at,validation_after) ON birbcrew_ts.provider_models TO :"resolver";
GRANT SELECT, INSERT, UPDATE, DELETE ON birbcrew_ts.provider_validation_launches TO :"resolver";
GRANT SELECT, UPDATE(consumed) ON birbcrew_ts.provider_turn_launches TO :"resolver";
GRANT UPDATE(stopped) ON birbcrew_ts.native_launches TO :"resolver";
GRANT SELECT, UPDATE(confirmed_at) ON birbcrew_ts.text_runtime_cleanup_proofs TO :"resolver";
GRANT SELECT(name,engine,protected_tool,human_tool) ON birbcrew_ts.profiles TO :"resolver";
GRANT SELECT(owner_id,member_id,conversation_id) ON birbcrew_ts.conversations TO :"resolver";
GRANT SELECT(owner_id,member_id,engine,profile) ON birbcrew_ts.members TO :"resolver";
GRANT SELECT(conversation_id,request_id,token,child_id,stopped,recovery_closed) ON birbcrew_ts.native_launches TO :"resolver";
GRANT SELECT(conversation_id,request_id,token,phase,prompt_digest) ON birbcrew_ts.turns TO :"resolver";
GRANT SELECT(conversation_id,request_id,token) ON birbcrew_ts.native_stop_requests TO :"resolver";

GRANT USAGE ON SCHEMA birbcrew_ts TO :"supervisor";
GRANT SELECT ON birbcrew_ts.schema_versions TO :"supervisor";
GRANT SELECT, UPDATE(status,lease_until,poller_id) ON birbcrew_ts.provider_models TO :"supervisor";
GRANT INSERT, SELECT(launch_id,conversation_id,request_id,token,profile,revision,purpose,consumed) ON birbcrew_ts.provider_turn_launches TO :"supervisor";
COMMIT;
