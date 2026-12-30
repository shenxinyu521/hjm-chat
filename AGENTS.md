# HJM·CHAT 工程与协作规范（AGENTS.md）

本文档是 **HJM·CHAT** 仓库的**工程单一事实源**。所有 Codex 会话与开发者在改动代码前必须阅读并严格遵守本文档、[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 及 [`docs/DESIGN_SYSTEM.md`](docs/DESIGN_SYSTEM.md)。

---

## 1. 产品与架构总览

**HJM·CHAT** 是一款面向 macOS 优先的**一线高水平、高审美多人即时通讯（IM）+ 开放 AI/Agent 融合平台**。
- **核心定位**：首先是一款极快、极克制、高可靠的现代聊天软件；同时把「真人用户」与「外部/本地 Agent」统一为同一领域模型下的一等公民（Unified Actor Model）。
- **核心技术栈**：
  - **服务端 (`apps/server`)**：`Go 1.27+`、`chi`、`coder/websocket`、`pgx/v5`、`PostgreSQL 16`、可插拔 `EventBus`（内存默认 / Redis PubSub 可扩展）。
  - **macOS 桌面端 (`apps/desktop`)**：`Tauri v2 (Rust)` 原生壳 + `React 19` + `TypeScript` + `Vite` + `Tailwind CSS v4` + `Zustand` + `Radix UI`。
  - **共享契约 (`contracts/` & `packages/protocol`)**：OpenAPI 3.1 + JSON Schema（REST / Client WS / Agent HAP 协议单一事实源）。
  - **官方 Agent SDK (`packages/agent-sdk`)**：TypeScript SDK，供任意远程服务器/本地工具快速通过反向 WebSocket（HAP）接入。
  - **管理后台 (`apps/admin`)**：独立 Web 端治理后台（v0.1 先在 Go 端落齐 RBAC + `/api/v1/admin/*` + 审计底座，v0.2 上线完整独立 Web UI）。

---

## 2. 本机运行环境与工具链硬性前提（必读）

> **关键警告**：当前 macOS 开发机默认 PATH 中可能优先命中旧版 nvm `Node v14.18.0`，会导致 `pnpm` / Vite / TypeScript 报错。
> **任何终端命令执行前，必须先显式注入以下 PATH：**

```bash
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
```

验证基线：
- **Go**：`go version` ≥ `go1.27`（当前本机 `go1.27.5 darwin/arm64`）
- **Node.js**：`node -v` ≥ `v22`（`/opt/homebrew/bin/node`）
- **包管理器**：**仅允许使用 `pnpm`**（严禁使用 `npm install` / `yarn` 产生冲突锁文件）
- **Rust / Cargo**：`stable` 工具链（`~/.cargo/bin/cargo`）
- **PostgreSQL 16**：本机 Homebrew 服务运行中（`localhost:5432`）
  - 开发库：`DATABASE_URL=postgres://nice@localhost:5432/hjm_chat?sslmode=disable`
  - 测试库：`TEST_DATABASE_URL=postgres://nice@localhost:5432/hjm_chat_test?sslmode=disable`
  - **严禁测试代码写入或清空开发库 `hjm_chat`**，所有集成测试必须仅操作 `TEST_DATABASE_URL`（或独立临时 schema）。

---

## 3. 目录与模块边界

```text
HJM·CHAT/
├── AGENTS.md                        # 本规范文档
├── docs/
│   ├── ARCHITECTURE.md              # 领域模型、PG 表结构、REST/WS/HAP 协议蓝图
│   └── DESIGN_SYSTEM.md             # 视觉体系（方案 C：深色 Linear + 浅色 Apple）与红线
├── contracts/                       # 【单一契约源】OpenAPI + WS/Agent/Blocks JSON Schema
├── packages/
│   ├── protocol/                    # TS 类型与 Zod 运行时校验（严格与 contracts/ 对齐）
│   └── agent-sdk/                   # 官方 TypeScript Agent SDK（反向 WebSocket 客户端）
├── apps/
│   ├── server/                      # Go 1.27 后端服务（REST + Client WS + Agent WS + Admin）
│   ├── desktop/                     # Tauri v2 (src-tauri/) + React 19/TS 前端 (src/)
│   └── admin/                       # 独立 Web 管理后台占位（v0.2 完整实现）
└── examples/
    └── demo-agents/                 # 验收用参考 Agent（审批演示 / LLM 适配演示）
```

---

## 4. 工程红线与编码规范

### 4.1 契约先行（Contract-First）
- 严禁在前端或后端私自发明未写入 `contracts/` 和 `packages/protocol` 的接口字段或 WebSocket 帧类型。
- 任何协议变更必须先更新契约定义，同步两侧类型与测试。

### 4.2 Go 后端规范 (`apps/server`)
- 分层清晰：`cmd/server`（入口）→ `internal/httpapi` / `internal/ws`（传输层）→ `internal/service`（业务领域层）→ `internal/store`（PostgreSQL 持久化层）。
- 数据库访问：使用 `pgx/v5` 连接池 + 参数化 SQL，**严禁字符串拼接 SQL**；所有表结构变更通过 `apps/server/migrations/` 编号 SQL 脚本管理，支持幂等自动迁移。
- **消息有序与幂等铁律**：
  - 每个会话的 `seq` 必须在单个数据库事务内原子递增（`UPDATE conversations SET last_seq = last_seq + 1, last_message_at = NOW() WHERE id = $1 RETURNING last_seq`），严禁应用层内存自增导致乱序或丢号。
  - 发送消息必须支持 `client_msg_id` 唯一约束幂等去重，网络抖动重试不得产生重复消息。
- **并发与错误处理**：所有 I/O 传递 `context.Context`；显式处理并包装错误（`fmt.Errorf("...: %w", err)`）；禁止静默忽略错误；单测与集成测试必须通过 `go test -race ./...`。
- **安全与治理铁律**：
  - 用户密码必须使用 `argon2id`（或高成本 `bcrypt`）哈希；
  - `Agent Token` 仅在创建或轮换时明文返回一次，数据库仅存 `token_prefix` + `SHA-256` 哈希；
  - 首位注册用户（或通过环境变量配置的管理员）自动成为 `owner`，所有 `/api/v1/admin/*` 接口必须经过 `RequireRole("owner", "admin")` 中间件校验并写入 `audit_logs`；
  - 审批卡片决策（`approved` / `rejected`）必须在服务端校验操作者为该会话合法真人成员、校验审批未过期且状态流转原子幂等，然后写入 `audit_logs` 再转发给对应 Agent。

### 4.3 前端与桌面端规范 (`apps/desktop`)
- **严格遵守 `docs/DESIGN_SYSTEM.md`**：所有颜色、表面、描边、圆角、阴影必须使用语义 CSS 变量（`var(--...)`），严禁组件中硬编码散落色值，严禁“AI 味”廉价霓虹渐变与重投影堆砌。
- **双模式运行能力（必须保证）**：
  - `apps/desktop` 前端必须同时支持 **Tauri v2 原生窗口模式** 与 **标准浏览器预览/E2E 模式**（`vite dev`）。
  - 所有 Tauri 原生调用（窗口控制、主题同步、系统通知、本地存储）必须封装在 `src/lib/platform.ts` 抽象层中，在非 Tauri 浏览器环境下优雅降级，不得抛未捕获异常。
- **UI 状态完备性**：所有数据请求与交互流必须覆盖 `loading`、`empty`、`error`、断线重连提示与流式输出防抖动（自动贴底仅在用户位于底部附近时触发，不强行抢夺用户上翻阅读滚动条）。
- **Rust 原生层 (`src-tauri`)**：最小权限原则，禁止暴露任意 Shell 执行能力给前端；保持 `cargo check` / `cargo test` 零警告。

---

## 5. 标准验收命令（Codex 完工前必跑）

根据所在 Track 的职责执行对应验收（记得先 export PATH）：

```bash
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"

# Go 服务端
cd apps/server && go vet ./... && go test -race ./... && go build ./cmd/server

# TypeScript Workspace（根目录）
pnpm typecheck && pnpm lint && pnpm test && pnpm build

# Tauri Rust 外壳检查
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml
```

---

## 6. 双代理协作与并行轨道约束

- 本项目遵循 [`人机双代理协作协议（主控 AI × Codex 方式 B）.md`](人机双代理协作协议（主控%20AI%20×%20Codex%20方式%20B）.md)。
- 每次 Codex 会话必须严格遵守 Prompt 指定的**文件修改白名单**，并在最终回复第一行回显约定的会话标识 `[<模块> Track <编号> | <任务简称>]`。
- 严禁降低测试标准、严禁跳过失败测试、严禁提交 `.env` 或真实密钥。
