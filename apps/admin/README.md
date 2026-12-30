# @hjm/admin

HJM·CHAT v1.0 独立 Web 管理后台使用 React 19、TypeScript、Vite、Tailwind CSS v4 和 Zustand。当前入口提供登录、会话恢复、退出与外观切换。Stage 2 的治理页面可直接使用下述 Store。

## 本地运行

在仓库根目录使用 Node.js ≥ 22.12 和 pnpm 10.33.0 运行以下命令。

```bash
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
pnpm install
pnpm --filter @hjm/admin dev
```

打开 [管理后台](http://127.0.0.1:1421)。开发端口固定为 1421，占用时启动会失败。开发和预览服务器将 `/api` 代理到 `http://127.0.0.1:8080`，实际登录需要运行对应的 Go 服务。

## 校验与构建

```bash
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
pnpm --filter @hjm/admin typecheck
pnpm --filter @hjm/admin lint
pnpm --filter @hjm/admin test
pnpm --filter @hjm/admin build
pnpm --filter @hjm/admin preview
```

测试通过 jsdom 与模拟的 `fetch` 运行，无需数据库。产物位于 `apps/admin/dist/`。部署时默认通过同源 `/api` 访问后端，可在启动或构建前设置 `VITE_API_BASE_URL` 指向后端源地址（如 `https://api.example.com`，不含 `/api/v1`）。跨源部署需在服务端允许对应的后台来源。

## 认证与外观

- [adminAuthStore.ts](src/stores/adminAuthStore.ts) 导出 `useAdminAuthStore`、`adminApi` 和 `isAdminRole`。认证使用 `/api/v1/auth` 下的 `POST /login`、`POST /refresh`、`GET /me` 和 `POST /logout`。仅开放给状态为 `active` 的 `owner` 和 `admin`，服务端执行最终鉴权。
- 启动时调用 `restore()`。仅在 `phase === "authenticated"` 时挂载治理页面。无法连接时进入 `unavailable`，可重试恢复。退出会立即清理会话、治理数据与在途请求。
- [adminClient.ts](src/api/adminClient.ts) 按 [共享契约](../../contracts/openapi.yaml) 和 `@hjm/protocol` 的 `restOperations` 校验输入、状态码与响应。并发 401 共用一次刷新，每个原请求最多重放一次。
- [appearance.ts](src/lib/appearance.ts) 的 `useAppearance()` 提供 `preference`、`select` 和 `resolved`，支持 `system`、`light` 和 `dark`。后台独立使用 `hjm-admin.theme` 和 `hjm-admin.session`，浏览器禁止存储时仅保存在内存中。

## 治理接口

[useAdminStore](src/stores/adminStore.ts) 覆盖以下 11 个接口，路径均相对 `/api/v1/admin`。

| 方法与路径 | Store 操作 |
| --- | --- |
| `GET /overview`、`GET /settings` | `loadOverview()` 并行读取两项 |
| `PATCH /settings` | `updateRegistrationMode(mode)` |
| `GET /users` | `loadUsers({ q, status, offset, limit })` |
| `PATCH /users/{id}/status` | `setUserStatus(id, status)` |
| `PATCH /users/{id}/chat-no` | `assignUserChatNo(id, chatNo)` |
| `GET /invites`、`POST /invites` | `loadInvites(offset)`、`createInvite(body)` |
| `GET /agents` | `loadAgents({ status, offset })` |
| `POST /agents/{id}/revoke` | `revokeAgent(id)` |
| `GET /audit-logs` | `loadAuditLogs({ action, actorId, offset })` |

列表每页默认 20 条。仅传 `offset` 会保留当前筛选，传空字符串清除对应筛选。更换筛选条件时默认回到首页。读取结果、加载状态和错误均写入对应分区，写操作失败时也会抛出异常，页面可用 `errorText(error)` 展示中文提示。
