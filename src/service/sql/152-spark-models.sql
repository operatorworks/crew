CREATE TABLE birbcrew_ts.spark_profiles (
    model text PRIMARY KEY, sizes integer[] NOT NULL,
    default_steps integer NOT NULL CHECK(default_steps BETWEEN 1 AND 100),
    max_steps integer NOT NULL CHECK(max_steps BETWEEN default_steps AND 100),
    valid_until timestamptz NOT NULL
);
CREATE TABLE birbcrew_ts.spark_inputs (
    owner_id text NOT NULL, upload_key uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
    media text NOT NULL, original_hash text, digest text, content bytea,
    reserved integer NOT NULL DEFAULT 8388608 CHECK(reserved BETWEEN 0 AND 8388608),
    expires_at timestamptz NOT NULL DEFAULT now()+interval '1 minute',
    PRIMARY KEY(owner_id,upload_key), UNIQUE(owner_id,id),
    CHECK(content IS NULL OR octet_length(content)=reserved)
);
CREATE TABLE birbcrew_ts.spark_operations (
    owner_id text NOT NULL,id uuid NOT NULL,worker_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    request_hash text NOT NULL,model text NOT NULL,request jsonb,
    state text NOT NULL CHECK(state IN ('queued','running','succeeded','failed','indeterminate','expired')),
    seed bigint NOT NULL,size integer NOT NULL,steps integer NOT NULL,lease uuid,lease_until timestamptz,
    deadline timestamptz NOT NULL DEFAULT now()+interval '10 minutes',
    ack_pending boolean NOT NULL DEFAULT false,content bytea,digest text,
    reserved integer NOT NULL DEFAULT 8388608 CHECK(reserved BETWEEN 0 AND 8388608),
    created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
    PRIMARY KEY(owner_id,id),CHECK(content IS NULL OR octet_length(content)=reserved),
    CHECK((state='succeeded' AND model<>'qwen4-code')=(content IS NOT NULL))
);
CREATE UNIQUE INDEX spark_owner_pending ON birbcrew_ts.spark_operations(owner_id) WHERE state IN ('queued','running');
CREATE INDEX spark_operation_expiry ON birbcrew_ts.spark_operations(expires_at);
CREATE INDEX spark_input_expiry ON birbcrew_ts.spark_inputs(expires_at);
CREATE TABLE birbcrew_ts.spark_pins (
    owner_id text NOT NULL,operation_id uuid NOT NULL,position integer NOT NULL CHECK(position BETWEEN 0 AND 9),
    input_id uuid NOT NULL,PRIMARY KEY(owner_id,operation_id,position),
    FOREIGN KEY(owner_id,operation_id) REFERENCES birbcrew_ts.spark_operations ON DELETE CASCADE,
    FOREIGN KEY(owner_id,input_id) REFERENCES birbcrew_ts.spark_inputs(owner_id,id) ON DELETE RESTRICT
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['spark_operations','spark_inputs','spark_profiles','spark_pins'] LOOP
    EXECUTE format('CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.%I
      FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation()',t);
    EXECUTE format('CREATE TRIGGER maintenance_barrier BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.%I
      FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission()',t);
  END LOOP;
END $$;
ALTER TABLE birbcrew_ts.model_readiness ADD COLUMN provider text GENERATED ALWAYS AS (descriptor->>'provider') STORED;
CREATE UNIQUE INDEX model_readiness_provider_profile ON birbcrew_ts.model_readiness(provider,profile_id);
CREATE TABLE birbcrew_ts.spark_chats (
  owner_id text NOT NULL,id uuid NOT NULL,profile text NOT NULL,version integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',PRIMARY KEY(owner_id,id)
);
CREATE TABLE birbcrew_ts.spark_turns (
  owner_id text NOT NULL,chat_id uuid NOT NULL,id uuid NOT NULL,version integer NOT NULL,
  user_text text NOT NULL CHECK(octet_length(user_text) BETWEEN 1 AND 8192),
  assistant_text text CHECK(octet_length(assistant_text) BETWEEN 1 AND 8192),
  cancelled boolean NOT NULL DEFAULT false,
  PRIMARY KEY(owner_id,chat_id,id),UNIQUE(owner_id,chat_id,version),
  FOREIGN KEY(owner_id,chat_id) REFERENCES birbcrew_ts.spark_chats ON DELETE CASCADE,
  FOREIGN KEY(owner_id,id) REFERENCES birbcrew_ts.spark_operations ON DELETE CASCADE
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.spark_chats
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.spark_turns
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE TRIGGER maintenance_barrier BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.spark_chats
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission();
CREATE TRIGGER maintenance_barrier BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.spark_turns
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission();

-- The paired-device schema stores owner IDs on devices. Delete retained Spark
-- state when the final device row is removed during physical owner erasure.
CREATE FUNCTION birbcrew_ts.erase_spark_owner() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.devices WHERE owner_id=OLD.owner_id) THEN
    DELETE FROM birbcrew_ts.spark_operations WHERE owner_id=OLD.owner_id;
    DELETE FROM birbcrew_ts.spark_chats WHERE owner_id=OLD.owner_id;
    DELETE FROM birbcrew_ts.spark_inputs WHERE owner_id=OLD.owner_id;
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER erase_spark_owner AFTER DELETE ON birbcrew_ts.devices
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.erase_spark_owner();
