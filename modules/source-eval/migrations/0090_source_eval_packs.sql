CREATE TABLE IF NOT EXISTS source_eval_packs (
  domain text NOT NULL,
  country text NOT NULL DEFAULT '',
  version text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (domain, country)
)
