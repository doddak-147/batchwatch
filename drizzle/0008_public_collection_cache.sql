CREATE TABLE public_collection_cache (
  id INTEGER PRIMARY KEY CHECK (id=1),
  observed_at INTEGER NOT NULL,
  published_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
