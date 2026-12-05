-- Version2 run reports encode captured UTF-8 bytes explicitly, keeping the
-- complete immutable report and its digests valid through PostgreSQL jsonb.
CREATE FUNCTION birbcrew_ts.job_qualification_output_valid(output jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE bytes bytea;
BEGIN
  IF NOT COALESCE(jsonb_typeof(output)='object' AND output ?& ARRAY['encoding','bytes','totalBytes','truncated']
    AND output-ARRAY['encoding','bytes','totalBytes','truncated']='{}'::jsonb AND output->>'encoding'='utf8_base64'
    AND jsonb_typeof(output->'bytes')='string' AND length(output->>'bytes')<=43692
    AND jsonb_typeof(output->'truncated')='boolean' AND jsonb_typeof(output->'totalBytes')='number'
    AND CASE WHEN (output->>'totalBytes') ~ '^(0|[1-9][0-9]{0,15})$' THEN (output->>'totalBytes')::numeric<=9007199254740991 ELSE false END,false) THEN RETURN false; END IF;
  BEGIN bytes:=decode(output->>'bytes','base64');
  EXCEPTION WHEN invalid_parameter_value OR invalid_text_representation THEN RETURN false; END;
  RETURN octet_length(bytes)<=32768 AND replace(encode(bytes,'base64'),E'\n','')=output->>'bytes';
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_qualification_output_valid(jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_qualification_result() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE evidence jsonb; report jsonb; prepared jsonb; result jsonb; status text; retired jsonb; check_spec jsonb; settlement jsonb;
BEGIN
  IF NEW.kind<>'qualify_candidate' THEN RETURN NEW; END IF;
  IF NEW.runtime_result_receipt IS NOT NULL THEN RAISE EXCEPTION 'qualification requires full effect retirement' USING ERRCODE='23514'; END IF;
  IF NEW.state->>'kind'='completed' THEN
    IF TG_OP='INSERT' THEN RAISE EXCEPTION 'qualification requires its original physical start' USING ERRCODE='23514'; END IF;
    evidence := NEW.state->'evidence'; report := evidence->'report'; prepared := NEW.prepared_json::jsonb; check_spec := NEW.input->'check';
    IF NOT COALESCE(NEW.state->'version'='2'::jsonb AND evidence->>'backend'='runtime' AND OLD.physical_start_nonce IS NOT NULL
      AND evidence->'start'=birbcrew_ts.job_physical_start_receipt(OLD)
      AND evidence->>'kind'=CASE check_spec->>'kind' WHEN 'run' THEN 'qualification_run' WHEN 'not_run' THEN 'qualification_not_run' END
      AND report ?& ARRAY['version','kind','reportId','target','candidate','checkDigest','checkName','policyDigest','finishedAt']
      AND (report->'version'='1'::jsonb OR (report->'version'='2'::jsonb AND check_spec->>'kind'='run')) AND report->'kind'=check_spec->'kind' AND report->'target'=NEW.state->'target'
      AND report->'reportId'=prepared->'reportId' AND report->'candidate'=prepared->'source'->'read'->'candidate'
      AND report->>'checkDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(check_spec))
      AND report->'checkName'=check_spec->'name' AND report->>'policyDigest' ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(report->'finishedAt')='string' AND octet_length(report::text)<=131072,false) THEN
      RAISE EXCEPTION 'qualification requires exact candidate, check, report and physical start' USING ERRCODE='23514';
    END IF;
    IF check_spec->>'kind'='not_run' THEN
      settlement := evidence->'settlement';
      IF NOT COALESCE(evidence ?& ARRAY['backend','kind','start','report','settlement']
        AND evidence - ARRAY['backend','kind','start','report','settlement']='{}'::jsonb
        AND report ?& ARRAY['reason','witness'] AND report - ARRAY['version','kind','reportId','target','candidate','checkDigest','checkName','policyDigest','finishedAt','reason','witness']='{}'::jsonb
        AND report->'reason'=check_spec->'reason' AND report->'witness'->'version'='1'::jsonb
        AND report->'witness'->'scope'=jsonb_build_object('jobId',NEW.job_id,'generation',NEW.generation)
        AND report->'witness'->'policyDigest'=report->'policyDigest' AND report->'witness'->>'coverageDigest' ~ '^[a-f0-9]{64}$'
        AND report->'witness'->'noRepositoryWriters'='true'::jsonb
        AND report->'witness'->>'evidenceDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical((report->'witness') - 'evidenceDigest'))
        AND settlement ?& ARRAY['actor','observedBy','settledAt','noActiveStorageWork','evidenceDigest']
        AND settlement - ARRAY['actor','observedBy','settledAt','noActiveStorageWork','evidenceDigest']='{}'::jsonb
        AND settlement->'actor'=report->'witness'->'observer' AND settlement->'actor'->'bootId'=settlement->'observedBy'->'bootId'
        AND settlement->'noActiveStorageWork'='true'::jsonb
        AND settlement->>'evidenceDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(settlement - 'evidenceDigest')),false) THEN
        RAISE EXCEPTION 'Not run requires honest storage settlement without a container claim' USING ERRCODE='23514';
      END IF;
      status := 'not_run';
    ELSE
      IF NOT COALESCE(evidence ?& ARRAY['backend','kind','start','report'] AND evidence - ARRAY['backend','kind','start','report']='{}'::jsonb
        AND report ?& ARRAY['imageId','source','sourceMountDigest','execution','postcondition']
        AND report - ARRAY['version','kind','reportId','target','candidate','checkDigest','checkName','policyDigest','finishedAt','imageId','source','sourceMountDigest','execution','postcondition']='{}'::jsonb
        AND report->>'imageId' ~ '^sha256:[a-f0-9]{64}$' AND report->>'sourceMountDigest' ~ '^[a-f0-9]{64}$'
        AND report->'source'->'version'='1'::jsonb AND report->'source'->'candidate'=report->'candidate'
        AND report->'source'->>'policyDigest' ~ '^[a-f0-9]{64}$' AND report->'source'->>'metadataDigest' ~ '^[a-f0-9]{64}$'
        AND ((report->'execution'->>'kind'='completed' AND report->'execution' ?& ARRAY['kind','exit','command']
            AND (report->'execution') - ARRAY['kind','exit','command']='{}'::jsonb
            AND report->'execution'->'exit'->'exitCode'='0'::jsonb AND report->'execution'->'exit'->'noDescendants'='true'::jsonb
            AND report->'execution'->'exit'->>'containerId' ~ '^[a-f0-9]{64}$' AND report->'execution'->'exit'->>'evidenceDigest' ~ '^[a-f0-9]{64}$'
            AND report->'execution'->'command'->>'kind'='command' AND report->'execution'->'command'->>'purpose'='test'
            AND jsonb_typeof(report->'execution'->'command'->'timedOut')='boolean'
            AND (report->'version'='1'::jsonb OR (birbcrew_ts.job_qualification_output_valid(report->'execution'->'command'->'stdout')
              AND birbcrew_ts.job_qualification_output_valid(report->'execution'->'command'->'stderr')))
            AND ((report->'execution'->'command'->'exitCode'='null'::jsonb AND jsonb_typeof(report->'execution'->'command'->'signal')='string')
              OR ((report->'execution'->'command'->>'exitCode') ~ '^(0|[1-9][0-9]{0,2})$'
                AND (report->'execution'->'command'->>'exitCode')::int BETWEEN 0 AND 255 AND report->'execution'->'command'->'signal'='null'::jsonb)))
          OR (report->'execution'->>'kind'='terminated' AND (report->'execution') - ARRAY['kind','termination']='{}'::jsonb
            AND report->'execution'->'termination'->'noDescendants'='true'::jsonb AND report->'execution'->'termination'->>'containerId' ~ '^[a-f0-9]{64}$'
            AND report->'execution'->'termination'->>'evidenceDigest' ~ '^[a-f0-9]{64}$'))
        AND ((report->'postcondition'->>'kind'='unchanged' AND (report->'postcondition') - ARRAY['kind','metadataDigest']='{}'::jsonb
            AND report->'postcondition'->'metadataDigest'=report->'source'->'metadataDigest')
          OR (report->'postcondition'->>'kind'='unproven' AND (report->'postcondition') - ARRAY['kind','evidenceDigest']='{}'::jsonb
            AND report->'postcondition'->>'evidenceDigest' ~ '^[a-f0-9]{64}$')),false) THEN
        RAISE EXCEPTION 'qualification run requires exact source and real process settlement' USING ERRCODE='23514';
      END IF;
      status := CASE WHEN report->'postcondition'->>'kind'='unproven' THEN 'invalid_candidate'
        WHEN report->'execution'->>'kind'='terminated' OR report->'execution'->'command'->'timedOut'='true'::jsonb
          OR report->'execution'->'command'->'signal' IS DISTINCT FROM 'null'::jsonb THEN 'cancelled'
        WHEN report->'execution'->'command'->'exitCode'='0'::jsonb THEN 'passed' ELSE 'failed' END;
    END IF;
    result := jsonb_build_object('kind','qualification_report','reportId',report->'reportId','candidateId',report->'candidate'->'candidateId',
      'treeDigest',report->'candidate'->'treeDigest','name',report->'checkName','status',status);
    IF status='not_run' THEN result := result || jsonb_build_object('reason',report->'reason'); END IF;
    IF NOT COALESCE((NEW.state->'result'->>'text')::jsonb=result AND NEW.state->'result'->'isError'=to_jsonb(status NOT IN ('passed','not_run')),false) THEN
      RAISE EXCEPTION 'qualification result must report the derived check status' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.effect_result_receipt IS NOT NULL THEN
    retired := NEW.effect_result_receipt->'retired'->'receipt'; evidence := NEW.state->'evidence';
    IF NOT COALESCE(NEW.effect_result_receipt->'target'=NEW.state->'target'
      AND NEW.effect_result_receipt->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.state))
      AND NEW.effect_result_receipt->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.state->'result'))
      AND retired->'version'=CASE WHEN evidence->>'kind'='qualification_run' THEN '4'::jsonb ELSE '5'::jsonb END
      AND retired->>'toolKind'='qualify_candidate' AND retired->'prepared'=NEW.prepared_json::jsonb AND retired->'request'=NEW.input
      AND (retired - ARRAY['version','request','prepared','toolKind','nonce','containerName','phase','actor','witness'])=NEW.state->'target'
      AND retired->'nonce'=evidence->'start'->'nonce' AND retired->'phase'->'start'=evidence->'start'
      AND retired->'phase'->'report'=evidence->'report' AND NOT (retired->'phase' ? 'exit')
      AND (evidence->>'kind'<>'qualification_not_run' OR (retired->'phase'->'settlement'=evidence->'settlement'
        AND retired->'actor'=evidence->'settlement'->'actor' AND retired->'witness'=evidence->'report'->'witness')),false) THEN
      RAISE EXCEPTION 'qualification retirement requires the exact report and settlement' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
