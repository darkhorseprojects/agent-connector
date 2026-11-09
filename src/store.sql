CREATE TABLE IF NOT EXISTS requests(
  id TEXT PRIMARY KEY,input_key TEXT NOT NULL UNIQUE,
  admission TEXT NOT NULL CHECK(json_valid(admission)),
  input TEXT NOT NULL CHECK(json_valid(input)),
  facts TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(facts)),
  created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE TABLE IF NOT EXISTS deliveries(
  request TEXT NOT NULL REFERENCES requests(id),key TEXT NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)),attempted_at INTEGER,message TEXT,
  error TEXT CHECK(error IS NULL OR json_valid(error)),PRIMARY KEY(request,key)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS delivery_message ON deliveries(message) WHERE message IS NOT NULL;
CREATE TABLE IF NOT EXISTS cursors(source TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
PRAGMA user_version=1;
