CREATE TABLE IF NOT EXISTS source_eval_candidates (
  id bigserial PRIMARY KEY,
  url text NOT NULL,
  kind text NOT NULL,
  title text NOT NULL DEFAULT '',
  channel text NOT NULL,
  status text NOT NULL DEFAULT 'candidate',
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  probe jsonb NOT NULL DEFAULT '{}'::jsonb,
  domain text NOT NULL DEFAULT '',
  country text NOT NULL DEFAULT '',
  dimension text NOT NULL DEFAULT '',
  requires_key boolean NOT NULL DEFAULT false,
  source_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (url, kind)
)
