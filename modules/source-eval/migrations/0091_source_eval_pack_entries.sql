CREATE TABLE IF NOT EXISTS source_eval_pack_entries (
  source_id text PRIMARY KEY,
  pack_domain text NOT NULL,
  pack_country text NOT NULL DEFAULT '',
  domain text NOT NULL,
  country text NOT NULL DEFAULT '',
  dimension text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active',
  pack_version text NOT NULL,
  source jsonb NOT NULL,
  conflicts jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
)
