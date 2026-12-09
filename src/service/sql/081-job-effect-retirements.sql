-- Historical runtime acknowledgments remain byte-for-byte values. Versioned
-- completions may instead retain a backend-specific retirement of that result.
ALTER TABLE birbcrew_ts.job_operations ADD COLUMN effect_result_receipt jsonb;
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_one_result_acknowledgment
  CHECK (runtime_result_receipt IS NULL OR effect_result_receipt IS NULL);
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_effect_result_acknowledgment CHECK (effect_result_receipt IS NULL OR COALESCE(
  octet_length(effect_result_receipt::text)<=1048576 AND state->>'kind'='completed' AND state->'version'='2'::jsonb
  AND effect_result_receipt->'version'='2'::jsonb AND effect_result_receipt->'target'=state->'target'
  AND effect_result_receipt->>'resultDigest' ~ '^[a-f0-9]{64}$' AND effect_result_receipt->>'completionDigest' ~ '^[a-f0-9]{64}$'
  AND effect_result_receipt->'retired'->>'backend'=backend
  AND effect_result_receipt->'retired'->'receipt'->>'jobId'=job_id::text
  AND effect_result_receipt->'retired'->'receipt'->>'generation'=generation::text
  AND effect_result_receipt->'retired'->'receipt'->>'operationId'=operation_id::text
  AND effect_result_receipt->'retired'->'receipt'->>'attemptId'=attempt_id::text
  AND effect_result_receipt->'retired'->'receipt'->'phase'->>'kind'='retired'
  AND CASE backend
    WHEN 'runtime' THEN
      effect_result_receipt->'retired'->'receipt'->>'inputDigest'=input_digest
      AND effect_result_receipt->'retired'->'receipt'->>'toolKind'=kind
      AND effect_result_receipt->'retired'->'receipt'->>'containerName'='crew-attempt-' || attempt_id::text
      AND effect_result_receipt->'retired'->'receipt'->'phase'->>'resultDigest'=effect_result_receipt->>'resultDigest'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->'exit'=state->'evidence'->'exit'
    WHEN 'broker' THEN
      ((effect_result_receipt->'retired'->'receipt') - ARRAY['phase','prepared'])=state->'target'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->>'resultDigest'=effect_result_receipt->>'resultDigest'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->>'evidenceDigest' ~ '^[a-f0-9]{64}$'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->'handle'=state->'evidence'->'handle'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->'start'=state->'evidence'->'start'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->'death'=state->'evidence'->'death'
    WHEN 'allocator' THEN
      effect_result_receipt->'retired'->'receipt'->>'candidateId'=state->'evidence'->'receipt'->>'candidateId'
      AND effect_result_receipt->'retired'->'receipt'->>'requestDigest'=state->'evidence'->'receipt'->>'requestDigest'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->>'receiptDigest' ~ '^[a-f0-9]{64}$'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->'settlement'=state->'evidence'->'settlement'
      AND effect_result_receipt->'retired'->'receipt'->'actor'=state->'evidence'->'settlement'->'actor'
    ELSE false END,false));

CREATE OR REPLACE FUNCTION birbcrew_ts.protect_job_result_acknowledgment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.runtime_result_receipt IS NOT NULL AND NEW.runtime_result_receipt IS DISTINCT FROM OLD.runtime_result_receipt)
    OR (OLD.effect_result_receipt IS NOT NULL AND NEW.effect_result_receipt IS DISTINCT FROM OLD.effect_result_receipt) THEN
    RAISE EXCEPTION 'immutable result acknowledgment' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION birbcrew_ts.job_result_acknowledged(legacy jsonb, current_receipt jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT legacy IS NOT NULL OR current_receipt IS NOT NULL $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_has_other_holding_operation(job uuid, authorized uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job
   AND ((state->>'kind'='authorized' AND (authorized IS NULL OR operation_id<>authorized))
     OR (state->>'kind' IN ('reserved','dispatched','uncertain') AND linked_successor_id IS NULL)
     OR (origin_kind='owner_linked' AND ((state->>'kind'='completed' AND (delivered_at IS NULL OR
       NOT birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt)))
       OR (state->>'kind'='cancelled_unstarted' AND delivered_at IS NULL)))))
$$;
