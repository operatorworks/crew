ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT job_model_segments_state_check;
ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT job_model_segments_state_check CHECK(
  COALESCE(state->>'kind' IN ('reserved','started','completed','rejected','input_rejected','abandoned'),false));
DROP INDEX birbcrew_ts.job_rejected_model_input;
CREATE INDEX job_rejected_model_input ON birbcrew_ts.job_model_segments(owner_id,job_id,episode_id,input_digest)
  WHERE state->>'kind' IN ('rejected','input_rejected');
