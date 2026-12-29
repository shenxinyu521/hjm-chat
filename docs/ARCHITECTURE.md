# HJM·CHAT 系统架构蓝图（ARCHITECTURE.md）

本文档定义 **HJM·CHAT** 的领域模型、数据架构、实时通信协议、开放 Agent 接入协议（HAP）、桌面端架构及治理底座，作为 v0.1 与后续迭代的权威技术蓝图。

---

## 1. 核心架构原则

1. **统一主体模型（Unified Actor Model）**
   - 会话中的参与者抽象为 `Actor (actor_kind: "human" | "agent", actor_id: UUID)`。
   - 真人与 Agent 共享同一套单聊、群聊、消息序列、`@提及`、回复与已读机制；Agent 额外携带能力声明（`capabilities`）与上下文授权策略（`agent_context_policy`）。
2. **可靠有序与断线补偿（Reliable IM Core）**
   - 每条消息归属会话内单调递增 `seq`，由 PostgreSQL 事务原子分配。
   - 发送侧携带 `client_msg_id` 实现幂等去重；接收侧通过 `after_seq` 增量拉取补齐断线期间遗漏消息。
3. **零信任 Agent 边界（Zero-Trust Agent Boundary）**
   - 群聊中的 Agent 默认策略为 `mention_only`：仅在消息显式 `@handle` 提及该 Agent 时，网关才向其投递当前消息 + 受限最近上下文窗口（默认最近 12 条）。
   - 任何高危操作通过 **Human-in-the-Loop（HITL）审批卡片（`action_card`）** 闭环，审批状态由服务端持久化、校验合法真人权限、记入 `audit_logs` 后再回调 Agent。
4. **开放三模 Agent 接入（HAP: HJM Agent Protocol）**
   - **Mode 1 · 反向 WebSocket（v0.1 核心）**：任意内网服务器、云主机、个人设备上的 Agent 携带 `Agent Token` 主动连接 `wss://<host>/ws/agent`，无需公网 IP 或端口映射即可实时收发、流式回复与发起审批。
   - **Mode 2 · 本地 MCP / 进程桥接（v0.2）**：运行在 macOS 客户端 Tauri Rust 层，直连本机 MCP Server（如笔记软件、文件系统），隐私数据可不出本机。
   - **Mode 3 · 标准模型 / Webhook 适配（v0.1 SDK 示范，v0.2 内置配置）**：对接 OpenAI-compatible 模型接口或外部 HTTP Webhook。
5. **治理与扩展前瞻**
   - 后端从 Phase 0/v0.1 原生包含 RBAC（`owner`/`admin`/`member`）、邀请准入、Agent Token 吊销、操作审计表 `audit_logs` 与 `/api/v1/admin/*` 接口域；v0.2 独立推出 Web 管理后台 `apps/admin`。

---

## 2. 系统拓扑

```mermaid
flowchart LR
    subgraph macOS["macOS 桌面端 (apps/desktop)"]
        UI["React 19 + TS + Tailwind v4<br/>(Scheme C 视觉体系)"]
        RUST["Tauri v2 Rust 原生层<br/>Vibrancy / Keychain / 本地桥接"]
        UI <--> RUST
    end

    subgraph Admin["Web 管理后台 (apps/admin, v0.2)"]
        ADMINUI["React + TS Admin UI"]
    end

    subgraph Server["Go 1.27 服务端 (apps/server)"]
        API["REST API (Chi)<br/>/api/v1/* & /api/v1/admin/*"]
        CWS["Client WS Gateway<br/>/ws/client"]
        AWS["Agent HAP Gateway<br/>/ws/agent"]
        BUS["Pluggable EventBus<br/>(Memory / Redis PubSub)"]
        SVC["Domain Services<br/>Auth / IM / Agent / Approval / Audit"]
        PG[("PostgreSQL 16<br/>事务存储 + JSONB Blocks")]

        API --> SVC
        CWS <--> BUS
        AWS <--> BUS
        CWS --> SVC
        AWS --> SVC
        SVC --> PG
        SVC --> BUS
    end

    subgraph Agents["开放外部 Agent 生态"]
        AG1["服务器 Agent (NAT 内网)"]
        AG2["工具/笔记 Agent"]
        AG3["LLM 助手 Agent"]
    end

    UI <-->|"HTTPS REST + WSS /ws/client"| API
    UI <-->|"WSS /ws/client"| CWS
    ADMINUI <-->|"HTTPS /api/v1/admin/*"| API
    AG1 & AG2 & AG3 <-->|"反向长连接 WSS /ws/agent (agent-sdk)"| AWS
```

---

## 3. PostgreSQL 16 核心数据模型（v0.1）

所有主键优先采用 `UUID`（`gen_random_uuid()`），审计表采用 `BIGSERIAL`；时间统一 `TIMESTAMPTZ`。

### 3.1 身份、准入与系统配置
- **`users`**
  - `id UUID PK`
  - `username CITEXT UNIQUE NOT NULL`（3-32 字符，字母数字下划线）
  - `email CITEXT UNIQUE NOT NULL`
  - `display_name TEXT NOT NULL`
  - `avatar_url TEXT NOT NULL DEFAULT ''`
  - `password_hash TEXT NOT NULL`
  - `role TEXT NOT NULL DEFAULT 'member'`（`owner | admin | member`）
  - `status TEXT NOT NULL DEFAULT 'active'`（`active | suspended`）
  - `created_at TIMESTAMPTZ`, `updated_at TIMESTAMPTZ`
- **`refresh_sessions`**
  - `id UUID PK`, `user_id UUID FK -> users(id) ON DELETE CASCADE`
  - `token_hash TEXT UNIQUE NOT NULL`
  - `device_name TEXT NOT NULL DEFAULT ''`
  - `expires_at TIMESTAMPTZ NOT NULL`, `revoked_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ`
- **`invite_codes`**
  - `code TEXT PK`, `created_by UUID FK -> users(id)`, `max_uses INT NOT NULL DEFAULT 1`, `used_count INT NOT NULL DEFAULT 0`, `expires_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ`
- **`system_settings`**
  - `key TEXT PK`, `value JSONB NOT NULL`, `updated_by UUID`, `updated_at TIMESTAMPTZ`
  - 预置项：`registration_mode` = `{"mode": "open"}`（可切换 `invite_only`）。

### 3.2 好友与 Agent 实体
- **`friendships`**
  - `id UUID PK`, `requester_id UUID FK -> users(id)`, `addressee_id UUID FK -> users(id)`
  - `status TEXT NOT NULL`（`pending | accepted | rejected | blocked`）
  - `created_at`, `updated_at`
  - 唯一索引防止重复双向请求（按规范化用户对唯一或 `(requester_id, addressee_id)` 唯一 + 业务层双向校验）。
- **`agents`**
  - `id UUID PK`, `owner_user_id UUID FK -> users(id)`
  - `handle CITEXT UNIQUE NOT NULL`（如 `ops-agent`，用于 `@ops-agent` 路由，仅小写字母/数字/连字符）
  - `display_name TEXT NOT NULL`, `description TEXT NOT NULL DEFAULT ''`, `avatar_url TEXT NOT NULL DEFAULT ''`
  - `mode TEXT NOT NULL DEFAULT 'reverse_ws'`（`reverse_ws | webhook | local_mcp`）
  - `status TEXT NOT NULL DEFAULT 'active'`（`active | disabled | revoked`）
  - `capabilities JSONB NOT NULL DEFAULT '{}'`（示例：`{"streaming": true, "approvals": true, "commands": [{"name": "status", "description": "查看节点状态"}]}`）
  - `token_prefix TEXT NOT NULL`, `token_hash TEXT UNIQUE NOT NULL`
  - `last_seen_at TIMESTAMPTZ`, `created_at`, `updated_at`

### 3.3 会话、成员与消息
- **`conversations`**
  - `id UUID PK`, `kind TEXT NOT NULL`（`dm | group | agent_dm`）
  - `title TEXT NOT NULL DEFAULT ''`, `avatar_url TEXT NOT NULL DEFAULT ''`
  - `direct_key TEXT UNIQUE`（单聊去重键：`dm:<minUUID>:<maxUUID>` 或 `agent_dm:<userUUID>:<agentUUID>`，群聊为 `NULL`）
  - `created_by UUID FK -> users(id)`
  - `last_seq BIGINT NOT NULL DEFAULT 0`, `last_message_at TIMESTAMPTZ`
  - `created_at`, `updated_at`
- **`conversation_members`**
  - `conversation_id UUID FK -> conversations(id) ON DELETE CASCADE`
  - `actor_kind TEXT NOT NULL`（`human | agent`）
  - `actor_id UUID NOT NULL`
  - `role TEXT NOT NULL DEFAULT 'member'`（`owner | admin | member`）
  - `agent_context_policy TEXT NOT NULL DEFAULT 'mention_only'`（`mention_only | full_channel`）
  - `last_read_seq BIGINT NOT NULL DEFAULT 0`
  - `joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
  - `PRIMARY KEY (conversation_id, actor_kind, actor_id)`
- **`messages`**
  - `id UUID PK`, `conversation_id UUID FK -> conversations(id) ON DELETE CASCADE`
  - `seq BIGINT NOT NULL`
  - `sender_kind TEXT NOT NULL`（`human | agent | system`）
  - `sender_id UUID`（`system` 可为空）
  - `client_msg_id TEXT`（客户端幂等键）
  - `reply_to_message_id UUID FK -> messages(id)`
  - `status TEXT NOT NULL DEFAULT 'final'`（`streaming | final | failed | recalled`）
  - `blocks JSONB NOT NULL`（结构化 Rich Blocks 数组）
  - `plain_text TEXT NOT NULL DEFAULT ''`（供预览、提及解析与检索）
  - `created_at`, `updated_at`
  - 索引：`UNIQUE (conversation_id, seq)`；`UNIQUE (conversation_id, sender_id, client_msg_id) WHERE client_msg_id IS NOT NULL`；`(conversation_id, seq DESC)`。

### 3.4 审批与安全审计
- **`agent_approvals`**
  - `id UUID PK`
  - `message_id UUID FK -> messages(id) ON DELETE CASCADE`
  - `conversation_id UUID FK -> conversations(id) ON DELETE CASCADE`
  - `agent_id UUID FK -> agents(id)`
  - `title TEXT NOT NULL`, `description TEXT NOT NULL DEFAULT ''`
  - `target TEXT NOT NULL DEFAULT ''`, `diff_preview TEXT NOT NULL DEFAULT ''`
  - `risk_level TEXT NOT NULL DEFAULT 'medium'`（`low | medium | high`）
  - `payload JSONB NOT NULL DEFAULT '{}'`
  - `status TEXT NOT NULL DEFAULT 'pending'`（`pending | approved | rejected | expired`）
  - `decided_by UUID FK -> users(id)`, `decided_at TIMESTAMPTZ`, `expires_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ`
- **`audit_logs`**
  - `id BIGSERIAL PK`
  - `actor_kind TEXT NOT NULL`, `actor_id UUID`
  - `action TEXT NOT NULL`（如 `admin.user.suspend`, `admin.agent.revoke`, `approval.approved`, `agent.token.rotate`）
  - `target_type TEXT NOT NULL`, `target_id TEXT NOT NULL`
  - `metadata JSONB NOT NULL DEFAULT '{}'`, `ip_address TEXT NOT NULL DEFAULT ''`
  - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

---

## 4. 结构化消息块契约（Rich Message Blocks）

每条消息的 `blocks` 为有序 JSON 数组，前端按 `type` 渲染为原生高质量组件：

```json
[
  {
    "type": "thinking",
    "id": "blk_1",
    "summary": "已完成 2 次只读检查 · 耗时 0.8s",
    "steps": ["ssh.read_file('prod-hk-01') -> 200 OK"],
    "collapsed": true
  },
  {
    "type": "tool_call",
    "id": "blk_2",
    "name": "nginx.validate_diff",
    "status": "succeeded",
    "input_preview": "proxy_read_timeout: 60s -> 300s",
    "output_preview": "syntax is ok"
  },
  {
    "type": "markdown",
    "id": "blk_3",
    "text": "建议将 `proxy_read_timeout` 调整为 `300s` 并平滑重载。"
  },
  {
    "type": "action_card",
    "id": "blk_4",
    "approval_id": "uuid",
    "title": "高危操作审批 · 生产节点配置重载",
    "target": "prod-hk-01 · /etc/nginx/conf.d/hjm-ws.conf",
    "diff_preview": "- proxy_read_timeout 60s;\n+ proxy_read_timeout 300s;",
    "risk_level": "high",
    "status": "pending",
    "approve_label": "批准并执行",
    "reject_label": "拒绝"
  },
  {
    "type": "embed_card",
    "id": "blk_5",
    "title": "架构思考 / IM-可靠投递备忘.md",
    "subtitle": "更新于 3 天前",
    "badge": "本地 MCP"
  }
]
```

---

## 5. 实时通信协议（WebSocket）

所有 WebSocket 帧统一 JSON Envelope：
```json
{
  "type": "event.name",
  "req_id": "optional-client-correlation-id",
  "ts": "2026-12-29T14:50:00Z",
  "payload": {}
}
```

### 5.1 客户端网关 (`/ws/client`)
- **鉴权**：连接建立后 5 秒内由客户端首帧发送 `auth` `{ "access_token": "..." }`，验证通过返回 `auth.ok` `{ "user": ..., "online_agents": [...] }`（避免 JWT 暴露在 URL Query 与代理日志中）。
- **保活**：客户端每 25s 发送 `ping`，服务端回复 `pong`；超时 60s 断开并清理在线状态。
- **核心帧**：
  - `message.send` → 服务端事务落库分配 `seq`，回复发件人 `message.ack`，广播成员 `message.created`；若触发 Agent（单聊 `agent_dm` 或群聊 `@handle` / `full_channel`），异步路由给 Agent Gateway。
  - `conversation.sync` `{ conversation_id, after_seq, limit }` → 返回增量 `messages` 实现无缝断线补偿。
  - `conversation.read` `{ conversation_id, read_seq }` → 更新 `last_read_seq` 并通知会话成员 `conversation.read.updated`。
  - `typing.update` `{ conversation_id, is_typing }` → 广播 `typing.updated`（节流，不落库）。
  - `approval.decide` `{ approval_id, decision }` → 原子更新审批状态、更新关联消息内 `action_card` 状态、写 `audit_logs`、广播 `approval.updated` 并投递 `event.approval.decided` 给对应 Agent。
  - **流式帧（Server → Client）**：
    - `message.stream.start` `{ message_id, conversation_id, seq, sender_kind, sender_id }`
    - `message.stream.delta` `{ message_id, conversation_id, block_id, op: "append_markdown" | "upsert_block", delta?: string, block?: Block }`
    - `message.stream.end` `{ message_id, conversation_id, status: "final" | "failed", blocks: Block[], plain_text: string }`

### 5.2 HJM Agent 反向长连接网关 (`/ws/agent`, HAP v1)
- **鉴权**：HTTP Upgrade 请求头携带 `Authorization: Bearer hjm_ag_<token>`（或首帧 `agent.auth`），校验 `token_hash` 与 `status == 'active'`，更新 `agents.last_seen_at` 并广播该 Agent 上线状态。
- **核心帧**：
  - Agent → Server：`agent.hello`（上报 `capabilities`、支持的 `/` 指令）、`ping`、`stream.start`、`stream.delta`、`stream.end`、`message.send`、`approval.request`（创建持久化 `agent_approvals` 记录并以 `action_card` 块发入会话）。
  - Server → Agent：`agent.welcome`、`pong`、`event.message`（包含触发消息、是否 `@提及`、按策略裁剪后的 `context_messages`）、`event.approval.decided`（包含 `approval_id`、`decision`、`decided_by`、`payload`）。
  - **强治理能力**：管理员吊销 Token 或禁用 Agent 时，网关立即向对应活跃 WS 连接发送 `agent.kicked` 并关闭连接。

---

## 6. REST API 路由总览 (`/api/v1`)

- **健康检查**：`GET /healthz`
- **认证**：`POST /auth/register`、`POST /auth/login`、`POST /auth/refresh`、`POST /auth/logout`、`GET /auth/me`
- **好友**：`GET /users/search?q=`、`GET /friends`、`GET /friends/requests`、`POST /friends/requests`、`POST /friends/requests/{id}/accept`、`POST /friends/requests/{id}/reject`
- **会话与消息**：`GET /conversations`、`POST /conversations/dm`、`POST /conversations/agent-dm`、`POST /conversations/group`、`POST /conversations/{id}/members`、`DELETE /conversations/{id}/members/{actorKind}/{actorId}`、`PATCH /conversations/{id}/members/agent/{agentId}/policy`、`GET /conversations/{id}/messages?after_seq=&before_seq=&limit=`、`POST /conversations/{id}/messages`
- **Agent 管理**：`GET /agents`、`POST /agents`、`PATCH /agents/{id}`、`POST /agents/{id}/rotate-token`、`DELETE /agents/{id}`
- **审批**：`POST /approvals/{id}/decide`
- **管理治理 (`/api/v1/admin/*`, RBAC `owner|admin`)**：
  - `GET /admin/overview`（用户数、在线连接数、在线 Agent 数、今日消息数）
  - `GET /admin/users`、`PATCH /admin/users/{id}/status`
  - `GET /admin/invites`、`POST /admin/invites`
  - `GET /admin/agents`、`POST /admin/agents/{id}/revoke`
  - `GET /admin/audit-logs`
  - `GET /admin/settings`、`PATCH /admin/settings`

---

## 7. 分阶段交付路线图

- **Stage 0（单轨基建与契约冻结）**：Monorepo 脚手架、`contracts/` 契约文件、`packages/protocol`、`apps/server` Go 最小可编译骨架与 PG 迁移、`apps/desktop` Tauri v2 + React/Tailwind 骨架。
- **v0.1（四轨并行 → 完整 IM + 开放 Agent 闭环 + 一线 macOS 客户端）**：
  - **Track A**：Go 服务端核心 IM（Auth、好友、会话、消息有序落库、Client WS 断线补偿、Admin RBAC 底座）。
  - **Track B**：Go Agent HAP Gateway + 审批闭环 + `packages/agent-sdk` + `examples/demo-agents`。
  - **Track C**：Tauri v2 macOS 原生壳（自定义无边框红绿灯标题栏、毛玻璃 Vibrancy、深浅色系统同步、`platform.ts` 浏览器降级桥）。
  - **Track D**：React 19 一线高审美主界面（方案 C 完整 Design Token、三栏自适应、流式 Markdown/代码/思考折叠/审批卡片、`⌘K` 命令面板、Agent 管理与极简 Admin 治理抽屉）。
- **v0.2（生态与深度原生升级）**：独立 Web 管理后台 `apps/admin`、Tauri Rust 本地 MCP 宿主桥接、本地 SQLite+FTS5 全文搜索、macOS Keychain、系统通知、富媒体文件上传、Thread 话题回复、Redis Pub/Sub 多节点集群适配器。
