CREATE TABLE birbcrew_ts.job_repository_bindings (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  command_id uuid NOT NULL,
  device_id uuid NOT NULL,
  source_event_sequence bigint NOT NULL,
  record jsonb NOT NULL CHECK (octet_length(record::text)<=1048576),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,revision),
  UNIQUE(owner_id,job_id,revision),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id),
  FOREIGN KEY(owner_id,job_id,command_id) REFERENCES birbcrew_ts.job_commands(owner_id,job_id,command_id),
  FOREIGN KEY(owner_id,device_id) REFERENCES birbcrew_ts.devices(owner_id,device_id),
  FOREIGN KEY(job_id,source_event_sequence) REFERENCES birbcrew_ts.job_events(job_id,sequence)
);

CREATE FUNCTION birbcrew_ts.check_job_repository_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE command birbcrew_ts.job_commands; source birbcrew_ts.job_events;
BEGIN
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id FOR UPDATE;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND command_id=NEW.command_id;
  SELECT * INTO source FROM birbcrew_ts.job_events WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND sequence=NEW.source_event_sequence;
  IF NOT COALESCE(NEW.revision=1 AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings WHERE job_id=NEW.job_id)
    AND NEW.record->>'version'='1' AND NEW.record->>'ownerId'=NEW.owner_id AND NEW.record->>'jobId'=NEW.job_id::text
    AND NEW.record->>'revision'=NEW.revision::text AND NEW.record->>'transport' IN ('ssh','https')
    AND NEW.record->>'scopeDigest' ~ '^[a-f0-9]{64}$' AND NEW.record->'repository'->>'host'='github.com'
    AND NEW.record->'repository'->>'owner' ~ '^[a-z0-9_.-]{1,100}$' AND NEW.record->'repository'->>'name' ~ '^[a-z0-9_.-]{1,100}$'
    AND NEW.record->'authority'->>'kind'='owner_text' AND NEW.record->'authority'->>'jobId'=NEW.job_id::text
    AND NEW.record->'authority'->'actor'->>'ownerId'=NEW.owner_id AND NEW.record->'authority'->'actor'->>'deviceId'=NEW.device_id::text
    AND command.device_id=NEW.device_id AND command.receipt->'outcome'->>'kind'='applied' AND command.payload->>'kind' IN ('create','message','answer')
    AND NEW.record->'authority'->'receipt'=command.receipt AND NEW.record->'authority'->'payload'=command.payload
    AND NEW.record->'authority'->'fact'->>'commandId'=NEW.command_id::text
    AND NEW.record->'authority'->'fact'->>'text'=command.payload->>'text'
    AND NEW.record->'authority'->'fact'->>'sourceEventSequence'=NEW.source_event_sequence::text
    AND source.event->>'provenance'='owner' AND source.event->'payload'->>'kind'='message'
    AND source.event->'payload'->>'commandId'=NEW.command_id::text AND source.event->'payload'->>'text'=command.payload->>'text'
    AND source.sequence<(command.receipt->'outcome'->>'eventSequence')::bigint
    AND lower(NEW.record->'authority'->'mention'->>'text')=NEW.record->'repository'->>'owner'||'/'||(NEW.record->'repository'->>'name')
    AND position((NEW.record->'authority'->'mention'->>'text') IN (command.payload->>'text'))>0,false) THEN
    RAISE EXCEPTION 'repository binding requires exact applied owner evidence; changes require scoped approval' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_repository_binding_check BEFORE INSERT ON birbcrew_ts.job_repository_bindings
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_repository_binding();

CREATE FUNCTION birbcrew_ts.protect_job_repository_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable repository binding' USING ERRCODE='23514';
END $$;
CREATE TRIGGER job_repository_binding_sealed BEFORE UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_repository_bindings
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_job_repository_binding();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_repository_bindings
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.protect_repository_owner_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings WHERE owner_id=OLD.owner_id AND job_id=OLD.job_id AND command_id=OLD.command_id)
    AND (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'immutable bound owner command' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER repository_owner_evidence BEFORE UPDATE OR DELETE ON birbcrew_ts.job_commands
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_repository_owner_evidence();

CREATE FUNCTION birbcrew_ts.check_job_repository_state() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected text;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state->>'repository' IS NOT NULL THEN RAISE EXCEPTION 'repository display requires durable binding' USING ERRCODE='23514'; END IF;
  ELSIF NEW.state->>'repository' IS DISTINCT FROM OLD.state->>'repository' THEN
    SELECT record->'repository'->>'owner'||'/'||(record->'repository'->>'name') INTO expected
      FROM birbcrew_ts.job_repository_bindings WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id ORDER BY revision DESC LIMIT 1;
    IF expected IS NULL OR NEW.state->>'repository' IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'repository display requires durable binding' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_repository_state BEFORE INSERT OR UPDATE ON birbcrew_ts.coding_jobs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_repository_state();
