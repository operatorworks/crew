CREATE TABLE birbcrew_ts.agent_metadata (
  owner_id text NOT NULL,
  member_id uuid NOT NULL,
  display_name text NOT NULL CHECK (octet_length(display_name) BETWEEN 1 AND 200),
  PRIMARY KEY(owner_id,member_id),
  FOREIGN KEY(owner_id,member_id) REFERENCES birbcrew_ts.members(owner_id,member_id)
);
CREATE TABLE birbcrew_ts.agent_creation_receipts (
  owner_id text NOT NULL,
  request_id uuid NOT NULL,
  member_id uuid NOT NULL,
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY(owner_id,request_id),
  FOREIGN KEY(owner_id,member_id) REFERENCES birbcrew_ts.members(owner_id,member_id)
);
CREATE TABLE birbcrew_ts.model_readiness (
  profile_id text PRIMARY KEY CHECK (octet_length(profile_id) BETWEEN 1 AND 128),
  descriptor jsonb NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.agent_metadata
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.agent_creation_receipts
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.model_readiness
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
