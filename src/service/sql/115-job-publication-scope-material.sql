-- Immutable material equality only. This is not current preview authority,
-- applied consent, a Root grant or an independent physical start permission.
CREATE FUNCTION birbcrew_ts.job_publication_renewal_scope_matches(original birbcrew_ts.job_operations, value jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE prepared jsonb:=original.prepared_json::jsonb; source jsonb:=value->'source'; closed jsonb:=value->'closed'; root jsonb:=value->'root';
  window_data jsonb:=original.push_readback; target jsonb; expected_readers jsonb:='[]'; probe jsonb; selected jsonb; material jsonb;
  child_operation uuid; child_attempt uuid;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['kind','version','backend','ownerId','jobId','predecessorOperationId','operationKind','child',
      'inputDigest','cleanupDigest','source','closed','root','workflow','warning'])
    AND value->>'kind'='linked_operation_scope' AND value->'version'='2'::jsonb AND value->>'backend'='broker'
    AND value->>'ownerId'=original.owner_id AND value->>'jobId'=original.job_id::text AND value->>'predecessorOperationId'=original.operation_id::text
    AND value->>'operationKind'=original.kind AND original.backend='broker' AND original.generation IS NOT NULL
    AND original.state->>'kind'='uncertain' AND window_data->'closure'<>'null'::jsonb AND window_data->'verified'='null'::jsonb
    AND value->>'inputDigest'=original.input_digest
    AND value->>'warning'='The earlier effect may already have happened. This separate operation may duplicate it.'
    AND birbcrew_ts.job_read_keys(value->'child',ARRAY['operationId','attemptId'])
    AND birbcrew_ts.job_read_uuid(value#>'{child,operationId}') AND birbcrew_ts.job_read_uuid(value#>'{child,attemptId}')
    AND birbcrew_ts.job_read_digest(value->'cleanupDigest')
    AND birbcrew_ts.job_read_keys(source,ARRAY['originalPreparedDigest','sourceDigest','semanticMaterialDigest','contentAnchor','bindingRevision','authorizationDigest','workspaceLeaseDigest'])
    AND birbcrew_ts.job_read_keys(closed,ARRAY['version','original','originalEvidenceDigest','readbackRevision','readbackDigest','readEpoch','installationReadEpoch','closure','cleanupDigest','readers'])
    AND birbcrew_ts.job_read_keys(root,ARRAY['version','identity','original','originalEvidenceDigest','closureDigest','readerClosureDigest','workspaceLeaseDigest','noWritersDigest'])
    AND birbcrew_ts.job_read_keys(root->'identity',ARRAY['installationId','instanceId','policyDigest'])
    AND octet_length(birbcrew_ts.job_preparation_canonical(value))<=65536 AND octet_length(value::text)<=65536,false) THEN RETURN false; END IF;
  child_operation:=(value#>>'{child,operationId}')::uuid; child_attempt:=(value#>>'{child,attemptId}')::uuid;
  IF child_operation=child_attempt OR child_operation IN (original.operation_id,original.attempt_id)
    OR child_attempt IN (original.operation_id,original.attempt_id)
    OR value->'child'<>jsonb_build_object('operationId',child_operation,'attemptId',child_attempt) THEN RETURN false; END IF;
  material:=birbcrew_ts.job_publication_renewal_material(prepared,child_operation);
  target:=birbcrew_ts.job_read_original_target(original);
  IF NOT COALESCE(material IS NOT NULL AND source=jsonb_build_object(
    'originalPreparedDigest',original.prepared_digest,'sourceDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(prepared->'source')),
    'semanticMaterialDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(material)),
    'contentAnchor',birbcrew_ts.job_publication_renewal_anchor(prepared),'bindingRevision',prepared->'bindingRevision',
    'authorizationDigest',prepared->'authorizationDigest','workspaceLeaseDigest',prepared->'workspaceLeaseDigest')
    AND closed->'version'='1'::jsonb AND closed->'original'=target
    AND closed->>'originalEvidenceDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(window_data->'original'))
    AND closed->'readbackRevision'=window_data->'revision'
    AND closed->>'readbackDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(window_data))
    AND closed->'readEpoch'=window_data->'readEpoch' AND closed->'installationReadEpoch'=window_data->'installationReadEpoch'
    AND closed->'closure'=window_data->'closure' AND closed->'cleanupDigest'=value->'cleanupDigest'
    AND root->'version'='1'::jsonb AND root->'original'=target AND root->'originalEvidenceDigest'=closed->'originalEvidenceDigest'
    AND root->>'closureDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(closed))
    AND root->'workspaceLeaseDigest'=prepared->'workspaceLeaseDigest'
    AND root#>'{identity,installationId}'=window_data#>'{original,start,installationId}'
    AND root#>'{identity,instanceId}'=window_data#>'{original,start,instanceId}'
    AND birbcrew_ts.job_read_digest(root#>'{identity,policyDigest}') AND birbcrew_ts.job_read_digest(root->'readerClosureDigest')
    AND birbcrew_ts.job_read_digest(root->'noWritersDigest'),false) THEN RETURN false; END IF;
  FOR probe IN SELECT item FROM jsonb_array_elements(window_data->'probes') item LOOP
    selected:=jsonb_build_object('original',target,'probeId',probe->'permission'->'probeId',
      'permissionDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(probe->'permission')));
    IF probe->>'kind'='revoked' THEN
      expected_readers:=expected_readers||jsonb_build_array(jsonb_build_object('kind','revoked','target',selected));
    ELSIF probe->>'kind'='settled' THEN
      expected_readers:=expected_readers||jsonb_build_array(jsonb_build_object('kind','terminal','target',selected,
        'terminalDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(probe->'terminal'))));
    ELSE RETURN false; END IF;
  END LOOP;
  IF closed->'readers' IS DISTINCT FROM expected_readers THEN RETURN false; END IF;
  IF original.kind='push_commit' AND prepared->'workflow'->>'kind'='approved' THEN
    RETURN COALESCE(value->'workflow'=jsonb_build_object('kind','approval_required','scope',prepared->'workflow'->'scope'),false);
  END IF;
  RETURN value->'workflow'='{"kind":"not_required"}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_renewal_scope_matches(birbcrew_ts.job_operations,jsonb) FROM PUBLIC;
