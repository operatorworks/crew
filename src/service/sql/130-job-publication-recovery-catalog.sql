-- New explicit owner operations use the completed publication recovery path.
-- Historical preparations retain their original descriptor and never acquire
-- fresh consent eligibility through a catalog migration.
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER recovery_write_barrier;
UPDATE birbcrew_ts.job_operation_catalog SET descriptor=jsonb_set(descriptor,'{ownerLinkedRecovery}','"same_scope"')
  WHERE kind IN ('push_commit','create_draft_pr','reply_to_pr');
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed;
