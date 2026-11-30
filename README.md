<p align="center">
  <img src="public/brand/icon-512.png?v=2" width="112" height="112" alt="Meteor Master 流星观测台" />
</p>

<h1 align="center">Meteor Master 流星观测台</h1>

<p align="center">
  <a href="https://github.com/mordom0404/meteor-report-workbench/actions/workflows/ci.yml"><img src="https://github.com/mordom0404/meteor-report-workbench/actions/workflows/ci.yml/badge.svg" alt="ci" /></a>
</p>

**Meteor Master Observatory** · 把一台服务器变成可自部署的流星观测控制台：接收
Meteor Master AI（MMA）上报的流星事件、预览图、轨迹图与视频，可靠落库，
按夜/站点/相机/类别/流星雨/上报者回看，并能把 Token 分发给自己的私域用户。

> 状态：v0.3，可部署的单实例控制台。默认 SQLite + 本地媒体，零外部依赖；
> 可选 MySQL；可选 S3 兼容 / 阿里云 OSS / 腾讯云 COS 对象存储，媒体本地优先落盘、
> 后台异步同步。没有终端用户账号体系——私域用户只拿 Token 在 MMA 里上报，不登录网页。
> 控制台本身由部署者的单管理员口令保护。
>
> **MMA 版本要求：Meteor Master AI 6.0+。** 5.x 及更早版本不支持本控制台的上报链路。

## 功能

- **上报 API**：`health` / `ping` / `events` / `media`，幂等、修订、stale、未知字段、SHA256 校验。
- **数据库存储**：SQLite（内置，单文件）或 MySQL 8（自建 / 云数据库）。
- **媒体存储**：本地磁盘默认；可选 S3 兼容（AWS / R2 / B2 / MinIO / Spaces / Wasabi / OSS / COS / 七牛）、原生 OSS、原生 COS。本地先落盘、后台异步同步，本地副本默认保留 7 天，可设 0 = 同步成功立即删。
- **数据回看**：事件列表筛选/搜索/游标分页、详情、原始 payload、修订历史、媒体播放、请求日志。
- **统计**：按观测夜、站点、类别、流星雨、上报来源、媒体类型汇总；点击条形进入对应事件。
- **Token 分发**：控制台创建/吊销多个 Token，事件可追溯到 Token；可选站点范围。
- **管理员口令**：scrypt 哈希 + HttpOnly 会话 Cookie；非 loopback 监听时强制。
- **数据生命周期**：事件元数据、图片、视频分开保留；收藏豁免清理；回收站；媒体配额告警。
- **导出**：CSV / JSONL / 单事件 ZIP（payload + 三个媒体，云端媒体流式取回）。
- **备份与体检**：SQLite 在线快照、`doctor` 检查缺失/孤儿媒体与同步状态。
- **迁移**：首次启动自动导入 v0.1 的 `data/state.json`，保留原文件可回滚。
- **零构建 UI**：原生 HTML/CSS/ES Module，CSP 同源，无前端构建步骤。

## 环境要求

- **Meteor Master AI 6.0+**（MMA 客户端）；5.x 及更早版本不支持控制台接入。
- **Node.js 22.13+**，推荐 **24 LTS**（内置 `node:sqlite`）。
- 默认不需要 `npm install`；使用 MySQL 时需要 `npm install mysql2`，使用对象存储时需要
  `npm install`（AWS SDK / `ali-oss` / `cos-nodejs-sdk-v5` 已列为 optional dependency）。
- 默认只监听 `127.0.0.1:8787`；局域网/公网访问请阅读「安全边界」。
- 数据库：SQLite 单文件；或 MySQL 8.0+（含 MariaDB 兼容服务）。

## 快速开始

```bash
git clone https://github.com/mordom0404/meteor-report-workbench.git
cd meteor-report-workbench
npm start
```

Windows 双击 `start.cmd`，macOS/Linux 用 `bash start.sh`（macOS 也可双击 `start.command`）。
启动后打开 `http://127.0.0.1:8787/`。

首次启动：

- 默认 loopback 且未设置口令时，控制台不需要登录（方便本地测试）。
- 监听 `0.0.0.0` 或设置 `MMA_ADMIN_PASSWORD` 后，控制台需要管理员口令。
  没有设置时会生成一次随机口令并打印在启动日志里，请立即保存。
- `config.json` 的 `token` 是初始上报 Token；可在「渠道」页创建更多 Token。

停止：`Ctrl+C`，或 `stop.cmd` / `bash stop.sh`。

## 在 MMA 里配置

> **必须使用 Meteor Master AI 6.0 或更高版本。** 控制台按 MMA 6.0+ 的自定义平台上报链路设计；
> 5.x 及更早版本不保证兼容，也无法获得控制台所需的 Token / 媒体上报能力。

在 MMA「流星上报 → 自定义平台」新增通道：

| 字段 | 值 |
| --- | --- |
| Base URL | `http://服务器地址:8787`（不要带尾部斜杠） |
| Token | 控制台「渠道」页创建，或 `config.json` 的 `token` |
| 站点 ID / 相机 ID | 运营商自己的编号 |
| 经度 / 纬度 | 可留空（MMA 回退到工程标定） |

点「测试连接」：先 `GET /v1/health`（不需要 Token），再 `POST /v1/ping`（校验 Token）。

### MMA 版本兼容

| MMA 版本 | 控制台支持 |
| --- | --- |
| **6.0+** | ✅ 支持；使用 MMA 6.0+ 的自定义平台 / Token / 媒体上报链路 |
| 5.x 及更早 | ❌ 不支持；请先升级到 6.0+ |

控制台不会代替 MMA 做版本升级；`/v1/health` 可用只代表服务在线，不代表旧版 MMA 的完整上报链路可用。
升级 MMA 后，在「流星上报 → 自定义平台」重新测试连接即可。

## 端点

### 上报 API（`/v1`）

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/v1/health` | 否 | 存活检查、`api_version`、`max_media_mb`、schema |
| `POST` | `/v1/ping` | Token | 校验 Token，返回平台能力与 Token 标签 |
| `POST` | `/v1/events` | Token | 创建 / 按 `event_id + revision` 更新事件 |
| `PUT` | `/v1/events/{event_id}/media/{kind}` | Token | 原始字节流上传；`kind` 为 `preview` / `track_image` / `video` |

语义与官方契约一致：`Idempotency-Key` 必填；同 key 同 body → `200 duplicate:true`；
同 key 不同 body → `409`；低 revision → `200 stale:true`；媒体流式落盘并校验 SHA256。

### 控制台 API（`/api`）

需要管理员会话（loopback 且未设置口令时除外）。主要接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/overview` | 总览：本夜/上一夜、小时分布、最近事件、存储、告警 |
| `GET` | `/api/events` | 列表：`night`/`station`/`camera`/`class`/`shower`/`token`/`q`/`test`/`media`/`issue`/`deleted`/`cursor`/`limit` |
| `GET` | `/api/events/{id}` | 详情：summary、payload、media、history、note |
| `PATCH` | `/api/events/{id}` | `{ pinned, note }` |
| `GET` | `/api/events/{id}/revisions/{rev}` | 指定修订的 payload（v0.1 旧数据可能不可用） |
| `GET` | `/api/facets` | 筛选下拉：夜/站点/相机/类别/流星雨/Token |
| `GET` | `/api/stats` | `groupBy=night|station|class|shower|token|media` |
| `GET` | `/api/export/events?format=csv|jsonl` | 按筛选流式导出 |
| `GET` | `/api/export/events/{id}.zip` | 单事件 ZIP |
| `GET/POST` | `/api/tokens` | 列出 / 创建 Token（明文只返回一次） |
| `PATCH` | `/api/tokens/{id}` | 改标签 / 站点范围 |
| `POST` | `/api/tokens/{id}/revoke` | 吊销 |
| `POST` | `/api/events/delete` | 软删除（回收站） |
| `POST` | `/api/events/restore` | 恢复 |
| `POST` | `/api/events/purge` | 彻底删除（仅回收站内） |
| `GET` | `/api/logs` | 请求日志（可按 `level=error`、`eventId`、`tokenId`） |
| `GET/PUT` | `/api/settings` | 保留策略、媒体配额、本地缓存天数 |
| `GET` | `/api/storage` | 存储 profile、同步队列、本地缓存 |
| `GET` | `/api/storage/health` | 测试当前桶连接 |
| `POST` | `/api/storage/sync` | 立即同步（`{all:true}` 或 `{eventId,kind}`） |
| `POST` | `/api/maintenance/cleanup` | 立即清理（`{dryRun:true}` 预览） |
| `POST` | `/api/maintenance/backup` | SQLite 在线备份 |
| `GET` | `/api/maintenance/backups` | 备份列表 |
| `GET` | `/api/maintenance/backups/{name}` | 下载备份 |
| `GET/POST/DELETE` | `/api/session` | 会话状态 / 登录 / 退出 |
| `PUT` | `/api/session/password` | 修改管理员口令 |
| `GET` | `/api/system` | 版本、数据库、媒体、契约、保留策略 |
| `GET` | `/api/state` | 兼容旧脚本的摘要（最近 200 条） |

完整 SQLite 数据模型、API 设计、UI 结构与分期见
[`docs/design/storage-and-console.md`](docs/design/storage-and-console.md)；
媒体存储与 provider 细节见
[`docs/design/media-storage.md`](docs/design/media-storage.md)。

## 数据库

### 默认：SQLite

- 文件：`data/meteor.db`（WAL 模式）。
- 零安装、单文件；备份复制 DB + `data/media`，或用「系统 → 立即备份」。
- 单实例写入；低 QPS 的上报服务足够。

### 可选：MySQL 8

```bash
npm install            # 安装 optional 的 mysql2
MMA_DB_DRIVER=mysql \
MMA_DB_URL='mysql://user:password@host:3306/meteor' \
npm start
```

也可以在 `config.json` 里配置：

```json
{
  "database": {
    "driver": "mysql",
    "mysql": {
      "url": "mysql://user:password@host:3306/meteor",
      "ssl": true,
      "poolSize": 5
    }
  }
}
```

- 第一次启动自动建表；已用 `GET_LOCK` 避免多实例同时迁移。
- 只把**元数据**放 MySQL；媒体可以继续本地，也可以配置对象存储。单实例仍是最稳妥的部署方式；
  多实例共享媒体还需要共享缓存/队列（未在 v0.3 承诺）。
- 不内置 MySQL 服务；需要「一条命令带 MySQL」时用 `docker-compose.mysql.yml`。
- 备份用 `mysqldump --single-transaction` 或云数据库快照；应用内备份接口对 MySQL 返回 501。

### 对象存储

媒体默认写本地，启动后台队列同步到对象存储；MMA 的 PUT 不会等待云上传。
云同步成功后本地副本按 `storage.localRetentionDays` 保留（默认 7 天，0 = 立即删），
未同步/同步失败的本地副本不会被删。

`config.json` 示例（密钥只写环境变量名）：

```json
{
  "storage": {
    "active": "oss",
    "localRetentionDays": 7,
    "sync": { "mode": "async", "intervalSec": 5, "concurrency": 2, "maxAttempts": 10 },
    "delivery": "proxy",
    "redirectThresholdMb": 32,
    "profiles": {
      "local": { "driver": "local", "dir": "./data/media" },
      "oss": {
        "driver": "oss",
        "provider": "aliyun-oss",
        "region": "cn-hangzhou",
        "bucket": "my-meteor",
        "prefix": "meteor/prod/",
        "accessKeyIdEnv": "MMA_OSS_ACCESS_KEY_ID",
        "accessKeySecretEnv": "MMA_OSS_ACCESS_KEY_SECRET"
      },
      "cos": {
        "driver": "cos",
        "provider": "tencent-cos",
        "region": "ap-guangzhou",
        "bucket": "my-meteor-1250000000",
        "prefix": "meteor/prod/",
        "secretIdEnv": "MMA_COS_SECRET_ID",
        "secretKeyEnv": "MMA_COS_SECRET_KEY"
      },
      "r2": {
        "driver": "s3",
        "provider": "cloudflare-r2",
        "accountId": "<account-id>",
        "bucket": "meteor",
        "prefix": "meteor/prod/",
        "forcePathStyle": true,
        "accessKeyIdEnv": "MMA_R2_ACCESS_KEY_ID",
        "secretAccessKeyEnv": "MMA_R2_SECRET_ACCESS_KEY"
      },
      "minio": {
        "driver": "s3",
        "provider": "minio",
        "endpoint": "http://127.0.0.1:9000",
        "region": "us-east-1",
        "bucket": "meteor",
        "prefix": "meteor/dev/",
        "forcePathStyle": true,
        "accessKeyIdEnv": "MMA_MINIO_ACCESS_KEY",
        "secretAccessKeyEnv": "MMA_MINIO_SECRET_KEY"
      }
    }
  }
}
```

常用 provider：

| provider | 说明 |
| --- | --- |
| `s3` / `minio` | AWS S3、MinIO，path-style |
| `cloudflare-r2` | `accountId` 自动拼 endpoint，path-style |
| `backblaze-b2` / `digitalocean-spaces` / `wasabi` | 按 region 自动拼 endpoint |
| `aliyun-oss`（S3 模式） | 需 OSS 侧开启 S3 V4 兼容；原生 `driver: "oss"` 更稳 |
| `tencent-cos`（S3 模式） | 新桶仅 virtual-host；原生 `driver: "cos"` 更稳 |
| `qiniu`（S3 模式） | 子集兼容；复杂场景用原生 SDK（后续） |

- `driver`：`local` / `s3` / `oss` / `cos`。
- `delivery`：`proxy`（默认，服务器转发、透传 Range）、`redirect`、`auto`（大视频 302 到短期签名 URL）。
- 桶必须私有；`/media/*` 需要控制台会话。签名 URL 默认 300 秒。
- 只授予 prefix 级别的 `PutObject/GetObject/DeleteObject/AbortMultipartUpload`；迁移/doctor 才需要
  `ListBucket`。
- 依赖：`npm install` 会安装 AWS SDK、`ali-oss`、`cos-nodejs-sdk-v5`；只用本地存储时可以不装。

**对象存储的备份**：应用备份只包含数据库。请开启桶版本控制，并用 `rclone` / `ossutil` / `coscli`
做异地备份；生命周期规则要和应用的保留策略对齐。

**存储自检**：

```bash
MMA_STORAGE_TEST_ENDPOINT=http://127.0.0.1:9000 \
MMA_STORAGE_TEST_BUCKET=meteor-test \
MMA_STORAGE_TEST_ACCESS_KEY_ID=minioadmin \
MMA_STORAGE_TEST_SECRET_ACCESS_KEY=minioadmin \
npm run storage:check
```

会验证 put/get/Range/预签名/分片/delete。也可以对 R2/B2/OSS(S3 模式)/COS(S3 模式) 运行。


### 从 v0.1 迁移

首次启动时如果 `data/meteor.db` 不存在、`data/state.json` 存在，会自动导入事件、修订、
媒体元数据与幂等键，并把原文件改名为 `state.json.imported-<时间戳>`。
导入在事务里完成；失败时原文件不动、服务拒绝启动。设置 `MMA_SKIP_IMPORT=1` 可跳过。

回滚：停服 → 删除 `meteor.db` → 把 `state.json.imported-*` 改回 `state.json` → 用旧版本启动。

## 数据生命周期

默认策略（可在「系统 → 保留与配额」修改）：

| 数据 | 默认 |
| --- | --- |
| 事件元数据 | 永久 |
| 预览图 / 轨迹图 | 365 天 |
| 视频 | 90 天 |
| 回收站 | 7 天 |
| 请求日志 | 30 天 |
| 幂等键 | 7 天 |
| 本地媒体缓存 | 同步成功后 7 天（0 = 立即删） |
| 媒体配额 | 500 GB（仅告警） |

- 收藏（`pinned`）的事件豁免自动清理。
- 媒体过期只删文件与媒体行，事件元数据保留，详情显示「已按保留策略清理」。
- 本地缓存只删**已同步**的副本；未同步/失败保留，直到同步成功或管理员处理。
- 清理任务每天 04:00 跑一次；「预览清理」可先看影响。
- 配额达到 80% 时总览告警，默认**不自动删数据**。

## 备份与体检

```bash
npm run backup                 # SQLite VACUUM INTO + manifest
npm run doctor                 # 检查 DB、本地/缓存媒体、同步状态、孤儿文件
npm run doctor -- --fix        # 清理缺失行与孤儿文件（谨慎）
```

备份文件在 `data/backups/`；恢复时停服、放回 `meteor.db` 与本地媒体再启动。
MySQL 用户请用 `mysqldump`，并确保本地媒体/对象存储一起备份。对象存储的媒体不在应用备份包里，
请用桶版本控制 + `rclone`/`ossutil`/`coscli` 单独备份。

## Docker

```bash
docker compose up -d                                   # SQLite，数据在 ./data
docker compose -f docker-compose.mysql.yml up -d       # app + MySQL 8.4
```

设置环境变量 `MMA_REPORT_TOKEN`、`MMA_ADMIN_PASSWORD`、`MYSQL_PASSWORD` 后再启动。
Docker 镜像默认监听 `0.0.0.0`，因此没有管理员口令时会生成并打印一次。

## 配置

`config.json` 主要字段：

| 字段 | 说明 |
| --- | --- |
| `host` / `port` | 监听地址与端口 |
| `token` | 初始上报 Token |
| `maxMediaMb` / `jsonLimitKb` | 媒体 / JSON 上限 |
| `database.driver` | `sqlite` / `mysql` |
| `database.sqlite.file` | SQLite 文件 |
| `database.mysql.url` | MySQL 连接串 |
| `storage.mediaDir` | 媒体目录 |
| `storage.active` | 当前存储 profile（`local` / `oss` / `cos` / `s3`） |
| `storage.profiles.*` | 各存储驱动配置；密钥只写环境变量名 |
| `storage.localRetentionDays` | 同步成功后本地保留天数；0 = 立即删 |
| `storage.sync.mode` | `async`（默认）/ `sync` |
| `storage.delivery` | `proxy` / `redirect` / `auto` |
| `storage.quotaGb` | 媒体配额 |
| `retention.*` | 保留天数 |
| `timezone` / `nightStartHour` | 观测夜归属 |
| `admin.enabled` / `admin.sessionDays` | 控制台口令 |

环境变量覆盖：

| 变量 | 说明 |
| --- | --- |
| `PORT` / `MMA_TEST_HOST` | 端口 / 监听地址 |
| `MMA_REPORT_TOKEN` | 初始 Token |
| `MMA_DB_DRIVER` | `sqlite` / `mysql` |
| `MMA_DB_URL` | MySQL 连接串 |
| `MMA_DB_SSL` / `MMA_DB_CA` | MySQL TLS |
| `MMA_SQLITE_FILE` / `MMA_MEDIA_DIR` | 路径 |
| `MMA_ADMIN_PASSWORD` | 管理员口令（优先于页面修改） |
| `MMA_STORAGE_QUOTA_GB` | 配额 |
| `MMA_STORAGE_ACTIVE` | 覆盖 active profile |
| `MMA_STORAGE_LOCAL_RETENTION_DAYS` | 本地缓存保留天数 |
| `MMA_STORAGE_SYNC_MODE` | `async` / `sync` |
| `MMA_STORAGE_DELIVERY` | `proxy` / `redirect` / `auto` |
| `MMA_S3_*` / `MMA_OSS_*` / `MMA_COS_*` / `MMA_R2_*` | 对象存储凭据与 endpoint |
| `MMA_RETENTION_*_DAYS` | 保留天数 |
| `MMA_TIMEZONE` / `MMA_NIGHT_START_HOUR` | 观测夜 |
| `MMA_TEST_DATA_DIR` | 数据目录 |
| `MMA_TEST_CONFIG` | 换一份 config |
| `MMA_REPORT_API_DIR` | live 契约目录 |
| `MMA_SKIP_IMPORT=1` | 跳过 v0.1 导入 |

相对路径都相对项目目录。

## 部署

### Linux systemd

仓库带 `deploy/meteor-report-workbench.service` 和 env 示例：

```bash
sudo useradd --system --home /opt/meteor-report-workbench --shell /usr/sbin/nologin meteor
sudo cp -a . /opt/meteor-report-workbench
sudo chown -R meteor:meteor /opt/meteor-report-workbench
sudo cp /opt/meteor-report-workbench/deploy/meteor-report-workbench.env.example /etc/meteor-report-workbench.env
sudo editor /etc/meteor-report-workbench.env
sudo cp /opt/meteor-report-workbench/deploy/meteor-report-workbench.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now meteor-report-workbench
```

数据在 `/var/lib/meteor-report-workbench`；升级时保留。unit 的 `ExecStart` 按实际 Node 路径调整。

### 反向代理 / TLS

应用本身只跑 HTTP；公网请放在 Caddy / Nginx 后面，并至少启用：

- TLS（Caddy 自动证书）。
- 管理员口令（应用内）或代理层 Basic Auth / Cloudflare Access / Tailscale。
- 限制请求体大小与上传速率。

## 安全边界

- 控制台能看 Token 前缀、改设置、删数据，必须有管理员口令；非 loopback 监听时强制。
- 私域用户只拿 Token 调 `/v1/*`，不登录网页，也看不到控制台。
- 默认 loopback；改成 `0.0.0.0` 前先设置 `MMA_ADMIN_PASSWORD`。
- Token 只存 sha256；明文只在创建时显示一次。
- 没有多租户隔离：所有 Token 上报的数据属于同一个部署者；控制台可按 Token 筛选。
- 媒体读取需要控制台会话（`<img>` / `<video>` 自动带 Cookie）。
- `admin.enabled=false` 会关闭控制台口令——只应在受信任的本机环境使用。

## 验证

```bash
npm test              # 临时 SQLite 服务 + 官方 conformance + 扩展 smoke + UI 静态检查
npm run conformance   # 对已运行服务跑官方 13 项
npm run smoke         # 本地行为 + 控制台 API + 导出 + Token 生命周期
npm run storage:check # S3 兼容存储自检（需 MMA_STORAGE_TEST_* 环境变量）
```

`npm test` 不依赖 8787 上已有的服务，也不需要 MMA 源码仓库。
MySQL 验证方式：设置 `MMA_DB_DRIVER=mysql`、`MMA_DB_URL=...` 启动后，对同地址跑
`npm run conformance` 与 `npm run smoke`。
对象存储验证：用 MinIO / R2 / OSS / COS 测试桶设置 `MMA_STORAGE_TEST_*` 后跑 `npm run storage:check`。

CI（`.github/workflows/ci.yml`）在 Windows / macOS / Linux、Node 22/24 上执行 `npm test`。

## 目录结构

```
server.js                   HTTP 服务（/v1 + /api + 静态控制台）
lib/db/                     SQLite / MySQL 适配器与 schema
lib/repo/                   事件、Token、幂等、设置、请求日志
lib/storage/                local / s3 / oss / cos MediaStore
lib/media-sync.js           本地优先 + 后台异步同步队列
lib/auth.js                 管理员口令与会话
lib/retention.js            保留策略 / 本地缓存 / 云对象清理
lib/import-v01.js           v0.1 state.json 导入
public/                     控制台（原生 ES Module）
scripts/                    conformance / smoke / backup / doctor / storage-check
contract/                   内置契约快照
deploy/                     systemd + env 示例
docs/design/                数据平台、控制台与媒体存储设计文档
```

## 路线图

- 对象存储：S3 兼容 + 原生 OSS/COS 已落地；原生七牛 / Azure Blob / GCS 待补。
- 对象存储迁移向导（未来换桶；当前无历史用户，暂不做）。
- PostgreSQL 驱动。
- 多实例 / 共享媒体缓存与队列。
- 用户账号与只读分享（当前刻意不做）。

## 作者

Yao Lu · [mordom@foxmail.com](mailto:mordom@foxmail.com) ·
[https://photohelper.cn/meteormaster](https://photohelper.cn/meteormaster)

## 许可

MIT，Copyright (c) 2026 Yao Lu。见 [LICENSE](LICENSE)；契约快照与第三方说明见
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
