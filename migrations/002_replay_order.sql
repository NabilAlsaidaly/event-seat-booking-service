-- JSONB reorders object properties. Keep their original serialization order on replay.
ALTER TABLE replays ALTER COLUMN result TYPE json USING result::json;
