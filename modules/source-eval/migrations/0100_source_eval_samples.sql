CREATE TABLE IF NOT EXISTS source_eval_samples (
  day date NOT NULL,
  domain text NOT NULL,
  article_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, domain, article_id)
)
