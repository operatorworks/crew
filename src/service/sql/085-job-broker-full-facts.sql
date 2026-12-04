-- V2 broker recovery evidence can retain the complete bounded worker facts.
-- Historical container and broker observations keep their original bodies.
ALTER TABLE birbcrew_ts.job_recovery_results DROP CONSTRAINT job_recovery_results_observation_check;
ALTER TABLE birbcrew_ts.job_recovery_results ADD CONSTRAINT job_recovery_results_observation_check
  CHECK(octet_length(observation::text)<=33554432);
