-- The runner applies this migration and its ledger entry in one locked transaction.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE INDEX IF NOT EXISTS messages_plain_text_trgm_idx
    ON messages USING gin (lower(plain_text) gin_trgm_ops)
    WHERE status <> 'recalled' AND plain_text <> '';
