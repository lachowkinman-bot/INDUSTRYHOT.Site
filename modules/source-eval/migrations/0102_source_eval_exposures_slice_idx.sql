CREATE INDEX CONCURRENTLY IF NOT EXISTS source_eval_exposures_slice_idx ON source_eval_exposures (source_id, domain, country)
