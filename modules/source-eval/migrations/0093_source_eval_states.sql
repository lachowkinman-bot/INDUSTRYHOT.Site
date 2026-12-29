CREATE TABLE IF NOT EXISTS source_eval_states (
  source_id text PRIMARY KEY,
  state text NOT NULL DEFAULT 'normal',
  reason text NOT NULL DEFAULT '',
  fail_streak integer NOT NULL DEFAULT 0,
  structural_streak integer NOT NULL DEFAULT 0,
  recovery_streak integer NOT NULL DEFAULT 0,
  last_probe_at timestamptz,
  next_probe_at timestamptz,
  override_by text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
)
