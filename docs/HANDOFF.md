# HJM·CHAT 项目交接单（Hand-off Baseline）

本文档记录截至 **`v1.1.1`** 的完整代码基线、线上架构、发布链路与关键工程备忘，供接任的主控 AI（Claude Code）快速承接全部上下文。

> 本仓库为公开仓库（`PUBLIC`），本文档严禁写入任何真实密码、Token、私钥明文或服务器公网 IP。

---

## 1. 当前版本与里程碑基线

- **Git 仓库**：https://github.com/shenxinyu521/hjm-chat （`PUBLIC`，默认分支 `main`）
- **已发布版本**：
  - `v0.1.0`（`2d97d98`）：统一参与者模型（真人 + Agent）、有序幂等 IM 网关、HAP 协议与官方 Agent SDK、Tauri 桌面端基础壳。
  - `v0.2.0`（`d273876`）：6 位起 HJM 号（含创世靓号 `100001`）与 8 位群号、好友备注/黑名单、完整群治理、HMAC 签名附件/图片灯箱、引用回复/编辑/2 分钟撤回/表情回应、多设备会话管理；默认纯 IM 界面（`agentsEnabled` 默认 `false`）。
  - `v0.3.0`（`dcd2daf`）：PostgreSQL `pg_trgm` 全文检索与 `⌘K` 定位跳转、macOS 原生 Dock 角标/托盘/菜单/通知/侧栏毛玻璃、IndexedDB 本地离线缓存与长列表虚拟滚动。
  - `v1.0.0`（`4a23a4d` / `58b15dc`）：Go 生产加固（限流、受信任代理链路、优雅停机、可插拔 Redis EventBus）、独立 Web 管理后台（`apps/admin` → `/admin/`）、云端 Docker Compose 部署方案与桌面端远程直连。
  - `v1.1.0`（`97a5c79`）：公网下载门户（`apps/portal` → `/`）、Tauri v2 官方在线更新（Ed25519 签名、静默检测、设置页进度条 + 一键重启、macOS 菜单栏「检查更新…」）、`CHANGELOG.md` 单一事实源与落地机同步脚本。
  - **`v1.1.1`（`48089c9`，当前线上运行版本）**：新增 macOS Intel（`x86_64`）原生安装包与 `darwin-x86_64` 在线更新通道，官网门户支持 Apple Silicon / Intel 双芯片切换，修复网关 `/releases/*.json` 缓存与 CORS 优先级。

---

## 2. 仓库模块结构

```text
HJM·CHAT/
├── CLAUDE.md                        # Claude Code 主控入口
├── AGENTS.md                        # 全仓工程与编码规范
├── CHANGELOG.md                     # 更新日志单一事实源
├── contracts/                       # OpenAPI 3.1 + WS/HAP/Blocks JSON Schema
├── packages/
│   ├── protocol/                    # @hjm/protocol（TS 类型 + Zod 校验，严格对齐 contracts/）
│   └── agent-sdk/                   # @hjm/agent-sdk（官方反向 WS Agent SDK）
├── apps/
│   ├── server/                      # Go 1.27 后端（REST + Client WS + Agent WS + Admin API）
│   ├── desktop/                     # Tauri v2 (src-tauri/) + React 19/TS 桌面端
│   ├── admin/                       # 独立 Web 治理后台（构建为 /admin/ 子路径）
│   └── portal/                      # 公网下载门户与更新日志站点（根路径 /）
├── examples/demo-agents/            # 参考 Agent 示例
├── deploy/                          # 生产 Docker Compose、Nginx 网关、DMIT 反代模板与 sync-release.sh
├── scripts/                         # build-changelog.mjs / release-macos.sh / publish-release.sh
└── docs/                            # ARCHITECTURE.md / DESIGN_SYSTEM.md / RELEASE.md / HANDOFF.md / tasks/
```

---

## 3. 本机开发机环境快照（Apple Silicon Mac，用户 `nice`）

以下工具链已全部就绪并配置在 `~/.zshrc`，执行命令前仍建议显式注入 `PATH`：

```bash
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
```

| 组件 | 当前状态 |
|---|---|
| Go | `go1.27.5 darwin/arm64` |
| Node.js / pnpm | `Node v26.15.1`（`/opt/homebrew/bin/node`）· `pnpm 10.33.0` |
| Rust / Targets | `stable`，已安装 `aarch64-apple-darwin` 与 `x86_64-apple-darwin`（可直接交叉构建 Intel Mac 包） |
| PostgreSQL 16 | Homebrew 服务运行于 `localhost:5432`，超级用户 `nice`，已建 `hjm_chat`（开发库）与 `hjm_chat_test`（测试库，含 `pg_trgm`） |
| Git / GitHub CLI | 本地作者 `shenxinyu <shenxinyu@cpirhzl.com>`，`gh` 已登录 `shenxinyu521` 并设为 Git 凭据助手 |
| Tauri 在线更新签名密钥 | 私钥位于本机 `~/.tauri/hjm-chat.key`（`chmod 600`，**严禁入库或输出**），公钥已写入 `apps/desktop/src-tauri/tauri.conf.json` |

---

## 4. 线上生产架构（已验证运行正常）

访问域名：**`https://chat.sunwell.best`**

```text
用户 / macOS 客户端 (HJM·CHAT.app)
  └─ HTTPS / WSS (443 → 8443)
     → DMIT 线路机（1Panel OpenResty，*.sunwell.best 泛域名证书）
       └─ WireGuard 内网 http://10.68.0.2:18790
          → 海外落地机（/opt/hjm-chat/deploy Docker Compose）
             ├─ hjm-gateway（Nginx：/ 下载门户、/releases/ 静态安装包与更新清单、/admin/ 管理台、反代 /api/* 与 /ws/*）
             ├─ hjm-server（Go 1.27，容器内 8080，挂载 hjm_chat_uploads 卷）
             ├─ postgres（postgres:16-alpine，挂载 hjm_chat_pgdata 卷）
             └─ redis（可选 --profile redis）
```

- **线上已验证路由与缓存策略**：
  - `/`：下载门户（`no-cache` + 安全响应头），`/assets/*`（`public, immutable`）
  - `/releases/latest.json`、`manifest.json`、`changelog.json`：`Cache-Control: no-cache` + `Access-Control-Allow-Origin: *`
  - `/releases/v<ver>/*`：双架构 `.dmg`、`.app.tar.gz`、`.sig`、`SHA256SUMS.txt`（`public, immutable`）
  - `/admin/`：独立管理后台（SPA，`no-cache` + 安全头）
  - `/api/*` 与 `/ws/(client|agent)`：反代至 `hjm-server:8080`，`TRUSTED_PROXIES=10.68.0.0/24,172.16.0.0/12,127.0.0.1/32`
- **端口规划**：落地机 `10.68.0.2:18790`（同机 `HJM·NOTE` 占用 `18780`，切勿冲突）。

---

## 5. 标准发版与云端更新流水线

当准备发布新版本（例如 `1.2.0`）时：

1. **更新版本号与更新日志**：
   - 同步更新 `apps/desktop/package.json`、`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/tauri.conf.json`、`apps/desktop/src/lib/platform.ts`（Web 兜底版本）、`apps/portal/package.json` 及对应单测断言；
   - 在根目录 [`CHANGELOG.md`](../CHANGELOG.md) 顶部按格式追加新版本条目，运行：
     ```bash
     node scripts/build-changelog.mjs
     ```
2. **本机全量验收 + 双架构构建与 Ed25519 签名**：
   ```bash
   ./scripts/release-macos.sh
   ```
   自动校验 Go `-race`、全部 6 个 TS 包、Rust 双架构、Info.plist、`lipo`、`codesign --verify --deep --strict`、`hdiutil verify`，并在 `dist-release/v<ver>/` 生成 ASCII 文件名的双架构 `.dmg`、`.app.tar.gz`、`.sig`、`SHA256SUMS.txt`、`latest.json`、`manifest.json`、`changelog.json`。
3. **提交、打标签并发布 GitHub Release**：
   ```bash
   git tag -a v<ver> -m "HJM·CHAT v<ver>"
   git push origin main v<ver>
   ./scripts/publish-release.sh <ver>
   ```
4. **海外落地机一键同步上线**：
   - 仅发新版客户端（无需重建容器）：
     ```bash
     cd /opt/hjm-chat && git pull && ./deploy/sync-release.sh v<ver>
     ```
   - 如同时改动了服务端 / 管理台 / 门户：
     ```bash
     cd /opt/hjm-chat && git pull && cd deploy && docker compose up -d --build --wait && ./sync-release.sh v<ver>
     ```

---

## 6. 关键工程备忘（已踩过并修复的坑，切勿回退）

1. **Go 跨架构 `go.sum`**：本机是 `darwin/arm64`，而生产落地机是 `linux/amd64`。`argon2` 的 AVX2 文件仅在 `amd64` 编译时引入 `golang.org/x/sys/cpu`。每次增删 Go 依赖后务必执行 `go mod tidy` 并验证 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o /dev/null ./cmd/server`。
2. **Nginx `/releases/` 匹配优先级**：[`deploy/nginx-gateway.conf`](../deploy/nginx-gateway.conf) 中 `location /releases/` **严禁加 `^~`**，否则会跳过上方的 `location ~ ^/releases/[^/]+\.json$`，导致 `latest.json` / `manifest.json` / `changelog.json` 被套上 1 年 `immutable` 缓存并丢失 CORS 头。
3. **DMIT 1Panel 站点配置**：在 1Panel 修改 `chat.sunwell.best` 配置时，**严禁保留 `include /www/sites/chat.sunwell.best/proxy/*.conf;`**（其内置 `location ^~ /` 会截断 `/ws/*` 升级），并保持 `port_in_redirect off;`、`proxy_redirect http://$host/ https://$host/;` 与 `client_max_body_size 30m;`。
4. **Node 26 + Vitest jsdom 兼容**：Node 25+ 内置 `localStorage` getter 会破坏 jsdom，当前 `apps/desktop`、`apps/admin`、`apps/portal` 的 `vite.config.ts` 均已针对 `nodeMajor >= 25` 注入 `execArgv: ["--no-experimental-webstorage"]`，新增前端包时必须沿用。
5. **发布文件名必须纯 ASCII**：GitHub Releases 会改写非 ASCII 文件名（例如把中间点 `·` 替换为 `.`），因此所有发布/更新产物统一命名 `HJM-CHAT_<ver>_<arch>.*`，仅 DMG 内的 `.app` 保持显示名称 `HJM·CHAT.app`。
6. **Web 模式同步解析 API 路径**：`apps/desktop/src/api/httpClient.ts` 在 `!isTauri()` 分支不得引入多余 `await`，否则会破坏同步取消上传与防重复点击时序。
7. **macOS 无 Apple 公证签名说明**：客户端使用 ad-hoc 代码签名 + 独立 Ed25519 更新验签；首次装包可通过门户指引执行一次 `xattr -cr /Applications/HJM·CHAT.app`，之后应用内自动更新由 Ed25519 公钥验签并原地替换重启。
