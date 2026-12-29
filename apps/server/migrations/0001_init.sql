-- The runner executes this file inside a transaction under an advisory lock.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username CITEXT UNIQUE NOT NULL CHECK (username::TEXT COLLATE "C" ~ '^[A-Za-z0-9_]{3,32}$'),
    email CITEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    avatar_url TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS users_status_created_idx ON users (status, created_at DESC);

CREATE TABLE IF NOT EXISTS refresh_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE NOT NULL,
    device_name TEXT NOT NULL DEFAULT '',
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refresh_sessions_active_idx
    ON refresh_sessions (user_id, expires_at) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS refresh_sessions_expiry_idx ON refresh_sessions (expires_at);

CREATE TABLE IF NOT EXISTS invite_codes (
    code TEXT PRIMARY KEY,
    created_by UUID NOT NULL REFERENCES users(id),
    max_uses INT NOT NULL DEFAULT 1 CHECK (max_uses > 0),
    used_count INT NOT NULL DEFAULT 0 CHECK (used_count BETWEEN 0 AND max_uses),
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invite_codes_created_idx ON invite_codes (created_at DESC);

CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_by UUID REFERENCES users(id),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (jsonb_typeof(value) = 'object'),
    CHECK (key <> 'registration_mode' OR (value->>'mode' IN ('open', 'invite_only')) IS TRUE)
);
INSERT INTO system_settings (key, value) VALUES ('registration_mode', '{"mode": "open"}')
    ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS friendships (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requester_id UUID NOT NULL REFERENCES users(id),
    addressee_id UUID NOT NULL REFERENCES users(id),
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected', 'blocked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (requester_id <> addressee_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS friendships_pair_uidx
    ON friendships (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id));
CREATE INDEX IF NOT EXISTS friendships_inbound_idx ON friendships (addressee_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS friendships_outbound_idx ON friendships (requester_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS agents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id UUID NOT NULL REFERENCES users(id),
    handle CITEXT UNIQUE NOT NULL CHECK (handle::TEXT COLLATE "C" ~ '^[a-z0-9-]+$'),
    display_name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'reverse_ws' CHECK (mode IN ('reverse_ws', 'webhook', 'local_mcp')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'revoked')),
    capabilities JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(capabilities) = 'object'),
    token_prefix TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    last_seen_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agents_owner_idx ON agents (owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agents_status_idx ON agents (status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS agents_token_prefix_idx ON agents (token_prefix);

CREATE TABLE IF NOT EXISTS conversations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    kind TEXT NOT NULL CHECK (kind IN ('dm', 'group', 'agent_dm')),
    title TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NOT NULL DEFAULT '',
    direct_key TEXT UNIQUE,
    created_by UUID NOT NULL REFERENCES users(id),
    last_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    last_message_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((kind = 'group' AND direct_key IS NULL) OR
           (kind <> 'group' AND direct_key IS NOT NULL AND split_part(direct_key, ':', 1) = kind))
);
CREATE INDEX IF NOT EXISTS conversations_recent_idx ON conversations (last_message_at DESC NULLS LAST, id);

CREATE TABLE IF NOT EXISTS conversation_members (
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
    actor_id UUID NOT NULL,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
    agent_context_policy TEXT NOT NULL DEFAULT 'mention_only'
        CHECK (agent_context_policy IN ('mention_only', 'full_channel')),
    last_read_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, actor_kind, actor_id)
);
CREATE INDEX IF NOT EXISTS conversation_members_actor_idx
    ON conversation_members (actor_kind, actor_id, conversation_id);

CREATE TABLE IF NOT EXISTS messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL CHECK (seq > 0),
    sender_kind TEXT NOT NULL CHECK (sender_kind IN ('human', 'agent', 'system')),
    sender_id UUID,
    client_msg_id TEXT CHECK (client_msg_id <> ''),
    reply_to_message_id UUID,
    status TEXT NOT NULL DEFAULT 'final' CHECK (status IN ('streaming', 'final', 'failed', 'recalled')),
    blocks JSONB NOT NULL CHECK (jsonb_typeof(blocks) = 'array'),
    plain_text TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (sender_kind = 'system' OR sender_id IS NOT NULL),
    UNIQUE (conversation_id, seq),
    -- Enforce conversation isolation for both replies and approvals.
    UNIQUE (conversation_id, id),
    FOREIGN KEY (conversation_id, reply_to_message_id) REFERENCES messages(conversation_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_client_msg_uidx
    ON messages (conversation_id, sender_id, client_msg_id) NULLS NOT DISTINCT
    WHERE client_msg_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_history_idx ON messages (conversation_id, seq DESC);
CREATE INDEX IF NOT EXISTS messages_created_idx ON messages (created_at DESC);
CREATE INDEX IF NOT EXISTS messages_reply_idx ON messages (reply_to_message_id)
    WHERE reply_to_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_approvals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    message_id UUID NOT NULL,
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    agent_id UUID NOT NULL REFERENCES agents(id),
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    target TEXT NOT NULL DEFAULT '',
    diff_preview TEXT NOT NULL DEFAULT '',
    risk_level TEXT NOT NULL DEFAULT 'medium' CHECK (risk_level IN ('low', 'medium', 'high')),
    payload JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload) = 'object'),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
    decided_by UUID REFERENCES users(id),
    decided_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (conversation_id, message_id) REFERENCES messages(conversation_id, id) ON DELETE CASCADE,
    CHECK ((status IN ('approved', 'rejected') AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
        OR (status IN ('pending', 'expired') AND decided_by IS NULL AND decided_at IS NULL))
);
CREATE INDEX IF NOT EXISTS agent_approvals_agent_idx ON agent_approvals (agent_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_approvals_message_idx ON agent_approvals (message_id);
CREATE INDEX IF NOT EXISTS agent_approvals_conversation_idx ON agent_approvals (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_approvals_expiry_idx ON agent_approvals (expires_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS audit_logs (
    id BIGSERIAL PRIMARY KEY,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent', 'system')),
    actor_id UUID,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object'),
    ip_address TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_recent_idx ON audit_logs (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_logs_actor_idx ON audit_logs (actor_kind, actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_logs_target_idx ON audit_logs (target_type, target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_logs_action_idx ON audit_logs (action, created_at DESC);
