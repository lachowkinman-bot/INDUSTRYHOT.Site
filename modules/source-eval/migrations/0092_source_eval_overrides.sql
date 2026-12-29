CREATE TABLE IF NOT EXISTS source_eval_overrides (
  source_id text NOT NULL,
  field text NOT NULL,
  value jsonb NOT NULL,
  base_version text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, field)
)
