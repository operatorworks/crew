CREATE TABLE birbcrew_ts.job_watches (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  watch_id uuid PRIMARY KEY,
  binding_revision bigint NOT NULL CHECK(binding_revision>0),
  registration jsonb NOT NULL,
  registration_digest text NOT NULL CHECK(registration_digest ~ '^[a-f0-9]{64}$'),
  lifecycle text NOT NULL DEFAULT 'open' CHECK(lifecycle IN ('open','stopped','merged','closed_unmerged','replaced')),
  mode text NOT NULL DEFAULT 'watching' CHECK(mode IN ('watching','budget_wait')),
  revision bigint NOT NULL DEFAULT 0 CHECK(revision BETWEEN 0 AND 9007199254740991),
  read_sequence bigint NOT NULL DEFAULT 0 CHECK(read_sequence BETWEEN 0 AND 9007199254740991),
  active_read_id uuid,
  active_cycle_id uuid,
  head_sha text CHECK(head_sha ~ '^[a-f0-9]{40}$'),
  cache jsonb,
  observation_digest text CHECK(observation_digest ~ '^[a-f0-9]{64}$'),
  next_poll_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '60 seconds',
  last_success_at timestamptz,
  unchanged_count integer NOT NULL DEFAULT 0 CHECK(unchanged_count>=0),
  error_count integer NOT NULL DEFAULT 0 CHECK(error_count>=0),
  last_error text CHECK(last_error IN ('github_unavailable','rate_limited','malformed_response','binding','read_limit')),
  last_error_at timestamptz,
  coalesce_due_at timestamptz,
  retry_due_at timestamptz,
  budget_reset_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,job_id,watch_id),
  UNIQUE(owner_id,job_id,binding_revision),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE UNIQUE INDEX job_watches_one_open ON birbcrew_ts.job_watches(job_id) WHERE lifecycle='open';
CREATE INDEX job_watches_due ON birbcrew_ts.job_watches(next_poll_at) WHERE lifecycle='open';

CREATE TABLE birbcrew_ts.job_watch_reads (
  watch_id uuid NOT NULL REFERENCES birbcrew_ts.job_watches(watch_id),
  read_id uuid PRIMARY KEY,
  sequence bigint NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),
  purpose text NOT NULL CHECK(purpose IN ('poll','repair_dispatch','publication')),
  request jsonb NOT NULL,
  request_digest text NOT NULL CHECK(request_digest ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','applied','discarded')),
  observation_digest text CHECK(observation_digest ~ '^[a-f0-9]{64}$'),
  head_sha text CHECK(head_sha ~ '^[a-f0-9]{40}$'),
  remote_lifecycle text CHECK(remote_lifecycle IN ('open','merged','closed_unmerged')),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(watch_id,read_id),
  UNIQUE(watch_id,sequence),
  CHECK((state='reserved')=(completed_at IS NULL))
);
ALTER TABLE birbcrew_ts.job_watches ADD FOREIGN KEY(watch_id,active_read_id) REFERENCES birbcrew_ts.job_watch_reads(watch_id,read_id);

CREATE TABLE birbcrew_ts.job_watch_cycles (
  watch_id uuid NOT NULL REFERENCES birbcrew_ts.job_watches(watch_id),
  cycle_id uuid PRIMARY KEY,
  cause_kind text NOT NULL CHECK(cause_kind IN ('observation','retry','budget_reset','owner_batch')),
  cause_key text NOT NULL CHECK(octet_length(cause_key) BETWEEN 1 AND 256),
  read_id uuid NOT NULL,
  head_sha text NOT NULL CHECK(head_sha ~ '^[a-f0-9]{40}$'),
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','cancel_requested','completed','timed_out','token_limit','tool_limit','recovery_required','cancelled')),
  consumed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline timestamptz NOT NULL DEFAULT clock_timestamp()+interval '20 minutes',
  max_tokens integer NOT NULL DEFAULT 64000 CHECK(max_tokens BETWEEN 1 AND 64000),
  max_tools integer NOT NULL DEFAULT 100 CHECK(max_tools BETWEEN 1 AND 100),
  reserved_tokens integer NOT NULL DEFAULT 0 CHECK(reserved_tokens BETWEEN 0 AND max_tokens),
  reserved_tools integer NOT NULL DEFAULT 0 CHECK(reserved_tools BETWEEN 0 AND max_tools),
  push_operation_id uuid,
  finished_at timestamptz,
  UNIQUE(watch_id,cycle_id),
  UNIQUE(watch_id,cause_key),
  UNIQUE(watch_id,read_id),
  FOREIGN KEY(watch_id,read_id) REFERENCES birbcrew_ts.job_watch_reads(watch_id,read_id)
);
CREATE INDEX job_watch_cycles_budget ON birbcrew_ts.job_watch_cycles(watch_id,consumed_at) WHERE cause_kind<>'owner_batch';
ALTER TABLE birbcrew_ts.job_watches ADD FOREIGN KEY(watch_id,active_cycle_id) REFERENCES birbcrew_ts.job_watch_cycles(watch_id,cycle_id);

CREATE TABLE birbcrew_ts.job_watch_findings (
  watch_id uuid NOT NULL REFERENCES birbcrew_ts.job_watches(watch_id),
  key_digest text NOT NULL CHECK(key_digest ~ '^[a-f0-9]{64}$'),
  feed text NOT NULL CHECK(feed IN ('review','inline','conversation','check','status')),
  external_id bigint NOT NULL CHECK(external_id BETWEEN 1 AND 9007199254740991),
  content_digest text NOT NULL CHECK(content_digest ~ '^[a-f0-9]{64}$'),
  family_digest text NOT NULL CHECK(family_digest ~ '^[a-f0-9]{64}$'),
  head_sha text NOT NULL CHECK(head_sha ~ '^[a-f0-9]{40}$'),
  classification text NOT NULL CHECK(classification IN ('feedback','failed_ci','informational','self_comment')),
  source jsonb NOT NULL,
  updated_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolution text NOT NULL DEFAULT 'pending' CHECK(resolution IN ('pending','addressed','superseded','recovery_required')),
  evidence jsonb,
  active_cycle_id uuid,
  PRIMARY KEY(watch_id,key_digest),
  FOREIGN KEY(watch_id,active_cycle_id) REFERENCES birbcrew_ts.job_watch_cycles(watch_id,cycle_id),
  CHECK((resolution='pending')=(evidence IS NULL))
);
CREATE INDEX job_watch_findings_pending ON birbcrew_ts.job_watch_findings(watch_id,first_seen_at) WHERE resolution='pending' AND active_cycle_id IS NULL;
CREATE INDEX job_watch_findings_source ON birbcrew_ts.job_watch_findings(watch_id,feed,external_id,content_digest);
CREATE INDEX job_watch_findings_family ON birbcrew_ts.job_watch_findings(watch_id,family_digest);
CREATE TABLE birbcrew_ts.job_watch_cycle_findings (
  watch_id uuid NOT NULL,
  cycle_id uuid NOT NULL,
  key_digest text NOT NULL,
  PRIMARY KEY(cycle_id,key_digest),
  FOREIGN KEY(watch_id,cycle_id) REFERENCES birbcrew_ts.job_watch_cycles(watch_id,cycle_id),
  FOREIGN KEY(watch_id,key_digest) REFERENCES birbcrew_ts.job_watch_findings(watch_id,key_digest)
);
CREATE TABLE birbcrew_ts.job_watch_budget_reservations (
  cycle_id uuid NOT NULL REFERENCES birbcrew_ts.job_watch_cycles(cycle_id),
  reservation_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('model','tool','push')),
  amount integer NOT NULL CHECK(amount>0),
  PRIMARY KEY(cycle_id,reservation_id,kind)
);
CREATE TABLE birbcrew_ts.job_watch_wakeups (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  watch_id uuid PRIMARY KEY,
  revision bigint NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
  FOREIGN KEY(owner_id,job_id,watch_id) REFERENCES birbcrew_ts.job_watches(owner_id,job_id,watch_id)
);
CREATE TABLE birbcrew_ts.job_watch_notifications (
  watch_id uuid NOT NULL REFERENCES birbcrew_ts.job_watches(watch_id),
  kind text NOT NULL CHECK(kind IN ('budget_wait','github_unavailable','merged','closed_unmerged')),
  episode text NOT NULL CHECK(octet_length(episode) BETWEEN 1 AND 256),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  PRIMARY KEY(watch_id,kind,episode)
);

-- A service watch cannot create a Native operation merely to exclude it from
-- publication history. Validate the whole acknowledged history instead.
CREATE FUNCTION birbcrew_ts.job_watch_registration(owner_key text,job_key uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE job birbcrew_ts.coding_jobs; binding birbcrew_ts.job_repository_bindings; registration jsonb; prepared jsonb; generation_key bigint;
BEGIN
  SELECT * INTO job FROM birbcrew_ts.coding_jobs WHERE owner_id=owner_key AND job_id=job_key FOR UPDATE;
  IF NOT FOUND OR job.state->>'desired'='stopped' OR job.state->>'work' IN ('merged','closed_unmerged') THEN RETURN NULL; END IF;
  SELECT * INTO binding FROM birbcrew_ts.job_repository_bindings WHERE owner_id=owner_key AND job_id=job_key ORDER BY revision DESC LIMIT 1;
  SELECT generation INTO generation_key FROM birbcrew_ts.job_execution_authority WHERE owner_id=owner_key AND job_id=job_key;
  IF binding.revision IS NULL OR generation_key IS NULL THEN RETURN NULL; END IF;
  registration:=birbcrew_ts.job_publication_registration_history(owner_key,job_key,generation_key,NULL);
  IF registration IS NULL OR registration='null'::jsonb THEN RETURN NULL; END IF;
  SELECT prepared_json::jsonb INTO prepared FROM birbcrew_ts.job_operations
    WHERE owner_id=owner_key AND job_id=job_key AND operation_id=(registration#>>'{producer,operationId}')::uuid;
  RETURN jsonb_build_object('ownerId',owner_key,'jobId',job_key,'bindingRevision',binding.revision,
    'authorizationDigest',binding.record->'scopeDigest','publication',registration,
    'binding',jsonb_build_object('repository',binding.record->'repository','jobId',job_key,'head',prepared#>'{recipe,plan,head}',
      'base',prepared#>'{recipe,plan,base}','registration',registration->'identity'));
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_watch_registration(text,uuid) FROM PUBLIC;

DO $$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY['job_watches','job_watch_reads','job_watch_cycles','job_watch_findings','job_watch_cycle_findings',
    'job_watch_budget_reservations','job_watch_wakeups','job_watch_notifications'] LOOP
    EXECUTE format('CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.%I FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation()',name);
  END LOOP;
END $$;
