CREATE TABLE IF NOT EXISTS source_eval_diagnoses (
  source_id text PRIMARY KEY,
  run_id bigint,
  state text NOT NULL,
  reason text NOT NULL DEFAULT '',
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  checked_at timestamptz NOT NULL DEFAULT now()
)
