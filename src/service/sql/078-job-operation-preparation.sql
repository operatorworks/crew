-- Catalog descriptors have ASCII keys and scalar values. This encoding agrees
-- with canonical-json.ts for these schema-derived records, without depending on
-- PostgreSQL's whitespace in jsonb::text. It is not a general JSON canonicalizer.
CREATE FUNCTION birbcrew_ts.job_descriptor_digest(body jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT encode(sha256(convert_to('{' || string_agg(to_json(key)::text || ':' || value::text, ',' ORDER BY key COLLATE "C") || '}', 'UTF8')), 'hex')
  FROM jsonb_each(body)
  HAVING bool_and(key ~ '^[A-Za-z][A-Za-z0-9]*$' AND jsonb_typeof(value) IN ('string','number'))
$$;
CREATE FUNCTION birbcrew_ts.job_prepared_digest(body text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT encode(sha256(convert_to(body,'UTF8')),'hex')
$$;
ALTER TABLE birbcrew_ts.job_operation_catalog
  ADD COLUMN backend text GENERATED ALWAYS AS (descriptor->>'backend') STORED,
  ADD COLUMN capability text GENERATED ALWAYS AS (descriptor->>'capability') STORED,
  ADD COLUMN descriptor_digest text GENERATED ALWAYS AS (birbcrew_ts.job_descriptor_digest(descriptor)) STORED,
  ADD CONSTRAINT job_operation_descriptor_digest CHECK (descriptor_digest IS NOT NULL AND descriptor_digest ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT job_operation_descriptor_scope UNIQUE(kind,backend,capability);

ALTER TABLE birbcrew_ts.job_operations
  ADD COLUMN backend text,
  ADD COLUMN capability text,
  ADD COLUMN prepared_json text,
  ADD COLUMN prepared_digest text GENERATED ALWAYS AS (birbcrew_ts.job_prepared_digest(prepared_json)) STORED,
  ADD CONSTRAINT job_operation_preparation_size CHECK (prepared_json IS NULL OR octet_length(prepared_json)<=16777216);
-- Only classify the six existing container kinds. Do not invent preparation for
-- an already dispatched operation. The DDL lock excludes concurrent mutations;
-- restore holds resume before this transaction commits.
ALTER TABLE birbcrew_ts.job_operations DISABLE TRIGGER recovery_write_barrier;
UPDATE birbcrew_ts.job_operations operation SET backend=catalog.backend,capability=catalog.capability
  FROM birbcrew_ts.job_operation_catalog catalog WHERE operation.kind=catalog.kind;
ALTER TABLE birbcrew_ts.job_operations ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operations
  ALTER COLUMN backend SET NOT NULL,
  ALTER COLUMN capability SET NOT NULL,
  ADD CONSTRAINT job_operation_backend_scope FOREIGN KEY(kind,backend,capability)
    REFERENCES birbcrew_ts.job_operation_catalog(kind,backend,capability);

CREATE FUNCTION birbcrew_ts.check_job_operation_preparation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE body jsonb; descriptor birbcrew_ts.job_operation_catalog; bind boolean; first_start boolean;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.backend,NEW.capability) IS DISTINCT FROM ROW(OLD.backend,OLD.capability)
      OR (OLD.prepared_json IS NOT NULL AND NEW.prepared_json IS DISTINCT FROM OLD.prepared_json) THEN
      RAISE EXCEPTION 'immutable operation preparation' USING ERRCODE='23514';
    END IF;
    bind := OLD.prepared_json IS NULL AND NEW.prepared_json IS NOT NULL;
    first_start := OLD.state->>'kind' IN ('reserved','authorized') AND NEW.state->>'kind'='dispatched';
    IF bind AND OLD.state->>'kind' NOT IN ('reserved','authorized') THEN
      RAISE EXCEPTION 'historical execution cannot acquire invented preparation' USING ERRCODE='23514';
    END IF;
  ELSE
    bind := true; first_start := false;
  END IF;
  IF bind OR first_start THEN
    SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind=NEW.kind;
    body := NEW.prepared_json::jsonb;
    IF NOT COALESCE(NEW.prepared_json IS NOT NULL AND jsonb_typeof(body)='object'
      AND body ?& ARRAY['version','backend','kind','descriptorDigest']
      AND body - ARRAY['version','backend','kind','descriptorDigest']='{}'::jsonb
      AND body->'version'='1'::jsonb AND body->>'backend'=NEW.backend AND body->>'kind'=NEW.kind
      AND NEW.backend=descriptor.backend AND NEW.capability=descriptor.capability
      AND body->>'descriptorDigest'=descriptor.descriptor_digest
      AND birbcrew_ts.job_prepared_digest(NEW.prepared_json)=birbcrew_ts.job_descriptor_digest(body),false) THEN
      RAISE EXCEPTION 'first dispatch requires exact committed operation preparation' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_operation_preparation BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_operation_preparation();
CREATE FUNCTION birbcrew_ts.protect_job_operation_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'operation history cannot be deleted' USING ERRCODE='23514';
END $$;
CREATE TRIGGER job_operation_history_delete BEFORE DELETE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_operation_history();
-- Statement triggers run in name order. Preserve the recovery barrier's
-- installation-held result before applying the unconditional history guard.
CREATE TRIGGER z_job_operation_history_truncate BEFORE TRUNCATE ON birbcrew_ts.job_operations
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_job_operation_history();
