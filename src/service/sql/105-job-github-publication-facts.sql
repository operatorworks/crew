-- Compact metadata facts retain exact text identities without repeating bodies.
-- Original prepared plans remain the source of expected marker/content hashes.
CREATE FUNCTION birbcrew_ts.job_github_string(value jsonb, maximum integer, minimum integer DEFAULT 0) RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(value)='string' THEN
    char_length(value#>>'{}')+(SELECT count(*) FROM generate_series(0,octet_length(convert_to(value#>>'{}','UTF8'))-1) byte_index
      WHERE get_byte(convert_to(value#>>'{}','UTF8'),byte_index) BETWEEN 240 AND 244) BETWEEN minimum AND maximum ELSE false END
$$;
CREATE FUNCTION birbcrew_ts.job_github_time(value jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  RETURN COALESCE(jsonb_typeof(value)='string' AND value#>>'{}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
    AND (value#>>'{}')::timestamptz IS NOT NULL,false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;
CREATE FUNCTION birbcrew_ts.job_github_principal(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['id','login']) AND birbcrew_ts.job_read_uint(value->'id',1,9007199254740991)
    AND birbcrew_ts.job_github_string(value->'login',100,1),false)
$$;
CREATE FUNCTION birbcrew_ts.job_github_repository_identity(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['id','full_name']) AND birbcrew_ts.job_read_uint(value->'id',1,9007199254740991)
    AND birbcrew_ts.job_github_string(value->'full_name',256,3),false)
$$;
CREATE FUNCTION birbcrew_ts.job_github_branch(value jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE branch text; part text; forbidden text;
BEGIN
  IF jsonb_typeof(value) IS DISTINCT FROM 'string' THEN RETURN false; END IF;
  branch:=value#>>'{}';
  IF octet_length(branch) NOT BETWEEN 1 AND 240 OR branch ~ '[[:cntrl:][:space:]]' OR strpos(branch,U&'\FEFF')>0
    OR left(branch,1)='-' OR strpos(branch,'..')>0 OR strpos(branch,'@{')>0 OR branch='@' THEN RETURN false; END IF;
  FOREACH forbidden IN ARRAY ARRAY['~','^',':','?','*','[',E'\\'] LOOP
    IF strpos(branch,forbidden)>0 THEN RETURN false; END IF;
  END LOOP;
  FOREACH part IN ARRAY string_to_array(branch,'/') LOOP
    IF part='' OR left(part,1)='.' OR right(part,1)='.' OR right(part,5)='.lock' THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END $$;
CREATE FUNCTION birbcrew_ts.job_github_tip(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['ref','sha','repo']) AND birbcrew_ts.job_github_branch(value->'ref')
    AND jsonb_typeof(value->'sha')='string' AND value->>'sha' ~ '^[a-f0-9]{40}$'
    AND (value->'repo'='null'::jsonb OR birbcrew_ts.job_github_repository_identity(value->'repo')),false)
$$;
CREATE FUNCTION birbcrew_ts.job_github_text_content(value jsonb, maximum integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['utf8Bytes','sha256']) AND birbcrew_ts.job_read_uint(value->'utf8Bytes',0,maximum)
    AND birbcrew_ts.job_read_digest(value->'sha256'),false)
$$;
CREATE FUNCTION birbcrew_ts.job_github_text_content_for(value text) RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT jsonb_build_object('utf8Bytes',octet_length(value),'sha256',birbcrew_ts.job_prepared_digest(value))
$$;
CREATE FUNCTION birbcrew_ts.job_github_compact_pull(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['id','number','node_id','state','draft','title','body','user','head','base','html_url','created_at','updated_at','merged_at'])
    AND birbcrew_ts.job_read_uint(value->'id',1,9007199254740991) AND birbcrew_ts.job_read_uint(value->'number',1,9007199254740991)
    AND birbcrew_ts.job_github_string(value->'node_id',256,1) AND value->>'state' IN ('open','closed') AND jsonb_typeof(value->'draft')='boolean'
    AND birbcrew_ts.job_github_text_content(value->'title',1024) AND (value->'body'='null'::jsonb OR birbcrew_ts.job_github_text_content(value->'body',262144))
    AND birbcrew_ts.job_github_principal(value->'user') AND birbcrew_ts.job_github_tip(value->'head') AND birbcrew_ts.job_github_tip(value->'base')
    AND birbcrew_ts.job_github_string(value->'html_url',2048,1) AND birbcrew_ts.job_github_time(value->'created_at') AND birbcrew_ts.job_github_time(value->'updated_at')
    AND (value->'merged_at'='null'::jsonb OR birbcrew_ts.job_github_time(value->'merged_at'))
    AND octet_length(birbcrew_ts.job_preparation_canonical(value))<=7168,false)
$$;
CREATE FUNCTION birbcrew_ts.job_github_compact_comment(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['id','node_id','body','user','issue_url','html_url','created_at','updated_at'])
    AND birbcrew_ts.job_read_uint(value->'id',1,9007199254740991) AND birbcrew_ts.job_github_string(value->'node_id',256,1)
    AND birbcrew_ts.job_github_text_content(value->'body',262144) AND birbcrew_ts.job_github_principal(value->'user')
    AND birbcrew_ts.job_github_string(value->'issue_url',2048,1) AND birbcrew_ts.job_github_string(value->'html_url',2048,1)
    AND birbcrew_ts.job_github_time(value->'created_at') AND birbcrew_ts.job_github_time(value->'updated_at')
    AND octet_length(birbcrew_ts.job_preparation_canonical(value))<=7168,false)
$$;
CREATE FUNCTION birbcrew_ts.job_github_pull_binding(value jsonb, repository jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(lower(value->'base'->'repo'->>'full_name')=(repository->>'owner')||'/'||(repository->>'name')
    AND value->>'html_url'='https://github.com/'||(value->'base'->'repo'->>'full_name')||'/pull/'||(value->>'number'),false)
$$;
CREATE FUNCTION birbcrew_ts.job_github_comment_binding(value jsonb, repository jsonb, number jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(lower(value->>'issue_url')='https://api.github.com/repos/'||(repository->>'owner')||'/'||(repository->>'name')||'/issues/'||(number#>>'{}')
    AND lower(value->>'html_url') IN (
      'https://github.com/'||(repository->>'owner')||'/'||(repository->>'name')||'/pull/'||(number#>>'{}')||'#issuecomment-'||(value->>'id'),
      'https://github.com/'||(repository->>'owner')||'/'||(repository->>'name')||'/issues/'||(number#>>'{}')||'#issuecomment-'||(value->>'id'))
    AND split_part(value->>'html_url','#',2)='issuecomment-'||(value->>'id'),false)
$$;
CREATE FUNCTION birbcrew_ts.job_publication_observation_matches(plan jsonb, observation jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE repository jsonb; head jsonb; base jsonb; pull jsonb; registered jsonb; actual jsonb; name text;
BEGIN
  repository:=observation->'repository'; head:=observation->'head'; base:=observation->'base'; pull:=observation->'pull';
  name:=(plan->'repository'->>'owner')||'/'||(plan->'repository'->>'name'); registered:=plan->'registration';
  IF NOT COALESCE(birbcrew_ts.job_read_keys(observation,ARRAY['version','principal','repository','head','base','pull'])
    AND observation->'version'='1'::jsonb AND octet_length(birbcrew_ts.job_preparation_canonical(observation))<=7168
    AND birbcrew_ts.job_github_principal(observation->'principal')
    AND birbcrew_ts.job_read_keys(repository,ARRAY['id','full_name','html_url','default_branch'])
    AND birbcrew_ts.job_github_repository_identity(repository-ARRAY['html_url','default_branch'])
    AND lower(repository->>'full_name')=name AND repository->>'html_url'='https://github.com/'||(repository->>'full_name')
    AND birbcrew_ts.job_github_branch(repository->'default_branch')
    AND birbcrew_ts.job_read_keys(head,ARRAY['ref','commit']) AND head->>'ref'='refs/heads/'||(plan->>'head')
    AND (head->'commit'='null'::jsonb OR (birbcrew_ts.job_read_oid(head->'commit') AND head->'commit'->>'format'='sha1'))
    AND birbcrew_ts.job_read_keys(base,ARRAY['ref','commit']) AND base->>'ref'='refs/heads/'||(plan->>'base')
    AND birbcrew_ts.job_read_oid(base->'commit') AND base->'commit'->>'format'='sha1',false) THEN RETURN false; END IF;
  IF registered='null'::jsonb THEN
    RETURN COALESCE(birbcrew_ts.job_read_keys(pull,ARRAY['kind','count','scanDigest']) AND birbcrew_ts.job_read_digest(pull->'scanDigest')
      AND ((pull->>'kind'='absent' AND pull->'count'='0'::jsonb AND pull->>'scanDigest'=birbcrew_ts.job_prepared_digest('[]'))
        OR (pull->>'kind'='unregistered' AND birbcrew_ts.job_read_uint(pull->'count',1,6400))),false);
  END IF;
  actual:=pull->'value';
  RETURN COALESCE(birbcrew_ts.job_read_keys(pull,ARRAY['kind','value']) AND pull->>'kind'='registered' AND birbcrew_ts.job_github_compact_pull(actual)
    AND registered->'repositoryId'=repository->'id' AND actual->'id'=registered->'id' AND actual->'number'=registered->'number'
    AND actual->'node_id'=registered->'nodeId' AND actual->'base'->'repo'->'id'=repository->'id'
    AND birbcrew_ts.job_github_pull_binding(actual,plan->'repository'),false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;
CREATE FUNCTION birbcrew_ts.job_publication_write_observation_matches(recipe text, plan jsonb, observation jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE read_plan jsonb; pull jsonb;
BEGIN
  read_plan:=jsonb_build_object('repository',plan->'repository','jobId',plan->'jobId','head',plan->'head','base',plan->'base','registration',
    CASE recipe WHEN 'publication_draft' THEN 'null'::jsonb WHEN 'publication_reply' THEN jsonb_build_object(
      'id',plan->'pullId','number',plan->'number','nodeId',plan->'nodeId','repositoryId',plan->'repositoryId') END);
  IF NOT COALESCE(birbcrew_ts.job_publication_observation_matches(read_plan,observation)
    AND observation->'principal'->'id'=plan->'principalId' AND observation->'repository'->'id'=plan->'repositoryId'
    AND observation->'head'->'commit'=plan->'target' AND observation->'base'->'commit'=plan->'baseCommit',false) THEN RETURN false; END IF;
  IF recipe='publication_draft' THEN RETURN observation->'pull'->>'kind'='absent'; END IF;
  pull:=observation->'pull'->'value';
  RETURN COALESCE(recipe='publication_reply' AND observation->'pull'->>'kind'='registered'
    AND pull->'head'->'repo'->'id'=plan->'repositoryId'
    AND lower(pull->'head'->'repo'->>'full_name')=(plan->'repository'->>'owner')||'/'||(plan->'repository'->>'name')
    AND pull->'head'->'ref'=plan->'head' AND pull->'head'->>'sha'=plan->'target'->>'hex' AND pull->'base'->'ref'=plan->'base'
    AND pull->>'state'='open' AND pull->'merged_at'='null'::jsonb,false);
END $$;
CREATE FUNCTION birbcrew_ts.job_metadata_facts_match(prepared jsonb, facts jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE recipe text; plan jsonb; value jsonb; body text; read_plan jsonb;
BEGIN
  recipe:=prepared->'recipe'->>'kind'; plan:=prepared->'recipe'->'plan';
  IF NOT COALESCE(prepared->'version'='4'::jsonb AND octet_length(birbcrew_ts.job_preparation_canonical(facts))<=7168,false) THEN RETURN false; END IF;
  IF recipe='read_publication' THEN
    IF facts='{"kind":"read_failed","recipe":"read_publication","code":"broker_read_failed"}'::jsonb THEN RETURN true; END IF;
    RETURN COALESCE(birbcrew_ts.job_read_keys(facts,ARRAY['kind','observationId','publication','observation']) AND facts->>'kind'=recipe
      AND facts->'observationId'=prepared->'recipe'->'observationId' AND facts->'publication'=prepared->'recipe'->'publication'
      AND birbcrew_ts.job_publication_observation_matches(plan,facts->'observation'),false);
  END IF;
  IF recipe NOT IN ('publication_draft','publication_reply') THEN RETURN false; END IF;
  IF facts->>'kind'='publication_refused' THEN
    read_plan:=jsonb_build_object('repository',plan->'repository','jobId',plan->'jobId','head',plan->'head','base',plan->'base','registration',
      CASE recipe WHEN 'publication_draft' THEN 'null'::jsonb ELSE jsonb_build_object('id',plan->'pullId','number',plan->'number','nodeId',plan->'nodeId','repositoryId',plan->'repositoryId') END);
    RETURN COALESCE(birbcrew_ts.job_read_keys(facts,ARRAY['kind','recipe','observation']) AND facts->>'recipe'=recipe
      AND birbcrew_ts.job_publication_observation_matches(read_plan,facts->'observation')
      AND NOT birbcrew_ts.job_publication_write_observation_matches(recipe,plan,facts->'observation'),false);
  END IF;
  body:=(plan->>'text')||E'\n\n<!-- crew-job:'||(plan->>'jobId')||' crew-operation:'||(plan->>'operationId')||' -->';
  IF recipe='publication_draft' THEN
    value:=facts->'pull';
    RETURN COALESCE(birbcrew_ts.job_read_keys(facts,ARRAY['kind','pull']) AND facts->>'kind'=recipe AND birbcrew_ts.job_github_compact_pull(value)
      AND birbcrew_ts.job_github_pull_binding(value,plan->'repository') AND value->'base'->'repo'->'id'=plan->'repositoryId' AND value->'base'->'ref'=plan->'base'
      AND value->'head'->'repo'->'id'=plan->'repositoryId' AND lower(value->'head'->'repo'->>'full_name')=(plan->'repository'->>'owner')||'/'||(plan->'repository'->>'name')
      AND value->'head'->'ref'=plan->'head' AND value->'head'->>'sha'=plan->'target'->>'hex' AND value->'user'->'id'=plan->'principalId' AND value->'draft'='true'::jsonb
      AND value->'title'=birbcrew_ts.job_github_text_content_for(plan->>'title') AND value->'body'=birbcrew_ts.job_github_text_content_for(body),false);
  END IF;
  value:=facts->'comment';
  RETURN COALESCE(birbcrew_ts.job_read_keys(facts,ARRAY['kind','comment']) AND facts->>'kind'=recipe AND birbcrew_ts.job_github_compact_comment(value)
    AND value->'user'->'id'=plan->'principalId' AND birbcrew_ts.job_github_comment_binding(value,plan->'repository',plan->'number')
    AND value->'body'=birbcrew_ts.job_github_text_content_for(body),false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;
CREATE FUNCTION birbcrew_ts.job_metadata_result_matches(operation birbcrew_ts.job_operations, completion jsonb) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE prepared jsonb; evidence jsonb; facts jsonb; handle jsonb;
BEGIN
  prepared:=operation.prepared_json::jsonb; evidence:=completion->'evidence'; facts:=evidence->'worker'->'facts'; handle:=evidence->'handle';
  RETURN COALESCE(operation.kind IN ('read_publication_state','create_draft_pr','reply_to_pr') AND operation.backend='broker'
    AND operation.physical_start_nonce IS NOT NULL AND prepared->'version'='4'::jsonb
    AND birbcrew_ts.job_read_keys(completion,ARRAY['kind','version','target','result','evidence']) AND completion->>'kind'='completed' AND completion->'version'='2'::jsonb
    AND completion->'target'=birbcrew_ts.job_read_original_target(operation)
    AND octet_length(birbcrew_ts.job_preparation_canonical(completion))<=65536 AND octet_length(completion::text)<=65536
    AND birbcrew_ts.job_read_keys(evidence,ARRAY['backend','handle','start','exit','death','outputDigest','worker']) AND evidence->>'backend'='broker'
    AND evidence->'start'=birbcrew_ts.job_physical_start_receipt(operation) AND evidence->'exit'='{"kind":"exit","code":0}'::jsonb
    AND birbcrew_ts.job_read_handle(handle,CASE operation.kind WHEN 'read_publication_state' THEN 'read_only' ELSE 'mutation' END,prepared->>'workspaceLeaseDigest')
    AND handle->'attemptId'=to_jsonb(operation.attempt_id) AND handle->>'nonce'=operation.physical_start_nonce
    AND birbcrew_ts.job_read_death(evidence->'death',handle) AND birbcrew_ts.job_read_digest(evidence->'outputDigest')
    AND octet_length(birbcrew_ts.job_preparation_canonical(jsonb_build_object('target',completion->'target','handle',handle,'start',evidence->'start','death',evidence->'death')))<=24576
    AND octet_length(jsonb_build_object('target',completion->'target','handle',handle,'start',evidence->'start','death',evidence->'death')::text)<=24576
    AND birbcrew_ts.job_read_keys(evidence->'worker',ARRAY['version','recipeDigest','factsDigest','facts']) AND evidence->'worker'->'version'='1'::jsonb
    AND evidence->'worker'->>'factsDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(facts))
    AND evidence->'worker'->>'recipeDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(prepared->'recipe'))
    AND birbcrew_ts.job_metadata_facts_match(prepared,facts) AND birbcrew_ts.job_read_keys(completion->'result',ARRAY['text','isError'])
    AND completion->'result'->'isError'=to_jsonb(facts->>'kind' IN ('read_failed','publication_refused'))
    AND (completion->'result'->>'text')::jsonb=facts,false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;
CREATE FUNCTION birbcrew_ts.job_confirmed_publication_draft_facts(operation birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT CASE WHEN operation.kind='create_draft_pr' AND operation.state->'result'->'isError'='false'::jsonb
    AND operation.state->'evidence'->'worker'->'facts'->>'kind'='publication_draft'
    AND birbcrew_ts.job_metadata_result_matches(operation,operation.state) THEN operation.state->'evidence'->'worker'->'facts' END
$$;
CREATE FUNCTION birbcrew_ts.job_metadata_acknowledged(operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(birbcrew_ts.job_commit_source_retired(operation) AND birbcrew_ts.job_metadata_result_matches(operation,operation.state)
    AND octet_length(birbcrew_ts.job_preparation_canonical(operation.effect_result_receipt))<=1048576
    AND octet_length(operation.effect_result_receipt::text)<=1048576
    AND operation.effect_result_receipt->'version'='2'::jsonb
    AND operation.effect_result_receipt->'retired'->>'backend'='broker'
    AND operation.effect_result_receipt->'retired'->'receipt'->'prepared'=operation.prepared_json::jsonb
    AND birbcrew_ts.job_read_keys(operation.effect_result_receipt->'retired'->'receipt'->'phase',ARRAY['kind','handle','start','resultDigest','evidenceDigest','death'])
    AND operation.effect_result_receipt->'retired'->'receipt'->'phase'->>'evidenceDigest'=birbcrew_ts.job_prepared_digest(
      birbcrew_ts.job_preparation_canonical(((operation.state->'evidence')-'backend')||jsonb_build_object('kind','completed','result',operation.state->'result'))),false)
$$;
CREATE FUNCTION birbcrew_ts.check_job_metadata_result() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE retained birbcrew_ts.job_operations;
BEGIN
  IF NEW.kind NOT IN ('read_publication_state','create_draft_pr','reply_to_pr') THEN RETURN NEW; END IF;
  IF NEW.runtime_result_receipt IS NOT NULL THEN RAISE EXCEPTION 'metadata requires full broker retirement' USING ERRCODE='23514'; END IF;
  IF NEW.state->>'kind'='completed' THEN
    IF TG_OP='INSERT' THEN RAISE EXCEPTION 'metadata requires its original physical start' USING ERRCODE='23514'; END IF;
    IF OLD.physical_start_nonce IS NULL THEN RAISE EXCEPTION 'metadata requires an independently committed original start' USING ERRCODE='23514'; END IF;
    -- Stored generated columns are not available in NEW until after BEFORE
    -- triggers. The claimed preparation is immutable and already stored in OLD.
    retained:=NEW; retained.prepared_digest:=OLD.prepared_digest;
    IF NOT birbcrew_ts.job_metadata_result_matches(retained,NEW.state) THEN
      RAISE EXCEPTION 'metadata completion must match its original plan and actual physical result' USING ERRCODE='23514';
    END IF;
    IF NEW.effect_result_receipt IS NOT NULL AND NOT birbcrew_ts.job_metadata_acknowledged(retained) THEN
      RAISE EXCEPTION 'metadata acknowledgment requires its full original preparation and retained completion' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_metadata_result BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_metadata_result();
