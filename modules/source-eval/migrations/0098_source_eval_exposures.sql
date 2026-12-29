CREATE TABLE IF NOT EXISTS source_eval_exposures (
  id bigserial PRIMARY KEY,
  article_id text NOT NULL,
  surface text NOT NULL,
  bucket text NOT NULL,
  source_id text NOT NULL,
  domain text NOT NULL DEFAULT '',
  country text NOT NULL DEFAULT '',
  dimension text NOT NULL DEFAULT '',
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (article_id, surface, bucket)
)
