CREATE TABLE birbcrew_ts.coding_jobs (
  owner_id text NOT NULL,
  job_id uuid PRIMARY KEY,
  member_id uuid NOT NULL,
  state jsonb NOT NULL,
  instructions text,
  memory_snapshot jsonb NOT NULL,
  profile text NOT NULL,
  last_admission bigint NOT NULL DEFAULT 0 CHECK(last_admission>=0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,job_id),
  FOREIGN KEY(owner_id,member_id) REFERENCES birbcrew_ts.members(owner_id,member_id)
);
CREATE INDEX coding_jobs_owner ON birbcrew_ts.coding_jobs(owner_id,job_id);
CREATE TABLE birbcrew_ts.job_episodes (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  episode_id uuid PRIMARY KEY,
  predecessor uuid UNIQUE,
  manifest jsonb NOT NULL,
  checkpoint jsonb,
  UNIQUE(owner_id,job_id,episode_id),
  FOREIGN KEY(owner_id,job_id,predecessor) REFERENCES birbcrew_ts.job_episodes(owner_id,job_id,episode_id),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE TABLE birbcrew_ts.job_commands (
  owner_id text NOT NULL,
  command_id uuid NOT NULL,
  job_id uuid NOT NULL,
  device_id uuid NOT NULL,
  admission_sequence bigint NOT NULL CHECK(admission_sequence>0),
  payload jsonb NOT NULL,
  receipt jsonb NOT NULL,
  PRIMARY KEY(owner_id,command_id),
  UNIQUE(job_id,admission_sequence),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id),
  FOREIGN KEY(owner_id,device_id) REFERENCES birbcrew_ts.devices(owner_id,device_id)
);
CREATE TABLE birbcrew_ts.job_events (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  sequence bigint NOT NULL CHECK(sequence>0),
  event jsonb NOT NULL,
  PRIMARY KEY(job_id,sequence),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE TABLE birbcrew_ts.job_wakeups (
  owner_id text NOT NULL,
  job_id uuid PRIMARY KEY,
  revision bigint NOT NULL CHECK(revision>=0),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE TABLE birbcrew_ts.job_cards (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  card_id uuid PRIMARY KEY,
  version integer NOT NULL CHECK(version>0),
  body jsonb NOT NULL,
  closed_at timestamptz,
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE TABLE birbcrew_ts.job_artifacts (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  artifact_id uuid PRIMARY KEY,
  body jsonb NOT NULL,
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
-- A lease is bookkeeping, never permission to steal a workspace after its deadline.
-- Slots are seeded but not acquired until WP4's actual runtime gate passes.
CREATE TABLE birbcrew_ts.job_execution_slots (
  slot integer PRIMARY KEY CHECK(slot>0),
  job_id uuid UNIQUE REFERENCES birbcrew_ts.coding_jobs,
  generation bigint NOT NULL DEFAULT 0 CHECK(generation>=0),
  heartbeat_at timestamptz,
  termination_proven boolean NOT NULL DEFAULT true,
  CHECK(job_id IS NOT NULL OR termination_proven)
);
INSERT INTO birbcrew_ts.job_execution_slots(slot) VALUES(1),(2);

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.coding_jobs
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_episodes
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_commands
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_events
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_wakeups
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_cards
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_artifacts
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_execution_slots
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
