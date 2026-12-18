CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  concurrency_limit INTEGER NOT NULL CHECK (concurrency_limit > 0 AND concurrency_limit <= 10000),
  balance_seconds BIGINT NOT NULL DEFAULT 0 CHECK (balance_seconds >= 0),
  reserved_seconds BIGINT NOT NULL DEFAULT 0 CHECK (reserved_seconds >= 0 AND reserved_seconds <= balance_seconds),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone_number TEXT NOT NULL,
  normalized_phone_number TEXT NOT NULL,
  preferred_language TEXT NOT NULL CHECK (preferred_language IN ('en-IN','hi-IN','bn-IN','ta-IN','te-IN','mr-IN')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, normalized_phone_number)
);

CREATE TABLE IF NOT EXISTS dnc_entries (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  normalized_phone_number TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, normalized_phone_number)
);

CREATE TABLE IF NOT EXISTS campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  default_language TEXT NOT NULL CHECK (default_language IN ('en-IN','hi-IN','bn-IN','ta-IN','te-IN','mr-IN')),
  max_call_duration_seconds INTEGER NOT NULL CHECK (max_call_duration_seconds > 0 AND max_call_duration_seconds <= 3600),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0 AND max_attempts <= 10),
  status TEXT NOT NULL CHECK (status IN ('DRAFT','RUNNING','PAUSED','COMPLETED','CANCELLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS campaign_leads (
  campaign_id UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign_id, lead_id)
);

CREATE TABLE IF NOT EXISTS calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_id UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('PENDING','SCHEDULED','CLAIMED','DIALING','IN_PROGRESS','COMPLETED','FAILED_RETRYABLE','FAILED_FINAL','SKIPPED_DNC','SKIPPED_INSUFFICIENT_FUNDS','CANCELLED')),
  attempt_number INTEGER NOT NULL DEFAULT 0 CHECK (attempt_number >= 0),
  scheduled_at TIMESTAMPTZ NOT NULL,
  lease_expires_at TIMESTAMPTZ,
  lease_token UUID,
  reserved_seconds BIGINT NOT NULL DEFAULT 0 CHECK (reserved_seconds >= 0),
  charged_seconds BIGINT NOT NULL DEFAULT 0 CHECK (charged_seconds >= 0),
  language_used TEXT,
  provider_call_id TEXT,
  failure_code TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calls_due_idx ON calls(status, scheduled_at);
CREATE INDEX IF NOT EXISTS calls_workspace_active_idx ON calls(workspace_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS one_call_per_campaign_lead_idx ON calls(campaign_id, lead_id);

CREATE TABLE IF NOT EXISTS call_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id UUID NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  lease_token UUID NOT NULL UNIQUE,
  reserved_seconds BIGINT NOT NULL CHECK (reserved_seconds >= 0),
  provider_call_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('CLAIMED','DIALING','IN_PROGRESS','COMPLETED','FAILED','ABANDONED')),
  failure_code TEXT,
  placed_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  actual_duration_seconds BIGINT CHECK (actual_duration_seconds IS NULL OR actual_duration_seconds >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(call_id, attempt_number)
);

CREATE TABLE IF NOT EXISTS wallet_settlements (
  attempt_id UUID PRIMARY KEY REFERENCES call_attempts(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  reserved_seconds BIGINT NOT NULL CHECK (reserved_seconds >= 0),
  charged_seconds BIGINT NOT NULL CHECK (charged_seconds >= 0),
  anomaly_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  operation TEXT NOT NULL,
  response_status INTEGER,
  response_body JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, key)
);

CREATE TABLE IF NOT EXISTS jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id UUID NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  available_at TIMESTAMPTZ NOT NULL,
  claimed_at TIMESTAMPTZ,
  claimed_by TEXT,
  done_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_due_idx ON jobs(done_at, available_at);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_job_per_call_idx ON jobs(call_id) WHERE done_at IS NULL;

CREATE TABLE IF NOT EXISTS voice_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id UUID,
  turn_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  latency_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
