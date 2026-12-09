-- Active capacity uses the same exact-chain projection as source history.
-- A link alone never releases a broker uncertainty hold. Runtime v1 keeps its
-- existing permission semantics; only the exact selected pending child is extra.
CREATE OR REPLACE FUNCTION birbcrew_ts.job_has_other_holding_operation(job uuid,authorized uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE selected birbcrew_ts.job_operations; parent birbcrew_ts.job_operations; operation birbcrew_ts.job_operations;
  lineage record; permitted uuid[]:='{}';
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job AND state->>'kind'='authorized'
    AND operation_id IS DISTINCT FROM authorized) THEN RETURN true; END IF;
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job AND origin_kind='owner_linked'
    AND ((state->>'kind'='completed' AND (delivered_at IS NULL OR
      NOT birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt)))
      OR (state->>'kind'='cancelled_unstarted' AND delivered_at IS NULL))) THEN RETURN true; END IF;
  IF authorized IS NOT NULL THEN
    SELECT * INTO selected FROM birbcrew_ts.job_operations WHERE job_id=job AND operation_id=authorized AND state->>'kind'='authorized';
    IF selected.backend='broker' AND selected.origin_kind='owner_linked' AND selected.linked_permission IS NOT NULL THEN
      SELECT * INTO parent FROM birbcrew_ts.job_operations WHERE operation_id=selected.parent_operation_id;
      SELECT * INTO lineage FROM birbcrew_ts.job_publication_lineage(selected.owner_id,selected.operation_id);
      IF lineage.leaf_operation_id=selected.operation_id AND parent.linked_successor_id=selected.operation_id THEN permitted:=lineage.members; END IF;
    END IF;
  END IF;
  FOR operation IN SELECT * FROM birbcrew_ts.job_operations WHERE job_id=job
    AND state->>'kind' IN ('authorized','reserved','dispatched','uncertain')
    AND NOT (backend='broker' AND kind IN ('push_commit','create_draft_pr','reply_to_pr') AND origin_kind='owner_linked') LOOP
    IF operation.operation_id=ANY(permitted) THEN CONTINUE; END IF;
    IF operation.state->>'kind'='authorized' AND operation.operation_id=authorized THEN CONTINUE; END IF;
    IF operation.backend='broker' AND operation.kind IN ('push_commit','create_draft_pr','reply_to_pr') THEN
      SELECT * INTO lineage FROM birbcrew_ts.job_publication_lineage(operation.owner_id,operation.operation_id);
      IF lineage.settled THEN CONTINUE; END IF;
    ELSIF operation.backend='runtime' AND operation.state->>'kind'='uncertain' AND operation.linked_successor_id IS NOT NULL THEN CONTINUE;
    END IF;
    RETURN true;
  END LOOP;
  RETURN false;
END $$;

-- A known failed successor does not settle its earlier unknowns. Surface that
-- retained original for an explicit owner Stop instead of acquiring a model
-- slot that physical adoption must refuse. There is no automatic third write.
CREATE FUNCTION birbcrew_ts.job_publication_failed_ancestor(owner_key text,job_key uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE original birbcrew_ts.job_operations; leaf birbcrew_ts.job_operations; lineage record;
BEGIN
  FOR original IN SELECT * FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND backend='broker'
    AND kind IN ('push_commit','create_draft_pr','reply_to_pr') AND origin_kind='native'
    AND state->>'kind'='uncertain' AND delivered_at IS NOT NULL AND linked_successor_id IS NOT NULL ORDER BY operation_id LOOP
    SELECT * INTO lineage FROM birbcrew_ts.job_publication_lineage(owner_key,original.operation_id);
    IF lineage.settled THEN CONTINUE; END IF;
    SELECT * INTO leaf FROM birbcrew_ts.job_operations WHERE operation_id=lineage.leaf_operation_id;
    IF leaf.state->>'kind'='completed' AND leaf.state#>'{result,isError}'='true'::jsonb AND leaf.delivered_at IS NOT NULL
      AND (CASE leaf.kind WHEN 'push_commit' THEN birbcrew_ts.job_commit_source_retired(leaf) ELSE birbcrew_ts.job_metadata_acknowledged(leaf) END) THEN
      RETURN original.operation_id;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_failed_ancestor(text,uuid) FROM PUBLIC;
