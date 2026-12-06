-- One projection owns exact publication chains. Its bound applies to this
-- chain, not the number of rows or completed chains in a job's history.
CREATE FUNCTION birbcrew_ts.job_publication_lineage_edge(parent birbcrew_ts.job_operations, child birbcrew_ts.job_operations)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE command birbcrew_ts.job_commands; artifact birbcrew_ts.job_artifacts; card birbcrew_ts.job_cards;
BEGIN
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=child.owner_id AND job_id=child.job_id AND command_id=child.owner_command_id;
  SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=child.owner_id AND job_id=child.job_id AND artifact_id=child.scope_artifact_id;
  SELECT * INTO card FROM birbcrew_ts.job_cards WHERE owner_id=child.owner_id AND job_id=child.job_id AND card_id::text=command.payload->>'cardId';
  RETURN COALESCE(parent.delivered_at IS NOT NULL
    AND birbcrew_ts.job_publication_consent_matches(parent,artifact,command,card)
    AND birbcrew_ts.job_publication_child_material_matches(parent,child,artifact.body,command)
    AND (parent.linked_successor_id IS NULL OR parent.linked_successor_id=child.operation_id)
    AND (child.linked_permission IS NULL OR child.linked_permission=birbcrew_ts.job_publication_expected_grant(parent,child,artifact,command))
    AND ((child.generation IS NULL AND child.state->>'kind' IN ('authorized','cancelled_unstarted'))
      OR (child.generation>parent.generation AND child.state->>'kind' IN ('dispatched','uncertain','completed')
        AND parent.linked_successor_id=child.operation_id AND child.linked_permission IS NOT NULL
        AND EXISTS(SELECT 1 FROM birbcrew_ts.job_executions execution WHERE execution.owner_id=child.owner_id AND execution.job_id=child.job_id
          AND execution.generation=child.generation AND execution.owner_operation_id=child.operation_id))),false);
END $$;

CREATE FUNCTION birbcrew_ts.job_publication_lineage(owner_key text, operation_key uuid)
RETURNS TABLE(root_operation_id uuid, leaf_operation_id uuid, members uuid[], settled boolean)
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE selected birbcrew_ts.job_operations; parent birbcrew_ts.job_operations; child birbcrew_ts.job_operations;
  seen uuid[]:='{}'; path uuid[]:='{}'; selected_job uuid; selected_kind text;
BEGIN
  SELECT * INTO selected FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND operation_id=operation_key;
  IF NOT COALESCE(selected.backend='broker' AND selected.kind IN ('push_commit','create_draft_pr','reply_to_pr'),false) THEN
    RAISE EXCEPTION 'publication lineage requires its exact journal operation' USING ERRCODE='23514';
  END IF;
  selected_job:=selected.job_id; selected_kind:=selected.kind;
  LOOP
    IF selected.operation_id=ANY(seen) OR cardinality(seen)>=4096 THEN
      RAISE EXCEPTION 'publication lineage is cyclic or exceeds its chain bound' USING ERRCODE='23514';
    END IF;
    seen:=array_append(seen,selected.operation_id);
    EXIT WHEN selected.origin_kind='native';
    SELECT * INTO parent FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=selected_job AND operation_id=selected.parent_operation_id;
    IF NOT COALESCE(parent.kind=selected_kind AND birbcrew_ts.job_publication_lineage_edge(parent,selected),false) THEN
      RAISE EXCEPTION 'publication lineage has an invalid owner consent edge' USING ERRCODE='23514';
    END IF;
    selected:=parent;
  END LOOP;
  root_operation_id:=selected.operation_id;
  LOOP
    IF selected.operation_id=ANY(path) OR cardinality(path)>=4096 THEN
      RAISE EXCEPTION 'publication lineage is cyclic or exceeds its chain bound' USING ERRCODE='23514';
    END IF;
    path:=array_append(path,selected.operation_id);
    SELECT * INTO child FROM birbcrew_ts.job_operations WHERE parent_operation_id=selected.operation_id;
    EXIT WHEN NOT FOUND;
    IF NOT COALESCE(child.owner_id=owner_key AND child.job_id=selected_job AND child.kind=selected_kind
      AND birbcrew_ts.job_publication_lineage_edge(selected,child),false) THEN
      RAISE EXCEPTION 'publication lineage has an invalid owner consent edge' USING ERRCODE='23514';
    END IF;
    selected:=child;
  END LOOP;
  leaf_operation_id:=selected.operation_id; members:=path;
  settled:=COALESCE(selected.state->>'kind'='completed' AND selected.state#>'{result,isError}'='false'::jsonb
    AND CASE selected.kind WHEN 'push_commit' THEN birbcrew_ts.job_commit_source_retired(selected)
      AND birbcrew_ts.job_confirmed_push_facts(selected) IS NOT NULL
      ELSE birbcrew_ts.job_metadata_acknowledged(selected) END,false);
  RETURN NEXT;
END $$;

-- Owner-linked mutations are ordered by their actual applied consent event.
-- They never acquire a fabricated native tool call or tool-open event.
CREATE FUNCTION birbcrew_ts.job_publication_mutation_opening(operation birbcrew_ts.job_operations) RETURNS bigint
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE opening bigint; parent birbcrew_ts.job_operations; command birbcrew_ts.job_commands;
BEGIN
  IF operation.origin_kind='native' THEN
    SELECT min(sequence) INTO opening FROM birbcrew_ts.job_events WHERE owner_id=operation.owner_id AND job_id=operation.job_id
      AND event#>>'{payload,kind}'='tool' AND event#>>'{payload,phase}'='open' AND event#>>'{payload,operationId}'=operation.operation_id::text;
    RETURN opening;
  END IF;
  SELECT * INTO parent FROM birbcrew_ts.job_operations WHERE operation_id=operation.parent_operation_id;
  IF NOT birbcrew_ts.job_publication_lineage_edge(parent,operation) THEN
    RAISE EXCEPTION 'publication mutation requires its applied owner consent event' USING ERRCODE='23514';
  END IF;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND command_id=operation.owner_command_id;
  RETURN (command.receipt#>>'{outcome,eventSequence}')::bigint;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_lineage_edge(birbcrew_ts.job_operations,birbcrew_ts.job_operations),
  birbcrew_ts.job_publication_lineage(text,uuid),birbcrew_ts.job_publication_mutation_opening(birbcrew_ts.job_operations) FROM PUBLIC;
