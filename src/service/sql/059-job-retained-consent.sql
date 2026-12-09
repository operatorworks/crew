-- Delivery permission preserves the unknown outcome. It grants no capacity,
-- successor generation, model request, or first-dispatch permission.
CREATE FUNCTION birbcrew_ts.repository_retained_for_owner(job uuid, execution_generation bigint) RETURNS boolean
LANGUAGE sql STABLE AS $$
 SELECT birbcrew_ts.repository_stopped_for_owner(job,execution_generation) OR EXISTS(
   SELECT 1 FROM birbcrew_ts.job_operations child
   JOIN birbcrew_ts.job_operations parent ON parent.owner_id=child.owner_id AND parent.job_id=child.job_id AND parent.operation_id=child.parent_operation_id
   JOIN birbcrew_ts.job_commands command ON command.owner_id=child.owner_id AND command.job_id=child.job_id AND command.command_id=child.owner_command_id
   JOIN birbcrew_ts.job_recovery_cleanups c ON c.owner_id=child.owner_id AND c.job_id=child.job_id AND c.record->>'cleanupDigest'=child.cleanup_digest
   JOIN birbcrew_ts.job_executions e ON e.owner_id=c.owner_id AND e.job_id=c.job_id AND e.generation=c.generation AND e.worker_id=c.worker_id AND e.state->'cleanup'=c.record
   WHERE parent.job_id=job AND parent.generation=execution_generation AND parent.state->>'kind'='uncertain'
     AND child.origin_kind='owner_linked' AND command.receipt->'outcome'->>'kind'='applied'
     AND command.payload->>'kind'='resolveRecovery' AND command.payload->>'disposition'='authorize_linked_operation'
     AND command.payload->>'operationId'=parent.operation_id::text
     AND command.payload->>'scopeArtifactId'=child.scope_artifact_id::text AND command.payload->>'scopeDigest'=child.scope_digest
     AND command.payload->'acknowledgePossibleDuplication'='true'::jsonb
     AND c.generation>=parent.generation AND e.state->>'kind'='released')
$$;
