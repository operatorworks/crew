CREATE FUNCTION birbcrew_ts.job_git_configuration_receipt_matches(configuration jsonb,source jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(jsonb_typeof(configuration)='object' AND configuration ?& ARRAY['version','sourceId','kind','commit','gitTree','sourceDigest','digest','metadataBytes']
    AND configuration-ARRAY['version','sourceId','kind','commit','gitTree','sourceDigest','digest','metadataBytes']='{}'::jsonb
    AND configuration->'version'='1'::jsonb AND configuration->>'kind' IN ('complete','unavailable')
    AND configuration->'sourceId'=source->'sourceId' AND configuration->'commit'=source->'commit'
    AND configuration->'gitTree'=source->'gitTree' AND configuration->'sourceDigest'=source->'manifestDigest'
    AND configuration->>'digest' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(configuration->'metadataBytes')='number'
    AND CASE WHEN configuration->>'metadataBytes' ~ '^[1-9][0-9]{0,7}$'
      THEN (configuration->>'metadataBytes')::integer<=16777216 ELSE false END,false)
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_git_configuration_receipt_matches(jsonb,jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_commit_result() RETURNS trigger LANGUAGE plpgsql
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
      AND facts-ARRAY['kind','commitId','commit','tree','parent','metadataDigest','manifestDigest','sourceTree','configuration']='{}'::jsonb AND facts->>'kind'='commit'
      AND (NOT facts ? 'configuration' OR birbcrew_ts.job_git_configuration_receipt_matches(facts->'configuration',facts->'sourceTree'))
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
