CREATE TABLE IF NOT EXISTS source_eval_feedback (
  article_id text PRIMARY KEY,
  verdict text NOT NULL,
  note text NOT NULL DEFAULT '',
  source_id text NOT NULL,
  domain text NOT NULL DEFAULT '',
  country text NOT NULL DEFAULT '',
  dimension text NOT NULL DEFAULT '',
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)
