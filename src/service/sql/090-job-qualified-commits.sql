ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER recovery_write_barrier;
INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES ('commit_candidate',
'{"version":1,"name":"commit_candidate","backend":"broker","capability":"local_commit","reconciliation":"broker_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"ad44e52ca738a2f8089f9d98dfb0ed35bed6c8bff7d5625fe11a85678ecc5d62"}'::jsonb);
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed;

CREATE FUNCTION birbcrew_ts.job_commit_source_retired(operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(operation.state->>'kind'='completed' AND operation.state->'version'='2'::jsonb
    AND operation.backend IN ('broker','runtime') AND operation.physical_start_protocol='sql_nonce_v1' AND operation.physical_start_nonce IS NOT NULL
    AND operation.delivered_at IS NOT NULL AND operation.runtime_result_receipt IS NULL AND operation.effect_result_receipt IS NOT NULL
    AND operation.state->'evidence'->'start'=birbcrew_ts.job_physical_start_receipt(operation)
    AND operation.effect_result_receipt->'target'=operation.state->'target'
    AND operation.effect_result_receipt->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.state))
    AND operation.effect_result_receipt->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.state->'result'))
    AND operation.effect_result_receipt->'retired'->'receipt'->'phase'->'start'=operation.state->'evidence'->'start'
    AND operation.effect_result_receipt->'retired'->'receipt'->'phase'->>'kind'='retired'
    AND operation.effect_result_receipt->'retired'->'receipt'->'phase'->>'resultDigest'=operation.effect_result_receipt->>'resultDigest',false)
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_commit_source_retired(birbcrew_ts.job_operations) FROM PUBLIC;

CREATE FUNCTION birbcrew_ts.require_commit_parent(operation birbcrew_ts.job_operations,parent jsonb,original_fetch jsonb,
  binding_revision jsonb,authorization_digest jsonb) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE previous birbcrew_ts.job_operations;
BEGIN
  SELECT * INTO previous FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND operation_id::text=parent->'producer'->>'operationId';
  IF NOT COALESCE(birbcrew_ts.job_commit_source_retired(previous) AND previous.generation<=operation.generation AND previous.state->'result'->'isError'='false'::jsonb
    AND parent=jsonb_build_object('version',1,'kind',CASE previous.kind WHEN 'fetch_repository' THEN 'fetch' WHEN 'commit_candidate' THEN 'commit' END,
      'producer',previous.state->'target','completionDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(previous.state)),
      'retirementDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(previous.effect_result_receipt)),
      'commit',previous.state->'evidence'->'worker'->'facts'->'commit')
    AND previous.prepared_json::jsonb->'bindingRevision'=binding_revision AND previous.prepared_json::jsonb->'authorizationDigest'=authorization_digest
    AND ((previous.kind='fetch_repository' AND previous.state=original_fetch AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations other
        WHERE other.owner_id=operation.owner_id AND other.job_id=operation.job_id AND other.kind='commit_candidate' AND other.operation_id<>operation.operation_id
          AND other.prepared_json::jsonb->'bindingRevision'=binding_revision AND other.state->>'kind'<>'cancelled'))
      OR (previous.kind='commit_candidate' AND previous.prepared_json::jsonb->'version'='2'::jsonb AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations other
        WHERE other.owner_id=operation.owner_id AND other.job_id=operation.job_id AND other.kind='commit_candidate' AND other.operation_id<>operation.operation_id
          AND other.prepared_json::jsonb->'bindingRevision'=binding_revision AND other.state->>'kind'<>'cancelled'
          AND other.prepared_json::jsonb->'parent'->'commit'=parent->'commit'))),false) THEN
    RAISE EXCEPTION 'commit requires the unique retired broker head' USING ERRCODE='23514';
  END IF;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.require_commit_parent(birbcrew_ts.job_operations,jsonb,jsonb,jsonb,jsonb) FROM PUBLIC;

CREATE FUNCTION birbcrew_ts.require_commit_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; qualification jsonb; plan jsonb; selected jsonb; workspace jsonb; parent jsonb; original_fetch jsonb;
  report birbcrew_ts.job_operations; frozen birbcrew_ts.job_operations;
  projection birbcrew_ts.job_operations; descriptor birbcrew_ts.job_operation_catalog;
BEGIN
  body := operation.prepared_json::jsonb; qualification := body->'qualification'; plan := body->'recipe'->'plan'; parent := body->'parent';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind='commit_candidate';
  SELECT broker_workspace INTO workspace FROM birbcrew_ts.job_executions WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND generation=operation.generation AND state->>'kind'='active';
  SELECT * INTO frozen FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND kind='freeze_candidate'
    AND operation_id::text=qualification->'freeze'->'producer'->>'operationId';
  original_fetch := frozen.prepared_json::jsonb->'source'->'source'->'read'->'completion';
  IF NOT COALESCE(operation.kind='commit_candidate' AND operation.backend='broker' AND operation.capability='local_commit'
    AND operation.physical_start_protocol='sql_nonce_v1' AND operation.input->>'kind'='commit_candidate'
    AND operation.input ?& ARRAY['kind','candidateId','reportIds','message'] AND operation.input-ARRAY['kind','candidateId','reportIds','message']='{}'::jsonb
    AND operation.input_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.input))
    AND jsonb_typeof(operation.input->'message')='string' AND octet_length(operation.input->>'message') BETWEEN 1 AND 65536
    AND body ?& ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe','qualification','parent','commitId','expectedCommit']
    AND body-ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe','qualification','parent','commitId','expectedCommit']='{}'::jsonb
    AND body->'version'='2'::jsonb AND body->>'backend'='broker' AND body->>'kind'='commit_candidate'
    AND body->>'commitId'=operation.operation_id::text AND body->>'descriptorDigest'=descriptor.descriptor_digest
    AND operation.prepared_json=birbcrew_ts.job_preparation_canonical(body)
    AND body->>'workspaceLeaseDigest'=workspace->>'workspaceLeaseDigest'
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings b WHERE b.owner_id=operation.owner_id AND b.job_id=operation.job_id
      AND b.revision::text=body->>'bindingRevision' AND b.record->>'scopeDigest'=body->>'authorizationDigest'
      AND b.revision=(SELECT max(revision) FROM birbcrew_ts.job_repository_bindings WHERE job_id=operation.job_id))
    AND qualification ?& ARRAY['version','candidate','freeze','reports'] AND qualification-ARRAY['version','candidate','freeze','reports']='{}'::jsonb
    AND qualification->'version'='1'::jsonb AND qualification->'candidate'=frozen.state->'evidence'->'receipt'
    AND qualification->'candidate'->>'candidateId'=operation.input->>'candidateId'
    AND qualification->'candidate'->'bindingRevision'=body->'bindingRevision'
    AND qualification->'freeze'=jsonb_build_object('producer',frozen.state->'target',
      'completionDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(frozen.state)),
      'retirementDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(frozen.effect_result_receipt)))
    AND (SELECT jsonb_agg(value->'reportId' ORDER BY ordinal) FROM jsonb_array_elements(qualification->'reports') WITH ORDINALITY AS reports(value,ordinal))=operation.input->'reportIds'
    AND jsonb_array_length(qualification->'reports') BETWEEN 1 AND 32
    AND (SELECT count(DISTINCT value->>'reportId') FROM jsonb_array_elements(qualification->'reports'))=jsonb_array_length(qualification->'reports')
    AND body->'recipe' ?& ARRAY['kind','plan','candidate'] AND (body->'recipe')-ARRAY['kind','plan','candidate']='{}'::jsonb
    AND body->'recipe'->>'kind'='commit' AND body->'recipe'->'candidate'=qualification->'candidate'
    AND plan ?& ARRAY['format','tree','parent','author','committer','message'] AND plan-ARRAY['format','tree','parent','author','committer','message']='{}'::jsonb
    AND plan->'tree'=qualification->'candidate'->'gitTree' AND plan->'format'=plan->'tree'->'format'
    AND plan->'parent'=parent->'commit' AND plan->'format'=parent->'commit'->'format' AND plan->'message'=operation.input->'message'
    AND plan->'author'=plan->'committer' AND (plan->'author')-ARRAY['name','email','unixSeconds']='{}'::jsonb
    AND plan->'author'->>'name'='Crew' AND plan->'author'->>'email'='crew@users.noreply.github.com'
    AND jsonb_typeof(plan->'author'->'unixSeconds')='number' AND plan->'author'->>'unixSeconds' ~ '^(0|[1-9][0-9]{0,15})$'
    AND abs((plan->'author'->>'unixSeconds')::numeric-extract(epoch FROM operation.created_at))<=300
    AND body->'expectedCommit' ?& ARRAY['format','hex'] AND (body->'expectedCommit')-ARRAY['format','hex']='{}'::jsonb
    AND jsonb_typeof(body->'expectedCommit'->'hex')='string' AND body->'expectedCommit'->'format'=plan->'format'
    AND ((plan->>'format'='sha1' AND body->'expectedCommit'->>'hex' ~ '^[a-f0-9]{40}$')
      OR (plan->>'format'='sha256' AND body->'expectedCommit'->>'hex' ~ '^[a-f0-9]{64}$')),false) THEN
    RAISE EXCEPTION 'commit requires exact qualified candidate, reports and immutable metadata' USING ERRCODE='23514';
  END IF;
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_operations q WHERE q.owner_id=operation.owner_id AND q.job_id=operation.job_id AND q.kind='qualify_candidate'
    AND q.prepared_json::jsonb->'source'->'read'->'candidate'->>'candidateId'=operation.input->>'candidateId'
    AND (q.generation>operation.generation OR q.state->>'kind' IN ('reserved','dispatched','uncertain')
      OR q.state->'evidence'->'report'->'postcondition'->>'kind'='unproven')) THEN
    RAISE EXCEPTION 'candidate qualification is unresolved or invalid' USING ERRCODE='23514';
  END IF;
  FOR selected IN SELECT value FROM jsonb_array_elements(qualification->'reports') LOOP
    SELECT * INTO report FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND kind='qualify_candidate'
      AND operation_id::text=selected->'producer'->>'operationId';
    IF NOT COALESCE(birbcrew_ts.job_commit_source_retired(report) AND report.generation<=operation.generation
      AND selected ?& ARRAY['producer','reportId','report','completionDigest','retirementDigest']
      AND selected-ARRAY['producer','reportId','report','completionDigest','retirementDigest']='{}'::jsonb
      AND selected->'producer'=report.state->'target' AND selected->'reportId'=report.prepared_json::jsonb->'reportId'
      AND selected->'report'=report.state->'evidence'->'report' AND selected->'report'->'candidate'=qualification->'candidate'
      AND report.prepared_json::jsonb->'source'->'producer'=qualification->'freeze'->'producer'
      AND selected->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(report.state))
      AND selected->>'retirementDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(report.effect_result_receipt)),false) THEN
      RAISE EXCEPTION 'commit requires original delivered and retired qualification reports' USING ERRCODE='23514';
    END IF;
    -- Revalidate the original immutable source against today's authority and
    -- execution epoch, without rewriting the historical qualification row.
    projection := report; projection.generation := operation.generation;
    projection.prepared_json := birbcrew_ts.job_preparation_canonical(jsonb_set(jsonb_set(report.prepared_json::jsonb,
      '{source,read,scope}',jsonb_build_object('jobId',operation.job_id,'generation',operation.generation,'adoptionId',workspace->'adoptionId')),
      '{source,read,expectedIdentity}',workspace->'identity'));
    PERFORM birbcrew_ts.require_qualification_preparation(projection);
  END LOOP;
  PERFORM birbcrew_ts.require_commit_parent(operation,parent,original_fetch,body->'bindingRevision',body->'authorizationDigest');
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.require_commit_preparation(birbcrew_ts.job_operations) FROM PUBLIC;

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_operation_preparation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE body jsonb; descriptor birbcrew_ts.job_operation_catalog; bind boolean; first_start boolean;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.backend,NEW.capability) IS DISTINCT FROM ROW(OLD.backend,OLD.capability)
      OR (OLD.prepared_json IS NOT NULL AND NEW.prepared_json IS DISTINCT FROM OLD.prepared_json) THEN
      RAISE EXCEPTION 'immutable operation preparation' USING ERRCODE='23514';
    END IF;
    bind := OLD.prepared_json IS NULL AND NEW.prepared_json IS NOT NULL;
    first_start := OLD.state->>'kind' IN ('reserved','authorized') AND NEW.state->>'kind'='dispatched';
    IF bind AND OLD.state->>'kind' NOT IN ('reserved','authorized') THEN
      RAISE EXCEPTION 'historical execution cannot acquire invented preparation' USING ERRCODE='23514';
    END IF;
  ELSE
    bind := true; first_start := false;
  END IF;
  IF TG_OP='UPDATE' AND OLD.state->>'kind'='cancelled' AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'cancelled proposals cannot dispatch' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='commit_candidate' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_commit_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='qualify_candidate' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_qualification_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='freeze_candidate' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_candidate_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='checkout_repository' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_checkout_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.backend='broker' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start THEN
      SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind=NEW.kind;
      body := NEW.prepared_json::jsonb;
      IF NOT COALESCE(NEW.kind IN ('read_github_issue','fetch_repository') AND NEW.capability='github_read' AND NEW.physical_start_protocol='sql_nonce_v1'
        AND body ?& ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe']
        AND body - ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe']='{}'::jsonb
        AND body->'version'='1'::jsonb AND body->>'backend'='broker' AND body->>'kind'=NEW.kind
        AND body->>'descriptorDigest'=descriptor.descriptor_digest
        AND (body->'recipe') - ARRAY['kind','plan']='{}'::jsonb AND NEW.input->>'kind'=NEW.kind
        AND ((NEW.kind='read_github_issue' AND body->'recipe'->>'kind'='read_issue'
          AND body->'recipe'->'plan'=(NEW.input - 'kind'))
          OR (NEW.kind='fetch_repository' AND body->'recipe'->>'kind'='fetch'
          AND NEW.input - ARRAY['kind','repository','branch','transport']='{}'::jsonb
          AND body->'recipe'->'plan'=jsonb_build_object('jobId',NEW.job_id,'operationId',NEW.operation_id,
            'repository',NEW.input->'repository','branch',NEW.input->'branch','transport',NEW.input->'transport')))
        AND NEW.prepared_json=birbcrew_ts.job_preparation_canonical(body)
        AND EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings b WHERE b.owner_id=NEW.owner_id AND b.job_id=NEW.job_id
          AND b.revision::text=body->>'bindingRevision' AND b.record->>'scopeDigest'=body->>'authorizationDigest'
          AND b.record->'repository'=body->'recipe'->'plan'->'repository'
          AND (NEW.kind<>'fetch_repository' OR b.record->'transport'=body->'recipe'->'plan'->'transport')
          AND b.revision=(SELECT max(revision) FROM birbcrew_ts.job_repository_bindings WHERE job_id=NEW.job_id))
        AND EXISTS(SELECT 1 FROM birbcrew_ts.job_executions e WHERE e.owner_id=NEW.owner_id AND e.job_id=NEW.job_id
          AND e.generation=NEW.generation AND e.state->>'kind'='active' AND e.broker_workspace->>'workspaceLeaseDigest'=body->>'workspaceLeaseDigest'),false) THEN
        RAISE EXCEPTION 'broker preparation requires exact repository authority, recipe and workspace' USING ERRCODE='23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF bind OR first_start THEN
    SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind=NEW.kind;
    body := NEW.prepared_json::jsonb;
    IF NOT COALESCE(NEW.prepared_json IS NOT NULL AND jsonb_typeof(body)='object'
      AND body ?& ARRAY['version','backend','kind','descriptorDigest']
      AND body - ARRAY['version','backend','kind','descriptorDigest']='{}'::jsonb
      AND body->'version'='1'::jsonb AND body->>'backend'=NEW.backend AND body->>'kind'=NEW.kind
      AND NEW.backend=descriptor.backend AND NEW.capability=descriptor.capability
      AND body->>'descriptorDigest'=descriptor.descriptor_digest
      AND birbcrew_ts.job_prepared_digest(NEW.prepared_json)=birbcrew_ts.job_descriptor_digest(body),false) THEN
      RAISE EXCEPTION 'first dispatch requires exact committed operation preparation' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION birbcrew_ts.check_job_commit_result() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE prepared jsonb; evidence jsonb; facts jsonb;
BEGIN
  IF NEW.kind<>'commit_candidate' THEN RETURN NEW; END IF;
  IF NEW.runtime_result_receipt IS NOT NULL THEN RAISE EXCEPTION 'commit requires full broker retirement' USING ERRCODE='23514'; END IF;
  IF NEW.state->>'kind'='completed' THEN
    IF TG_OP='INSERT' THEN RAISE EXCEPTION 'commit requires its original physical start' USING ERRCODE='23514'; END IF;
    prepared := NEW.prepared_json::jsonb; evidence := NEW.state->'evidence'; facts := evidence->'worker'->'facts';
    IF NOT COALESCE(NEW.state->'version'='2'::jsonb AND prepared->'version'='2'::jsonb AND OLD.physical_start_nonce IS NOT NULL
      AND evidence->>'backend'='broker' AND evidence->'start'=birbcrew_ts.job_physical_start_receipt(OLD)
      AND evidence->'exit'=jsonb_build_object('kind','exit','code',0)
      AND facts ?& ARRAY['kind','commitId','commit','tree','parent','metadataDigest','manifestDigest','sourceTree']
      AND facts-ARRAY['kind','commitId','commit','tree','parent','metadataDigest','manifestDigest','sourceTree']='{}'::jsonb AND facts->>'kind'='commit'
      AND facts->>'commitId'=NEW.operation_id::text AND facts->'commitId'=prepared->'commitId' AND facts->'commit'=prepared->'expectedCommit'
      AND facts->'tree'=prepared->'recipe'->'plan'->'tree' AND facts->'parent'=prepared->'recipe'->'plan'->'parent'
      AND facts->>'metadataDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(prepared->'recipe'->'plan'))
      AND facts->>'manifestDigest'=prepared->'qualification'->'candidate'->>'manifestDigest'
      AND facts->'sourceTree' ?& ARRAY['version','sourceId','commit','gitTree','treeDigest','entries','bytes','metadataBytes','manifestDigest']
      AND (facts->'sourceTree')-ARRAY['version','sourceId','commit','gitTree','treeDigest','entries','bytes','metadataBytes','manifestDigest']='{}'::jsonb
      AND facts->'sourceTree'->'version'='1'::jsonb AND facts->'sourceTree'->>'sourceId'=NEW.operation_id::text
      AND facts->'sourceTree'->'commit'=facts->'commit' AND facts->'sourceTree'->'gitTree'=facts->'tree'
      AND facts->'sourceTree'->'treeDigest'=prepared->'qualification'->'candidate'->'treeDigest'
      AND facts->'sourceTree'->'entries'=prepared->'qualification'->'candidate'->'entries' AND facts->'sourceTree'->'bytes'=prepared->'qualification'->'candidate'->'bytes'
      AND facts->'sourceTree'->>'metadataBytes' ~ '^[1-9][0-9]{0,7}$' AND (facts->'sourceTree'->>'metadataBytes')::integer<=16777216
      AND facts->'sourceTree'->>'manifestDigest' ~ '^[a-f0-9]{64}$'
      AND evidence->'worker'->'version'='1'::jsonb
      AND evidence->'worker'->>'factsDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(facts))
      AND evidence->'worker'->>'recipeDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(prepared->'recipe'))
      AND NEW.state->'result'->'isError'='false'::jsonb AND (NEW.state->'result'->>'text')::jsonb=facts,false) THEN
      RAISE EXCEPTION 'commit completion must match the original candidate, parent and metadata' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_commit_result BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_commit_result();

CREATE UNIQUE INDEX job_commit_parent_identity ON birbcrew_ts.job_operations(owner_id,job_id,
  (prepared_json::jsonb->>'bindingRevision'),(prepared_json::jsonb->'parent'->'commit'->>'hex'))
WHERE kind='commit_candidate' AND prepared_json::jsonb->'version'='2'::jsonb AND state->>'kind'<>'cancelled';
