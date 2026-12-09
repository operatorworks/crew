-- Historical projection only. A full successful ACK closes this exact chain;
-- ancestors remain unknown. No artifact or alternate settlement ledger exists.
CREATE FUNCTION birbcrew_ts.inspect_job_publication_chain(target jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE original birbcrew_ts.job_operations; leaf birbcrew_ts.job_operations; ancestor birbcrew_ts.job_operations;
  successor birbcrew_ts.job_operations; lineage record; selected uuid; ancestors jsonb:='[]'; identity jsonb;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_uuid(target->'operationId'),false) THEN
    RAISE EXCEPTION 'publication chain target is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO original FROM birbcrew_ts.job_operations WHERE operation_id::text=target->>'operationId';
  IF NOT COALESCE(target=birbcrew_ts.job_read_original_target(original) AND original.state->>'kind'='uncertain'
    AND original.delivered_at IS NOT NULL AND original.linked_successor_id IS NOT NULL,false) THEN
    RAISE EXCEPTION 'publication chain requires its exact retained unknown' USING ERRCODE='55000';
  END IF;
  SELECT * INTO lineage FROM birbcrew_ts.job_publication_lineage(original.owner_id,original.operation_id);
  IF NOT lineage.settled OR cardinality(lineage.members)<2 THEN
    RAISE EXCEPTION 'publication chain has no full successful leaf acknowledgment' USING ERRCODE='55000';
  END IF;
  SELECT * INTO leaf FROM birbcrew_ts.job_operations WHERE operation_id=lineage.leaf_operation_id;
  IF leaf.effect_result_receipt IS NULL OR leaf.runtime_result_receipt IS NOT NULL THEN
    RAISE EXCEPTION 'publication chain leaf lacks its full broker acknowledgment' USING ERRCODE='55000';
  END IF;
  FOREACH selected IN ARRAY lineage.members LOOP
    EXIT WHEN selected=leaf.operation_id;
    SELECT * INTO ancestor FROM birbcrew_ts.job_operations WHERE operation_id=selected;
    SELECT * INTO successor FROM birbcrew_ts.job_operations WHERE parent_operation_id=selected;
    IF NOT COALESCE(ancestor.state->>'kind'='uncertain' AND ancestor.delivered_at IS NOT NULL
      AND ancestor.linked_successor_id=successor.operation_id AND successor.linked_permission->>'kind'='publication_recovery_grant',false) THEN
      RAISE EXCEPTION 'closed publication chain has an incomplete ancestor grant' USING ERRCODE='55000';
    END IF;
    IF identity IS NULL THEN identity:=successor.linked_permission->'identity'; END IF;
    IF successor.linked_permission->'identity' IS DISTINCT FROM identity THEN
      RAISE EXCEPTION 'closed publication chain crosses Root identities' USING ERRCODE='55000';
    END IF;
    ancestors:=ancestors||jsonb_build_array(jsonb_build_object('target',birbcrew_ts.job_read_original_target(ancestor),
      'grantDigest',successor.linked_permission->'grantDigest'));
  END LOOP;
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.recovery_control control WHERE control.singleton AND control.phase='active'
    AND control.installation_id::text=identity->>'installationId' AND control.instance_id::text=identity->>'instanceId') THEN
    RAISE EXCEPTION 'closed publication chain belongs to another Root installation' USING ERRCODE='55000';
  END IF;
  RETURN jsonb_build_object('version',1,'identity',identity,'selected',target,'ancestors',ancestors,
    'leaf',birbcrew_ts.job_read_original_target(leaf),'completionDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(leaf.state)),
    'acknowledgmentDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(leaf.effect_result_receipt)));
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_publication_chain(jsonb) FROM PUBLIC;
