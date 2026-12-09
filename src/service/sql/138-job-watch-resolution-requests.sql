CREATE TABLE birbcrew_ts.job_watch_resolution_requests (
  request_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  watch_id uuid NOT NULL,
  cycle_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  generation bigint NOT NULL,
  native_call_id text NOT NULL CHECK(octet_length(native_call_id) BETWEEN 1 AND 256),
  request_digest text NOT NULL CHECK(request_digest ~ '^[a-f0-9]{64}$'),
  request jsonb NOT NULL CHECK(octet_length(request::text)<=131072),
  outcome jsonb NOT NULL CHECK(outcome->>'kind' IS NOT NULL AND outcome->>'kind' IN ('recorded','rejected')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,job_id,episode_id,native_call_id),
  FOREIGN KEY(owner_id,job_id,episode_id) REFERENCES birbcrew_ts.job_episodes(owner_id,job_id,episode_id),
  FOREIGN KEY(watch_id,cycle_id) REFERENCES birbcrew_ts.job_watch_cycles(watch_id,cycle_id),
  FOREIGN KEY(job_id,generation) REFERENCES birbcrew_ts.job_executions(job_id,generation)
);
CREATE FUNCTION birbcrew_ts.guard_watch_resolution_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'immutable repair resolution request' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_executions e JOIN birbcrew_ts.job_watches w ON w.watch_id=NEW.watch_id
    WHERE e.owner_id=NEW.owner_id AND e.job_id=NEW.job_id AND e.generation=NEW.generation AND e.watch_cycle_id=NEW.cycle_id
      AND e.state->>'kind'='active' AND w.owner_id=NEW.owner_id AND w.job_id=NEW.job_id) THEN
    RAISE EXCEPTION 'resolution request must retain its actual repair execution' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_resolution_request BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_watch_resolution_requests
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_watch_resolution_request();
CREATE FUNCTION birbcrew_ts.protect_watch_resolution_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_resolution_requests) THEN
    RAISE EXCEPTION 'immutable repair resolution requests' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER watch_resolution_truncate BEFORE TRUNCATE ON birbcrew_ts.job_watch_resolution_requests
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_watch_resolution_truncate();
CREATE TABLE birbcrew_ts.job_watch_resolution_sources (
  operation_id uuid PRIMARY KEY REFERENCES birbcrew_ts.job_operations(operation_id),
  source jsonb NOT NULL,
  source_digest text NOT NULL CHECK(source_digest ~ '^[a-f0-9]{64}$')
);
CREATE FUNCTION birbcrew_ts.guard_watch_resolution_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'immutable repair resolution source' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations o WHERE o.operation_id=NEW.operation_id AND o.watch_cycle_id IS NOT NULL
    AND o.kind='push_commit' AND o.state->>'kind'='reserved' AND o.prepared_json::jsonb->>'version'='3'
    AND o.prepared_json::jsonb#>>'{source,baseline,tree,sourceTree,manifestDigest}'=NEW.source->>'baseManifestDigest'
    AND o.prepared_json::jsonb#>>'{source,commit,facts,sourceTree,manifestDigest}'=NEW.source->>'targetManifestDigest') THEN
    RAISE EXCEPTION 'resolution source must retain its prepared repair publication' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_resolution_source BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_watch_resolution_sources
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_watch_resolution_source();
CREATE FUNCTION birbcrew_ts.protect_watch_resolution_sources_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_resolution_sources) THEN
    RAISE EXCEPTION 'immutable repair resolution sources' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER watch_resolution_sources_truncate BEFORE TRUNCATE ON birbcrew_ts.job_watch_resolution_sources
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_watch_resolution_sources_truncate();
