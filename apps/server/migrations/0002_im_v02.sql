-- The runner applies this migration and its ledger entry in one locked transaction.
CREATE SEQUENCE IF NOT EXISTS user_chat_no_fallback_seq START WITH 20000001;
CREATE SEQUENCE IF NOT EXISTS group_no_fallback_seq START WITH 80000001;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS bio TEXT NOT NULL DEFAULT '' CHECK (char_length(bio) <= 280),
    ADD COLUMN IF NOT EXISTS chat_no TEXT;

WITH base AS (
    SELECT EXISTS (SELECT 1 FROM users WHERE chat_no IS NOT NULL) AS has_existing
), missing AS (
    SELECT u.id,
           CASE
               WHEN b.has_existing THEN nextval('user_chat_no_fallback_seq')::TEXT
               ELSE (100000 + ROW_NUMBER() OVER (ORDER BY (u.role = 'owner') DESC, u.created_at ASC, u.id ASC))::TEXT
           END AS assigned_no
    FROM users u CROSS JOIN base b
    WHERE u.chat_no IS NULL
)
UPDATE users u
SET chat_no = m.assigned_no
FROM missing m
WHERE u.id = m.id;

ALTER TABLE users
    ALTER COLUMN chat_no SET DEFAULT nextval('user_chat_no_fallback_seq')::TEXT,
    ALTER COLUMN chat_no SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'users'::regclass AND conname = 'users_chat_no_format_chk'
    ) THEN
        ALTER TABLE users
            ADD CONSTRAINT users_chat_no_format_chk CHECK (chat_no ~ '^[1-9][0-9]{4,11}$');
    END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS users_chat_no_uidx ON users (chat_no);

ALTER TABLE friendships
    ADD COLUMN IF NOT EXISTS requester_remark TEXT NOT NULL DEFAULT '' CHECK (char_length(requester_remark) <= 64),
    ADD COLUMN IF NOT EXISTS addressee_remark TEXT NOT NULL DEFAULT '' CHECK (char_length(addressee_remark) <= 64);

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS announcement TEXT NOT NULL DEFAULT '' CHECK (char_length(announcement) <= 1000),
    ADD COLUMN IF NOT EXISTS disbanded_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS group_no TEXT;

UPDATE conversations
SET group_no = nextval('group_no_fallback_seq')::TEXT
WHERE kind = 'group' AND group_no IS NULL;

CREATE OR REPLACE FUNCTION assign_fallback_group_no() RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' AND NEW.kind = 'group' AND NEW.group_no IS NULL THEN
        NEW.group_no := nextval(format('%I.group_no_fallback_seq', TG_TABLE_SCHEMA))::TEXT;
    ELSIF TG_OP = 'UPDATE' AND OLD.kind = 'group' AND NEW.kind <> 'group' THEN
        NEW.group_no := NULL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS conversations_assign_group_no_trg ON conversations;
CREATE TRIGGER conversations_assign_group_no_trg
    BEFORE INSERT OR UPDATE ON conversations
    FOR EACH ROW
    EXECUTE FUNCTION assign_fallback_group_no();

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'conversations'::regclass AND conname = 'conversations_group_no_chk'
    ) THEN
        ALTER TABLE conversations
            ADD CONSTRAINT conversations_group_no_chk CHECK (
                (kind = 'group' AND group_no IS NOT NULL AND group_no ~ '^[1-9][0-9]{5,11}$')
                OR (kind <> 'group' AND group_no IS NULL)
            );
    END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS conversations_group_no_uidx
    ON conversations (group_no) WHERE group_no IS NOT NULL;

ALTER TABLE conversation_members
    ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS is_muted BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS hidden_before_seq BIGINT NOT NULL DEFAULT 0 CHECK (hidden_before_seq >= 0);

ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS recalled_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS message_reactions (
    message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL CHECK (char_length(emoji) BETWEEN 1 AND 16),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (message_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS message_reactions_msg_idx ON message_reactions (message_id, created_at);

CREATE TABLE IF NOT EXISTS attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    uploader_id UUID NOT NULL REFERENCES users(id),
    conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('image', 'file', 'avatar')),
    filename TEXT NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
    mime_type TEXT NOT NULL CHECK (char_length(mime_type) BETWEEN 1 AND 128),
    size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
    sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    storage_key TEXT UNIQUE NOT NULL,
    width INT CHECK (width IS NULL OR width > 0),
    height INT CHECK (height IS NULL OR height > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attachments_uploader_idx ON attachments (uploader_id, created_at DESC);
CREATE INDEX IF NOT EXISTS attachments_conv_idx
    ON attachments (conversation_id, created_at DESC) WHERE conversation_id IS NOT NULL;
