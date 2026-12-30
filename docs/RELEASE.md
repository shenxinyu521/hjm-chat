# HJM·CHAT v1.0.0 发布与运维

以下命令从仓库根目录执行。macOS 上先配置工具路径，使用 Go 1.27+、Node.js 22.12+、pnpm 10.33.0、Rust stable 和 Xcode 命令行工具。新工作区按锁文件安装依赖。

```bash
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
pnpm install --frozen-lockfile
```

## Go 服务端

为生产环境准备独立的 PostgreSQL 16 库和服务账号。备份数据库与附件，确认服务账号能在应用 schema 中建表、建索引。首次启动前可由 DBA 在目标库预装以下扩展。

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
```

用进程管理器注入环境变量，服务不会自动读取 `.env`。参照 [配置解析](../apps/server/internal/config/config.go) 和 [示例配置](../.env.example)，不要把生产凭据写入仓库或命令历史。

| 变量 | 生产配置 |
| --- | --- |
| `SERVER_ADDR` | 同机反代设为 `127.0.0.1:8080`，默认 `:8080`。限制后端端口的直接访问。 |
| `DATABASE_URL` | 必填，含显式库名，如 `postgres://hjm@db.example.com:5432/hjm_prod?sslmode=verify-full`。配置可信 CA 和数据库凭据。 |
| `JWT_SECRET` | 必填，去掉首尾空白后至少 32 字节。用密钥管理器生成并持久保存随机值，所有节点保持一致。JWT 与附件签名均依赖此值。 |
| `REFRESH_TOKEN_TTL_HOURS` | 正整数，默认 `720` 小时。 |
| `UPLOAD_DIR` | 默认 `./.data/uploads`。生产使用持久化私有目录，如 `/var/lib/hjm/uploads`，属主为服务账号、权限 `0700`，不得开放为静态站点。 |
| `MAX_UPLOAD_MB` | 文件上限 1–100 MiB，默认 25。头像和图片另有 5、15 MiB 上限。代理还需预留 multipart 开销。 |
| `TRUSTED_PROXIES` | 逗号分隔的代理 IP 或 CIDR，默认不信任。下面的单级同机代理设为 `127.0.0.1/32`，只信任实际代理。 |
| `RATE_LIMIT_RPM` | 每节点按客户端 IP 对注册、登录、刷新共享限流。默认 60 次/分钟，范围 0–10000，0 关闭。收到 429 时遵循 `Retry-After`。 |
| `CORS_ALLOWED_ORIGINS` | 逗号分隔的完整来源，如 `https://chat.example.com,tauri://localhost`。保留实际 WebView 来源，去掉开发源，不带路径、尾斜杠或通配符。客户端 WS 也校验来源。 |
| `BOOTSTRAP_ADMIN_EMAIL` | 可选，匹配该邮箱的新注册用户会成为 `owner`。首位注册用户也会成为 `owner`，因此先限制注册入口，在受控网络中创建并核验首个账号，随后清空引导配置并重启，再开放服务。 |
| `REDIS_URL` | 留空使用进程内 EventBus。多节点指向同一 Redis，支持 `redis://` 和 TLS `rediss://`，如 `rediss://redis.example.com:6379/0`，凭据由密钥管理器注入。 |

```bash
(cd apps/server && go build -o bin/hjm-server ./cmd/server)
./apps/server/bin/hjm-server
# 在另一个已配置环境的终端探测
curl -fsS http://127.0.0.1:8080/api/v1/healthz
```

服务在监听前按序应用[内嵌迁移](../apps/server/migrations)，并校验 `schema_migrations`。先启动一个节点，确认健康检查返回 HTTP 200 且 `status`、`db` 均为 `ok`，再滚动切换流量。数据库不可用时返回 503。停机使用 SIGTERM，预留至少 10 秒供 HTTP 排空。

上线前核对[服务入口](../apps/server/cmd/server/main.go)已接入 Redis、受信代理和认证限流。健康探针只查数据库。多节点须共享 PostgreSQL、附件存储及签名密钥。核对各节点启动日志中的总线类型为 Redis，并用连接到不同节点的两个客户端互发消息。Redis Pub/Sub 不持久化，断线后按会话序号补齐消息。生产和测试使用不同的 Redis 实例，数据库编号不隔离频道。[Redis 频道作用域](https://redis.io/docs/latest/develop/pubsub/#database--scoping)

## 管理后台与 HTTPS / WSS

```bash
pnpm --filter @hjm/admin build
test -s apps/admin/dist/index.html
```

将 `apps/admin/dist/` **目录内容**部署到 `/srv/hjm-admin/`。默认同源访问 `/api/v1/auth/*` 和 `/api/v1/admin/*`，代理必须保留 `/api` 前缀。分域部署时在构建前设置 `VITE_API_BASE_URL=https://api.example.com`，并将后台来源加入服务端 CORS。不要把密钥放入任何 `VITE_*` 变量。

下面两个示例任选其一，替换域名和证书路径。只对页面路由回退到 `index.html`，保留 API 的错误状态和 WebSocket 升级。代理日志避免记录查询参数、凭据和请求体。

### Nginx

放在 `http` 上下文中。单级代理覆盖客户端提交的转发地址，读超时覆盖长连接心跳间隔。[Nginx WebSocket 代理](https://nginx.org/en/docs/http/websocket.html)

```nginx
log_format hjm '$remote_addr "$request_method $uri" $status';
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
server {
    listen 443 ssl;
    server_name chat.example.com;
    ssl_certificate     /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    access_log /var/log/nginx/hjm.log hjm;
    root /srv/hjm-admin;
    client_max_body_size 30m;

    location ~ ^/(api(/|$)|ws/(client|agent)$) {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 300s;
    }
    location / { try_files $uri $uri/ /index.html; }
}
```

### Caddy

将域名指向代理并开放证书签发所需端口。Caddy 自动处理 HTTPS 和 WebSocket 升级，`handle` 保留原始路径。[Caddy 反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

```caddyfile
chat.example.com {
    @backend path /api /api/* /ws/client /ws/agent
    handle @backend {
        reverse_proxy 127.0.0.1:8080
    }
    handle {
        root * /srv/hjm-admin
        try_files {path} /index.html
        file_server
    }
}
```

切换前用 `nginx -t` 或 `caddy validate --config /etc/caddy/Caddyfile` 校验配置。通过公网入口复测 `https://chat.example.com/api/v1/healthz`、管理员登录和普通成员拒绝访问，再验证 `wss://chat.example.com/ws/client` 与 `wss://chat.example.com/ws/agent` 均能升级、鉴权和收发消息。

## macOS 构建与本机验收

在 Mac 上准备独立的 PostgreSQL 测试库。默认流程运行 Go 静态检查、竞态测试和构建，工作区类型检查、lint、测试和构建，以及 Rust 检查和测试。测试仅允许使用库名以 `_test` 结尾的 `TEST_DATABASE_URL`。

```bash
export TEST_DATABASE_URL="postgres://nice@localhost:5432/hjm_chat_test?sslmode=disable"
./scripts/release-macos.sh
```

已单独完成测试时可加 `--skip-tests`，仅需应用时加 `--no-dmg`。后者不更新旧镜像和校验清单。打包默认使用非交互模式，未指定 `APPLE_SIGNING_IDENTITY` 时 Tauri 用 `-` 对应用做 ad-hoc 签名，仅供本机验证。该模式下跳过公证的提示符合预期。签名校验失败时停止发布。

**后端地址**　[原生配置桥](../apps/desktop/src-tauri/src/runtime_config.rs)、[HTTP 客户端](../apps/desktop/src/api/httpClient.ts) 和 [WebSocket 客户端](../apps/desktop/src/api/wsClient.ts) 在原生桌面端默认直连云端 `https://chat.sunwell.best` / `wss://chat.sunwell.best`（并在 `tauri.conf.json` CSP 中精准放行该来源与回环开发地址，无通配符）。本地调试时可在启动客户端前设置 `HJM_SERVER_URL=http://127.0.0.1:8080` 临时切回本机后端。双机 Docker Compose 一键部署流程见 [`deploy/README.md`](../deploy/README.md)。

产物位于 `apps/desktop/src-tauri/target/release/bundle/`。脚本检查版本、标识、最低系统、类别、合并后的权限说明、可执行文件架构和签名，随后验证 DMG 并生成相对文件名的 SHA-256 清单。以下命令以 Apple Silicon 为例。

```bash
bundle=apps/desktop/src-tauri/target/release/bundle
app="$bundle/macos/HJM·CHAT.app"
dmg="$bundle/dmg/HJM·CHAT_1.0.0_aarch64.dmg"
plutil -p "$app/Contents/Info.plist"
lipo -archs "$app/Contents/MacOS/hjm-chat"
codesign --verify --deep --strict "$app"
hdiutil verify "$dmg"
(cd "$bundle/dmg" && shasum -a 256 -c SHA256SUMS.txt)
```

## Developer ID 签名与 Apple 公证

站外分发需要带私钥的 **Developer ID Application** 证书和可运行 `notarytool`、`stapler` 的 Xcode。通过 `security find-identity -v -p codesigning` 核对身份。由发布环境注入以下四个变量，然后重新运行完整脚本。[Tauri macOS 签名说明](https://v2.tauri.app/distribute/sign/macos/)

| 变量 | 值 |
| --- | --- |
| `APPLE_SIGNING_IDENTITY` | 钥匙串中的完整 Developer ID Application 身份名称 |
| `APPLE_ID` | Apple 开发者账号邮箱 |
| `APPLE_PASSWORD` | 为该账号生成的 App 专用密码，禁止填写账号登录密码 |
| `APPLE_TEAM_ID` | 与证书一致的开发团队 ID |

确认 Tauri 已完成应用签名、公证和票据装订。若日志显示跳过公证，或以下任一校验失败，不得对外分发。沿用上节的 `bundle`、`app`、`dmg` 变量。

```bash
./scripts/release-macos.sh
codesign -dv --verbose=4 "$app"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose=4 "$app"
codesign --verify --strict --verbose=2 "$dmg"
```

分发 DMG 时单独核验外层镜像。首次用 `xcrun notarytool store-credentials hjm-release` 按提示将同一团队的公证凭据保存到钥匙串。提交最终签名镜像并保存返回的提交 ID。

```bash
xcrun notarytool submit "$dmg" --keychain-profile hjm-release --wait
```

仅在状态为 `Accepted` 后装订。若被拒绝，将提交 ID 存入 `SUBMISSION_ID`，用 `xcrun notarytool log "$SUBMISSION_ID" --keychain-profile hjm-release` 查看原因。装订会改变镜像字节，需重新生成最终清单。[Apple 公证流程](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

```bash
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
hdiutil verify "$dmg"
(
  cd "$bundle/dmg"
  shasum -a 256 "${dmg##*/}" > SHA256SUMS.txt
  shasum -a 256 -c SHA256SUMS.txt
)
```

### 放行清单

- [ ] 应用版本 `1.0.0`、标识 `com.hjmchat.desktop`、最低系统 `13.0`，二进制包含目标架构，Apple Silicon 为 `arm64`。
- [ ] 签名身份与团队正确，公证已接受，应用与镜像票据均有效，Gatekeeper 接受应用，最终镜像和 SHA-256 均已验证。
- [ ] 在干净的目标 Mac 上下载安装镜像，将应用拖到“应用程序”并正常启动。验证连接检测、登录、发消息、断线补齐、附件与通知，确认后端地址符合交付环境。
- [ ] 归档版本、提交号、工具链、验收日志、公证 ID 和最终校验清单。仅分发已核验的镜像和清单，不将 `target/`、密钥、证书或 `.env` 提交到 Git。
- [ ] 保留上一版安装包、服务二进制、后台静态目录和升级前备份。异常时停止放量，确认迁移兼容性后回切，必要时按演练方案恢复数据库与对应附件。
