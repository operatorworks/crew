-- Preserve legacy cleanup bodies; new preparations bind the complete physical
-- backend set and its shared adoption before logical authority can quiesce.
CREATE OR REPLACE FUNCTION birbcrew_ts.recovery_cleanup_prepared(job uuid, execution_generation bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_executions e JOIN birbcrew_ts.job_artifacts a
    ON a.owner_id=e.owner_id AND a.job_id=e.job_id AND a.artifact_id::text=e.state->'cleanup'->>'attemptsArtifactId'
    WHERE e.job_id=job AND e.generation=execution_generation AND e.state->>'kind' IN ('releasing','released')
      AND e.state->'cleanup'->>'ownerId'=e.owner_id AND e.state->'cleanup'->>'jobId'=e.job_id::text
      AND e.state->'cleanup'->>'generation'=e.generation::text AND e.state->'cleanup'->>'workerId'=e.worker_id::text
      AND e.state->'cleanup'->'termination'=e.state->'termination'
      AND a.body->>'ownerId'=e.owner_id AND a.body->>'jobId'=e.job_id::text
      AND a.body->>'generation'=e.generation::text AND a.body->>'workerId'=e.worker_id::text
      AND a.body->>'installationId'=e.state->'cleanup'->>'installationId'
      AND (a.body->>'kind'='recovery_cleanup_attempts' OR (
        a.body->>'kind'='recovery_cleanup_effects' AND a.body->'version'='2'::jsonb
        AND a.body->'effects'->>'kind' IN ('terminated','quiesced')
        AND a.body->'effects'->'coverage'->'scope'=jsonb_build_object('jobId',e.job_id,'generation',e.generation)
        AND a.body->'effects'->'coverage'->'identity'->>'installationId'=a.body->>'installationId'
        AND EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.body->'effects'->'coverage'->'runtime'->'registry'->'jobs')='array' THEN a.body->'effects'->'coverage'->'runtime'->'registry'->'jobs' ELSE '[]'::jsonb END) j
          WHERE j->>'jobId'=e.job_id::text AND j->'generation'=to_jsonb(e.generation) AND j->>'adoptionId'=e.adoption_id::text AND j->>'phase' IN ('quiescing','quiesced'))
        AND EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.body->'effects'->'coverage'->'broker'->'registry'->'jobs')='array' THEN a.body->'effects'->'coverage'->'broker'->'registry'->'jobs' ELSE '[]'::jsonb END) j
          WHERE j->>'jobId'=e.job_id::text AND j->'generation'=to_jsonb(e.generation) AND j->>'adoptionId'=e.adoption_id::text AND j->>'phase' IN ('quiescing','quiesced'))
        AND a.body->'effects'->'coverage'->'allocator'->'registry'->'authority'=jsonb_build_object('jobId',e.job_id,'generation',e.generation,'adoptionId',e.adoption_id,'phase','quiesced')
      )))
$$;

CREATE INDEX job_effect_cleanup_artifacts ON birbcrew_ts.job_artifacts(owner_id,job_id)
  WHERE body->>'kind'='recovery_cleanup_effects';
CREATE OR REPLACE FUNCTION birbcrew_ts.job_tool_termination_observed(stream_owner text,stream_job uuid,stream_operation uuid,
  stream_attempt uuid,stream_generation bigint,stream_digest text) RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH observations AS (
    SELECT r.observation AS body FROM birbcrew_ts.job_recovery_results r
      WHERE r.owner_id=stream_owner AND r.job_id=stream_job AND r.operation_id=stream_operation
    UNION ALL
    SELECT entries.item FROM birbcrew_ts.job_artifacts a CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN a.body->>'kind'='recovery_cleanup_attempts' AND jsonb_typeof(a.body->'attempts')='array' THEN a.body->'attempts'
        WHEN a.body->>'kind'='recovery_cleanup_effects' AND jsonb_typeof(a.body->'effects'->'coverage'->'runtime'->'registry'->'attempts')='array'
          THEN a.body->'effects'->'coverage'->'runtime'->'registry'->'attempts' ELSE '[]'::jsonb END) AS entries(item)
      WHERE a.owner_id=stream_owner AND a.job_id=stream_job AND a.body->>'kind' IN ('recovery_cleanup_attempts','recovery_cleanup_effects')
  ) SELECT EXISTS(SELECT 1 FROM observations WHERE body->>'jobId'=stream_job::text AND body->>'operationId'=stream_operation::text
    AND body->>'attemptId'=stream_attempt::text AND body->'generation'=to_jsonb(stream_generation) AND body->>'inputDigest'=stream_digest
    AND ((body->'phase'->>'kind' IN ('completed','retired') AND body->'phase'->'exit'->'noDescendants'='true'::jsonb)
      OR (body->'phase'->>'kind'='uncertain' AND body->'phase'->'termination'->'noDescendants'='true'::jsonb)))
$$;
CREATE OR REPLACE FUNCTION birbcrew_ts.protect_recovery_artifact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.body->>'kind' IN ('linked_operation_scope','recovery_cleanup_attempts','recovery_cleanup_effects','linked_operation_outcome') AND (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'immutable recovery artifact' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
