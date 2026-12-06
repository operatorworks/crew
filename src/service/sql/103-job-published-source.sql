-- PR metadata may describe only the acknowledged published qualified tip.
-- A fresh remote SHA observation cannot replace the original push's full ACK.
CREATE FUNCTION birbcrew_ts.job_published_publication_source(owner_key text,job_key uuid,current_generation bigint,commit_key uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE source jsonb;
BEGIN
  source:=birbcrew_ts.job_publication_source(owner_key,job_key,current_generation,commit_key,NULL);
  IF NOT COALESCE(source->'baseline'->>'kind'='push'
    AND source#>'{baseline,tree,sourceTree,commit}'=source#>'{commit,facts,commit}'
    AND source#>'{baseline,tree,sourceTree,gitTree}'=source#>'{commit,facts,tree}',false) THEN
    RAISE EXCEPTION 'metadata requires an acknowledged published qualified tip' USING ERRCODE='23514';
  END IF;
  RETURN source;
END $$;
