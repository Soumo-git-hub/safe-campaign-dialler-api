ALTER TABLE voice_events ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE voice_events ADD COLUMN IF NOT EXISTS simulated BOOLEAN NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS voice_events_workspace_idx ON voice_events(workspace_id, event_type, created_at);
