CREATE TABLE birbcrew_ts.claude_bindings (
    scope text NOT NULL, profile text NOT NULL, model text NOT NULL,
    PRIMARY KEY (scope, profile)
);
CREATE SEQUENCE birbcrew_ts.claude_refresh_generation;
CREATE TABLE birbcrew_ts.claude_availability (
    scope text PRIMARY KEY, profiles text[] NOT NULL, generation bigint NOT NULL, complete boolean NOT NULL, expires_at timestamptz NOT NULL
);

ALTER TABLE birbcrew_ts.agent_creation_receipts ADD COLUMN coding boolean NOT NULL DEFAULT false;
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.claude_bindings
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.claude_availability
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE TABLE birbcrew_ts.creation_leases (
    engine text NOT NULL, profile text NOT NULL, label text NOT NULL,
    expires_at timestamptz NOT NULL, PRIMARY KEY(engine,profile)
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.creation_leases
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
