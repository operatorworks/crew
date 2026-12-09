ALTER TABLE birbcrew_ts.job_operations ADD COLUMN runtime_result_receipt jsonb;
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_result_acknowledgment CHECK (runtime_result_receipt IS NULL OR COALESCE(
  octet_length(runtime_result_receipt::text)<=262144 AND state->>'kind'='completed'
  AND runtime_result_receipt->>'jobId'=job_id::text AND runtime_result_receipt->>'generation'=generation::text
  AND runtime_result_receipt->>'operationId'=operation_id::text AND runtime_result_receipt->>'attemptId'=attempt_id::text
  AND runtime_result_receipt->>'inputDigest'=input_digest AND runtime_result_receipt->>'toolKind'=kind
  AND runtime_result_receipt->>'containerName'='crew-attempt-' || attempt_id::text
  AND runtime_result_receipt->'phase'->>'kind'='retired' AND runtime_result_receipt->'phase'->>'resultDigest' ~ '^[a-f0-9]{64}$'
  AND runtime_result_receipt->'phase'->'exit'=state->'exit',false));
CREATE FUNCTION birbcrew_ts.protect_job_result_acknowledgment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.runtime_result_receipt IS NOT NULL AND NEW.runtime_result_receipt IS DISTINCT FROM OLD.runtime_result_receipt THEN
    RAISE EXCEPTION 'immutable result acknowledgment' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_result_acknowledgment BEFORE UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_result_acknowledgment();
