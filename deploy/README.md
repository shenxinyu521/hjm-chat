# HJM·CHAT 云端部署手册（DMIT 线路机 + 落地机 WireGuard 双机架构）

架构流向：

`macOS 客户端 (HJM·CHAT.app) / 官网下载页 (/) / 独立管理台 (/admin)`
→ `https://chat.sunwell.best`（DMIT 线路机 1Panel OpenResty，`443 → 8443` SSL + WebSocket 转发）
→ WireGuard 内网 `http://10.68.0.2:18790`
→ 落地机 Docker Compose（`hjm-gateway` Nginx → 官网下载页 + `/releases/` 静态产物 + `/admin/` + `hjm-server` Go 1.27 + `postgres:16-alpine`）

---

## 第一步：海外落地机部署（`/opt/hjm-chat`）

```bash
# 1. 拉取仓库
git clone https://github.com/shenxinyu521/hjm-chat.git /opt/hjm-chat
cd /opt/hjm-chat/deploy

# 2. 生成生产环境变量（自动填入高强度随机数据库密码与 JWT_SECRET）
cp .env.example .env
sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 32)|" .env
chmod 600 .env

# 3. 启动全部服务并等待健康检查就绪
docker compose up -d --build --wait --wait-timeout 120

# 4. 同步最新客户端安装包与在线更新清单到 /releases/
./sync-release.sh

# 5. 验证服务健康与更新清单
curl -fsS http://10.68.0.2:18790/api/v1/healthz
curl -fsS http://10.68.0.2:18790/releases/latest.json
```

> 如需开启多节点 Redis Pub/Sub，在 `.env` 中填入 `REDIS_URL=redis://redis:6379/0` 后改用 `docker compose --profile redis up -d --build --wait`。

---

## 第二步：DMIT 线路机 1Panel 建站与反代

1. 在 DMIT 终端确认 WireGuard 隧道直通落地机：
   ```bash
   curl -fsS --connect-timeout 5 http://10.68.0.2:18790/api/v1/healthz
   ```
2. 在 DMIT **1Panel → 网站 → 创建网站 → 反向代理**：
   - 主域名：`chat.sunwell.best`、端口：`8443`、启用 HTTPS（选 `*.sunwell.best` 证书）
   - 在站点「配置 → 配置文件」中替换默认 `location /`（并移除 `include .../proxy/*.conf;`），参考 [`deploy/dmit-openresty.conf`](dmit-openresty.conf)。

---

## 第三步：发布新客户端与在线更新流程

1. **本机 Mac 更新版本与日志**：
   - 更新 `CHANGELOG.md`，并同步版本号至 `apps/desktop/package.json`、`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/tauri.conf.json`；
   - 运行 `node scripts/build-changelog.mjs` 生成同步 JSON。
2. **本机 Mac 一键构建、Ed25519 签名并发布 GitHub Release**：
   ```bash
   ./scripts/release-macos.sh
   ./scripts/publish-release.sh
   ```
3. **海外落地机一键同步新版安装包与 `latest.json`（无需重启容器）**：
   ```bash
   cd /opt/hjm-chat && git pull && ./deploy/sync-release.sh
   ```
   同步后，`https://chat.sunwell.best/` 下载页立即展示最新版本与更新日志，已安装的客户端将自动检测到新版并支持签名校验在线更新。

---

## 日常服务端升级与数据备份

```bash
# 服务端 + 门户 + 管理台平滑升级（聊天记录、上传附件、releases 卷零丢失）
cd /opt/hjm-chat && git pull && cd deploy && docker compose up -d --build --wait

# 数据库逻辑备份
cd /opt/hjm-chat/deploy && docker compose exec -T postgres pg_dump -U hjm hjm_chat | gzip > "/root/hjm_chat_$(date +%F).sql.gz"
```
