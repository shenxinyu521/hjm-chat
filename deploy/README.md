# HJM·CHAT 云端部署手册（DMIT 线路机 + 落地机 WireGuard 双机架构）

架构流向：

`macOS 客户端 (HJM·CHAT.app) / 浏览器管理台 (/admin)`
→ `https://chat.sunwell.best`（DMIT 线路机 1Panel OpenResty，`443 → 8443` SSL + WebSocket 转发）
→ WireGuard 内网 `http://10.68.0.2:18790`
→ 落地机 Docker Compose（`hjm-gateway` Nginx → `hjm-server` Go 1.27 + `postgres:16-alpine`）

---

## 第一步：海外落地机部署（`/opt/hjm-chat`）

```bash
# 1. 拉取仓库
git clone <你的 GitHub 仓库地址> /opt/hjm-chat
cd /opt/hjm-chat/deploy

# 2. 生成生产环境变量（自动填入高强度随机数据库密码与 JWT_SECRET）
cp .env.example .env
sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 32)|" .env
chmod 600 .env

# 3. 如需核对 WireGuard 内网 IP（默认为 10.68.0.2）
ip -br -4 addr | grep wg || true

# 4. 启动全部服务并等待健康检查就绪
docker compose up -d --build --wait --wait-timeout 120

# 5. 验证仅监听 WireGuard 内网地址（应输出 10.68.0.2:18790）
docker compose port hjm-gateway 80
curl -fsS http://10.68.0.2:18790/api/v1/healthz
```

> 预期返回：`{"status":"ok","db":"ok"}`。
> 如需开启多节点 Redis Pub/Sub，在 `.env` 中填入 `REDIS_URL=redis://redis:6379/0` 后改用 `docker compose --profile redis up -d --build --wait`。

---

## 第二步：DMIT 线路机 1Panel 建站与反代

1. 在 DMIT 终端先确认 WireGuard 隧道直通落地机：
   ```bash
   curl -fsS --connect-timeout 5 http://10.68.0.2:18790/api/v1/healthz
   ```
2. 在 DMIT **1Panel → 网站 → 创建网站 → 反向代理**：
   - 主域名：`chat.sunwell.best`
   - 端口：`8443`（沿用现成 `443 → 8443` 转发，免带端口访问）
   - 启用 HTTPS：勾选并选用 `*.sunwell.best` 证书
   - 代理地址：`http` + `10.68.0.2:18790`
3. 打开该站点 **配置 → 配置文件**，保留原有 `listen`、`server_name` 与 SSL 证书行，将默认 `location / { ... }` 替换为 [`deploy/dmit-openresty.conf`](dmit-openresty.conf) 中的配置块并保存重载。

---

## 第三步：公网与客户端验收

```bash
# 1. 公网健康检查（预期 HTTP/2 200 {"status":"ok","db":"ok"}）
curl -fsS https://chat.sunwell.best/api/v1/healthz

# 2. 浏览器打开独立管理后台
open https://chat.sunwell.best/admin
```

1. 打开最新打包的 macOS 客户端 **`HJM·CHAT.app`**（默认已直连 `https://chat.sunwell.best`）：
   - 注册首个账号（自动获得创世 HJM 号 **`100001`** 与 `owner` 权限）；
   - 打开 `https://chat.sunwell.best/admin`，使用该 `owner` 账号登录管理后台，按需在「系统配置」切换为「仅限邀请」或保持「开放注册」。

---

## 日常更新与数据备份

```bash
# 一键升级（数据库迁移自动幂等应用，聊天记录与附件卷零丢失）
cd /opt/hjm-chat && git pull && cd deploy && docker compose up -d --build --wait

# 数据库逻辑备份示例
cd /opt/hjm-chat/deploy && docker compose exec -T postgres pg_dump -U hjm hjm_chat | gzip > "/root/hjm_chat_$(date +%F).sql.gz"
```
