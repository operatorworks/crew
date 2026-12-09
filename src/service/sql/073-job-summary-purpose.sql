ALTER TABLE birbcrew_ts.job_model_segments ADD COLUMN purpose jsonb NOT NULL DEFAULT '{"kind":"coding"}'::jsonb;
ALTER TABLE birbcrew_ts.job_model_segments ADD COLUMN summary_source_id uuid GENERATED ALWAYS AS (
  CASE WHEN purpose->>'kind'='episode_summary' THEN (purpose#>>'{request,sourceId}')::uuid END) STORED;
ALTER TABLE birbcrew_ts.job_model_segments ADD FOREIGN KEY(owner_id,job_id,summary_source_id)
  REFERENCES birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id);
ALTER TABLE birbcrew_ts.job_model_segments ADD CHECK(COALESCE(
  (purpose='{"kind":"coding"}'::jsonb AND state->>'kind' NOT IN ('summary_completed','summary_rejected')) OR
  (purpose->>'kind'='episode_summary' AND summary_source_id IS NOT NULL AND state->>'kind' NOT IN ('completed','rejected')), false));
ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT job_model_segments_state_check;
ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT job_model_segments_state_check CHECK(COALESCE(
  state->>'kind' IN ('reserved','started','completed','rejected','input_rejected','summary_completed','summary_rejected','abandoned'),false));
CREATE UNIQUE INDEX one_summary_request_per_episode ON birbcrew_ts.job_model_segments(owner_id,job_id,episode_id)
  WHERE purpose->>'kind'='episode_summary';

CREATE FUNCTION birbcrew_ts.protect_job_summary_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='job_model_segments' THEN
    IF TG_OP='DELETE' THEN
      IF OLD.purpose->>'kind'='episode_summary' THEN RAISE EXCEPTION 'immutable episode summary request' USING ERRCODE='23514'; END IF;
      RETURN OLD;
    END IF;
    -- Stored generated columns are computed after BEFORE-row triggers. Bind
    -- their source purpose; comparing NEW.summary_source_id here sees null.
    IF (to_jsonb(NEW)-'state'-'summary_source_id') IS DISTINCT FROM (to_jsonb(OLD)-'state'-'summary_source_id') THEN
      RAISE EXCEPTION 'immutable model request identity' USING ERRCODE='23514';
    END IF;
  ELSIF TG_TABLE_NAME='job_episodes' THEN
    IF (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) AND EXISTS(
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
CREATE TRIGGER job_summary_model BEFORE UPDATE OR DELETE ON birbcrew_ts.job_model_segments
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_summary_source();
CREATE TRIGGER job_summary_episode BEFORE UPDATE OR DELETE ON birbcrew_ts.job_episodes
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_summary_source();
CREATE TRIGGER job_summary_artifact BEFORE UPDATE OR DELETE ON birbcrew_ts.job_artifacts
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_summary_source();

CREATE FUNCTION birbcrew_ts.protect_job_summary_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_model_segments WHERE purpose->>'kind'='episode_summary') THEN
    RAISE EXCEPTION 'immutable episode summary source' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER zz_job_summary_truncate BEFORE TRUNCATE ON birbcrew_ts.job_model_segments
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_job_summary_truncate();
CREATE TRIGGER zz_job_summary_truncate BEFORE TRUNCATE ON birbcrew_ts.job_episodes
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_job_summary_truncate();
CREATE TRIGGER zz_job_summary_truncate BEFORE TRUNCATE ON birbcrew_ts.job_artifacts
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_job_summary_truncate();
