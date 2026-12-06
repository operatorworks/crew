-- Pure review material, not publication or start permission. Its callers must
-- independently validate the retained original and the owner/source authority.
CREATE FUNCTION birbcrew_ts.job_publication_renewal_projection(prepared jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE kind text; recipe_kind text; keys text[]; workflow jsonb;
BEGIN
  kind:=prepared->>'kind';
  keys:=ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe','source'];
  IF kind='push_commit' AND prepared->'version'='3'::jsonb THEN
    recipe_kind:='push'; keys:=keys||ARRAY['workflow'];
  ELSIF kind='create_draft_pr' AND prepared->'version'='4'::jsonb THEN
    recipe_kind:='publication_draft'; keys:=keys||ARRAY['observation'];
  ELSIF kind='reply_to_pr' AND prepared->'version'='4'::jsonb THEN
    recipe_kind:='publication_reply'; keys:=keys||ARRAY['observation','registration'];
  ELSE RETURN NULL;
  END IF;
  IF NOT COALESCE(birbcrew_ts.job_read_keys(prepared,keys) AND prepared->>'backend'='broker'
    AND prepared->'recipe'->>'kind'=recipe_kind AND jsonb_typeof(prepared#>'{recipe,plan}')='object'
    AND birbcrew_ts.job_read_uuid(prepared#>'{recipe,plan,operationId}'),false) THEN RETURN NULL; END IF;
  IF kind='push_commit' THEN
    workflow:=prepared->'workflow';
    IF workflow->>'kind'='approved' AND birbcrew_ts.job_read_keys(workflow,ARRAY['kind','scope','grantId','commandId','receiptDigest'])
      AND workflow->'scope'->'requiresApproval'='true'::jsonb THEN
      prepared:=jsonb_set(prepared,'{workflow}',jsonb_build_object('kind','new_owner_workflow_approval','scope',workflow->'scope'));
    ELSIF NOT COALESCE(workflow->>'kind'='unchanged' AND birbcrew_ts.job_read_keys(workflow,ARRAY['kind','scope'])
      AND workflow->'scope'->'requiresApproval'='false'::jsonb,false) THEN RETURN NULL;
    END IF;
  END IF;
  RETURN prepared;
END $$;

CREATE FUNCTION birbcrew_ts.job_publication_renewal_material(prepared jsonb, child_operation uuid) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE material jsonb;
BEGIN
  material:=birbcrew_ts.job_publication_renewal_projection(prepared);
  IF material IS NULL OR prepared#>>'{recipe,plan,operationId}'=child_operation::text THEN RETURN NULL; END IF;
  RETURN jsonb_set(material,'{recipe,plan,operationId}',to_jsonb(child_operation));
END $$;

CREATE FUNCTION birbcrew_ts.job_publication_renewal_anchor(prepared jsonb) RETURNS text LANGUAGE sql IMMUTABLE STRICT
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(jsonb_set(
    birbcrew_ts.job_publication_renewal_projection(prepared),'{recipe,plan,operationId}',
    '{"kind":"new_publication_identity"}'::jsonb)))
$$;

REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_renewal_projection(jsonb),
  birbcrew_ts.job_publication_renewal_material(jsonb,uuid),birbcrew_ts.job_publication_renewal_anchor(jsonb) FROM PUBLIC;
