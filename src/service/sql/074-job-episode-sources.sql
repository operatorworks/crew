CREATE TABLE birbcrew_ts.job_context_snapshots (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  snapshot_id text NOT NULL CHECK(snapshot_id ~ '^[a-f0-9]{64}$'),
  body text NOT NULL CHECK(octet_length(body)<=2097152),
  PRIMARY KEY(owner_id,job_id),
  UNIQUE(owner_id,job_id,snapshot_id),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_context_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
ALTER TABLE birbcrew_ts.job_episodes ADD COLUMN rollover jsonb NOT NULL DEFAULT '{"kind":"open"}'::jsonb
  CHECK(COALESCE(rollover->>'kind' IN ('open','source_pending','source_captured','source_blocked'),false));
ALTER TABLE birbcrew_ts.job_episodes ADD COLUMN source_context_id text GENERATED ALWAYS AS (rollover->>'contextId') STORED;
ALTER TABLE birbcrew_ts.job_episodes ADD FOREIGN KEY(owner_id,job_id,source_context_id)
  REFERENCES birbcrew_ts.job_context_snapshots(owner_id,job_id,snapshot_id);
ALTER TABLE birbcrew_ts.job_episodes ADD COLUMN source_artifact_id uuid GENERATED ALWAYS AS (
  CASE WHEN rollover->>'kind'='source_captured' THEN (rollover->>'sourceId')::uuid END) STORED;
ALTER TABLE birbcrew_ts.job_episodes ADD FOREIGN KEY(owner_id,job_id,source_artifact_id)
  REFERENCES birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id);
ALTER TABLE birbcrew_ts.job_episodes ADD CHECK((rollover->>'kind'='open' AND source_context_id IS NULL AND source_artifact_id IS NULL) OR
  (rollover->>'kind'<>'open' AND source_context_id IS NOT NULL AND ((rollover->>'kind'='source_captured')=(source_artifact_id IS NOT NULL))));
ALTER TABLE birbcrew_ts.coding_jobs ADD COLUMN active_episode_id uuid GENERATED ALWAYS AS ((state->>'activeEpisode')::uuid) STORED NOT NULL;
ALTER TABLE birbcrew_ts.coding_jobs ADD CONSTRAINT owned_active_coding_episode FOREIGN KEY(owner_id,job_id,active_episode_id)
  REFERENCES birbcrew_ts.job_episodes(owner_id,job_id,episode_id) DEFERRABLE INITIALLY DEFERRED;

-- The new stored generated column is populated after BEFORE-row triggers.
CREATE OR REPLACE FUNCTION birbcrew_ts.protect_job_summary_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='job_model_segments' THEN
    IF TG_OP='DELETE' THEN
      IF OLD.purpose->>'kind'='episode_summary' THEN RAISE EXCEPTION 'immutable episode summary request' USING ERRCODE='23514'; END IF;
      RETURN OLD;
    END IF;
    IF (to_jsonb(NEW)-'state'-'summary_source_id') IS DISTINCT FROM (to_jsonb(OLD)-'state'-'summary_source_id') THEN
      RAISE EXCEPTION 'immutable model request identity' USING ERRCODE='23514';
    END IF;
    IF OLD.purpose->>'kind'='episode_summary' AND OLD.state->>'kind' NOT IN ('reserved','started') AND NEW.state IS DISTINCT FROM OLD.state THEN
      RAISE EXCEPTION 'immutable summary outcome' USING ERRCODE='23514';
    END IF;
  ELSIF TG_TABLE_NAME='job_episodes' THEN
    IF (TG_OP='DELETE' OR (to_jsonb(NEW)-'source_context_id'-'source_artifact_id') IS DISTINCT FROM (to_jsonb(OLD)-'source_context_id'-'source_artifact_id')) AND EXISTS(
      SELECT 1 FROM birbcrew_ts.job_model_segments WHERE owner_id=OLD.owner_id AND job_id=OLD.job_id AND episode_id=OLD.episode_id
        AND purpose->>'kind'='episode_summary') THEN
      RAISE EXCEPTION 'immutable episode summary checkpoint and manifest' USING ERRCODE='23514';
    END IF;
  ELSIF (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) AND EXISTS(
    SELECT 1 FROM birbcrew_ts.job_model_segments WHERE summary_source_id=OLD.artifact_id) THEN
    RAISE EXCEPTION 'immutable episode summary source artifact' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION birbcrew_ts.protect_episode_context() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='coding_jobs' THEN
    IF NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.member_id IS DISTINCT FROM OLD.member_id OR
       NEW.instructions IS DISTINCT FROM OLD.instructions OR NEW.memory_snapshot IS DISTINCT FROM OLD.memory_snapshot OR NEW.profile IS DISTINCT FROM OLD.profile THEN
      RAISE EXCEPTION 'immutable coding job context snapshot' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='TRUNCATE' THEN
    IF EXISTS(SELECT 1 FROM birbcrew_ts.job_context_snapshots) THEN RAISE EXCEPTION 'immutable coding job context snapshot' USING ERRCODE='23514'; END IF;
    RETURN NULL;
  END IF;
  IF TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'immutable coding job context snapshot' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_fixed_context BEFORE UPDATE ON birbcrew_ts.coding_jobs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_episode_context();
CREATE TRIGGER job_context_snapshot BEFORE UPDATE OR DELETE ON birbcrew_ts.job_context_snapshots
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_episode_context();
CREATE TRIGGER zz_job_context_snapshot BEFORE TRUNCATE ON birbcrew_ts.job_context_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_episode_context();

CREATE FUNCTION birbcrew_ts.protect_episode_source_capture() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.rollover->>'kind'<>'open' THEN
    IF NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.episode_id IS DISTINCT FROM OLD.episode_id OR
       NEW.predecessor IS DISTINCT FROM OLD.predecessor OR NEW.checkpoint IS DISTINCT FROM OLD.checkpoint THEN
      RAISE EXCEPTION 'immutable captured episode identity and checkpoint' USING ERRCODE='23514';
    END IF;
    IF NEW.rollover->>'kind'='open' OR (NEW.rollover->>'sourceId') IS DISTINCT FROM (OLD.rollover->>'sourceId') OR
       (NEW.rollover->>'successorId') IS DISTINCT FROM (OLD.rollover->>'successorId') OR
       (NEW.rollover->>'checkpointDigest') IS DISTINCT FROM (OLD.rollover->>'checkpointDigest') OR
       (NEW.rollover->>'contextId') IS DISTINCT FROM (OLD.rollover->>'contextId') OR
       (NEW.rollover->>'sourceAfter') IS DISTINCT FROM (OLD.rollover->>'sourceAfter') OR
       (NEW.rollover->>'sourceThrough') IS DISTINCT FROM (OLD.rollover->>'sourceThrough') OR
       (NEW.rollover->'continuation') IS DISTINCT FROM (OLD.rollover->'continuation') OR
       (NEW.rollover->'pending') IS DISTINCT FROM (OLD.rollover->'pending') OR
       (NEW.rollover->>'reason') IS DISTINCT FROM (OLD.rollover->>'reason') OR
       (NEW.rollover->'previousSummary') IS DISTINCT FROM (OLD.rollover->'previousSummary') THEN
      RAISE EXCEPTION 'immutable episode source membership' USING ERRCODE='23514';
    END IF;
    IF OLD.rollover->>'kind'='source_captured' AND (NEW.rollover IS DISTINCT FROM OLD.rollover OR NEW.manifest IS DISTINCT FROM OLD.manifest) THEN
      RAISE EXCEPTION 'immutable completed episode source capture' USING ERRCODE='23514';
    END IF;
    IF NEW.manifest IS DISTINCT FROM OLD.manifest AND NEW.rollover->>'kind'<>'source_captured' THEN
      RAISE EXCEPTION 'episode manifest requires complete source capture' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_episode_source_capture BEFORE UPDATE ON birbcrew_ts.job_episodes
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_episode_source_capture();

CREATE FUNCTION birbcrew_ts.protect_completed_episode_artifact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='TRUNCATE' THEN
    IF EXISTS(SELECT 1 FROM birbcrew_ts.job_episodes WHERE source_artifact_id IS NOT NULL) THEN
      RAISE EXCEPTION 'immutable completed episode source' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
  END IF;
  IF (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) AND EXISTS(SELECT 1 FROM birbcrew_ts.job_episodes WHERE source_artifact_id=OLD.artifact_id) THEN
    RAISE EXCEPTION 'immutable completed episode source' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_captured_source_artifact BEFORE UPDATE OR DELETE ON birbcrew_ts.job_artifacts
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_completed_episode_artifact();
CREATE TRIGGER zz_job_captured_source_artifact BEFORE TRUNCATE ON birbcrew_ts.job_artifacts
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_completed_episode_artifact();
