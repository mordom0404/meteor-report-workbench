# 流星控制台 · 数据平台与回看改造方案

- 状态：已确认并落地（v0.2；媒体对象存储 v0.3）
- 日期：2026-11-30
- 范围：数据库存储、媒体存储、数据回看、Token 分发、控制台 UI、部署形态
- 前提：**Meteor Master AI 6.0+**；5.x 及更早版本不支持本控制台的上报链路
- 非目标（本期不做）：用户登录 / 账号体系 / 角色权限 / 多租户隔离

> 2026-11-30 更新：已按推荐组合实现——SQLite 默认 + MySQL 8 可选、媒体本地、
> 单管理员口令、多 Token、六页控制台、保留策略与导出。MySQL 适配器已通过
> 官方 conformance 与扩展 smoke；v0.1 `state.json` 自动导入 SQLite/MySQL 均已验证。
> 本文保留为设计与决策记录，具体实现见 `lib/`、`public/`、`scripts/`。

---

## 0. 结论速览

| 决策点 | 推荐方案 | 一句话理由 |
| --- | --- | --- |
| 内置数据库 | **SQLite**（Node 24 内置 `node:sqlite`） | 单文件、零 npm 依赖、免安装，单节点私域部署足够 |
| 外部数据库 | **MySQL 8 可选**（`mysql2` 驱动） | 覆盖阿里云 RDS / 腾讯云 / PlanetScale / 自建 MySQL |
| 内置 MySQL 服务 | **不做**；用 Docker Compose profile 提供 | 打包 mysqld 的运维成本远高于收益 |
| 媒体存储 | **本地磁盘**默认；S3 兼容 + 原生 OSS/COS（v0.3） | 媒体是存储大头，本地缓存 + 云同步兼顾可靠与扩容 |
| 控制台保护 | **单管理员口令**（非用户系统），仅暴露公网时强制 | 控制台能看 Token、删数据，不能裸奔 |
| 客户端认证 | **多 Token**，哈希存储、可吊销、按渠道统计 | “服务器分发 Token 给私域用户”的正确形态 |
| 回看能力 | 列表筛选 / 搜索 / 分页 → 详情 / 修订 / 媒体 → 统计 / 导出 | 数据管理优先级高于视觉 |
| 数据生命周期 | 事件元数据长期保留；图片、视频**分类型过期**；收藏豁免 | 视频会把磁盘吃光，必须按类型清理 |
| UI | 6 页控制台，原生 HTML/CSS/ES Module，无构建步骤 | 保持“clone 即跑”，不引入前端工具链 |

**需要你拍板的 4 件事见第 17 节。**

---

## 1. 现状与瓶颈

当前实现是合格的联调工作台，但不是可交付给私域用户的服务端：

1. **存储不可扩展**
   `lib/store.js` 把所有事件放在内存 `Map`，每次变更把完整 `state.json` 重写一遍（临时文件 + rename）。
   目前 11 个事件已经 47 KB；事件上千后，每次上报都写 MB 级 JSON，启动也要全量载入。
2. **查询能力缺失**
   `GET /api/state` 固定返回最近 200 条，前端每 2 秒轮询整包；没有分页、时间范围、站点、类别、Token、媒体状态等筛选，也没有搜索。
3. **没有数据生命周期**
   请求日志只在内存；事件、媒体只增不减；没有保留策略、配额、回收站、备份入口。
   一个站一晚 100 条 × 平均 20 MB 媒体 ≈ 2 GB/晚，一年就是 700 GB 量级（视频占绝大多数）。
4. **认证颗粒度太粗**
   只有一个 `config.token`，无法给不同私域用户分发、无法单独吊销、无法知道某条事件是谁上报的。
5. **控制台暴露面**
   只要把 `host` 改成 `0.0.0.0`，同网段任何人都能打开状态页、看到 Token、清空数据。
6. **媒体读取不完整**
   `/media/:id/:kind` 没有 HTTP Range，视频拖动进度条会失效；也没有 ETag / 缓存策略。

---

## 2. 目标与非目标

### 目标

- 部署者只需 Node（或 Docker）即可启动，**不需要先装数据库**。
- 需要时能切换到在线 MySQL / 自建 MySQL，代码与功能一致。
- 事件与媒体**重启不丢、可备份、可迁移、可按策略清理**。
- 控制台能完成日常数据管理：
  按夜 / 站点 / 相机 / 类别 / 流星雨 / 上报者 / 媒体状态筛选，查看详情、修订历史、预览图 / 轨迹图 / 视频，导出数据，收藏与备注。
- 服务器可分发多个 Token 给私域用户，每个 Token 可单独吊销，事件可追溯到 Token。
- UI 从“测试工具”升级为“观测台控制台”，桌面与手机都能用。

### 非目标

- 不做终端用户账号、登录、权限、按用户隔离数据。私域用户只通过 MMA 上报，不登录网页。
- 不做集群 / 多活。MySQL 允许多实例连同一个库，但媒体仍要求共享存储，v1 只保证单实例。
- 不做 MMA 侧改动，契约仍从 `docs/report-api` 热加载。

---

## 3. 总体架构

```
 MMA 客户端（私域用户）
   │  Authorization: Bearer mrw_xxx
   │  POST /v1/events, PUT /v1/events/{id}/media/{kind}
   ▼
 ┌─────────────────────────────────────────────────────────┐
 │  server.js  HTTP 层（保持零框架）                        │
 │  ├── /v1/*   上报 API（契约校验、幂等、修订）             │
 │  ├── /api/*  控制台 API（查询、统计、Token、设置）        │
 │  ├── /media/* 媒体读取（Range / ETag）                    │
 │  └── /        控制台静态页（原生 HTML/CSS/JS）            │
 └───────────────┬───────────────────────────┬─────────────┘
                 │                           │
        ┌────────▼────────┐         ┌────────▼─────────┐
        │ Repository 层    │         │ MediaStore 层     │
        │ 事件/修订/媒体   │         │ local / s3(二期)  │
        │ Token/幂等/日志  │         └────────┬─────────┘
        └────────┬────────┘                  │
                 │                           ▼
        ┌────────▼────────┐          data/media/<hash>/<kind>.<ext>
        │ SQLite / MySQL   │
        └──────────────────┘
```

关键约束：

- **HTTP 层不直接写 SQL**，全部经过 `lib/repo/*`，SQLite 与 MySQL 共用同一套查询语义。
- **契约驱动校验保持不变**，DB 只索引稳定字段；新增字段继续落在 `payload` JSON 里，不阻塞上报。
- **单进程、单实例**为默认部署形态，同步 SQLite 足够；MySQL 只是把元数据外置。

---

## 4. 数据库方案对比

| 方案 | 部署门槛 | 数据规模 | 在线 / 自建 MySQL | 多实例 | 工作量 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| A. 只内置 SQLite | 最低，零依赖 | 单节点百万级事件无压力 | 不支持 | 不支持 | 小 | 够用但堵死云数据库诉求 |
| **B. SQLite 默认 + MySQL 可选** | 默认最低；MySQL 用户自行提供 | 两者都覆盖 | 支持 | MySQL 可以（媒体需共享） | 中 | **推荐** |
| C. 只用 MySQL | 每个部署者先装 MySQL | 大 | 支持 | 支持 | 中 | 首跑门槛高，私域部署不友好 |
| D. SQLite + MySQL + PostgreSQL | 同 B，多一个选择 | 大 | 支持（PG 系） | 支持 | 中偏大 | 需要覆盖 Supabase/Neon 时再上 |
| E. 应用内置 MySQL 服务 | 安装包巨大 | 大 | 支持 | 支持 | 很大 | 不建议 |

### 4.1 为什么默认 SQLite

- 私域部署的典型规模：1–10 个站，每晚几十到几百条事件，元数据一年不到 100 MB；SQLite 完全够。
- 免安装、免端口、免账号；备份就是复制 `meteor.db`（或用在线备份命令），恢复就是放回去。
- Node 24 LTS 已内置 `node:sqlite`（v24.15 起为 Release Candidate，不再需要实验 flag），可以继续保持**零 npm 运行时依赖**。
- 用 WAL + `busy_timeout`，单进程写入没有并发问题；查询走索引，10 万级事件的分页仍在毫秒级。

### 4.2 为什么不做“内置 MySQL”

- MySQL 官方镜像/安装包数百 MB，常驻内存 300–500 MB；放在 NAS、迷你主机、Windows 办公机上不现实。
- 需要额外处理 root 密码、端口冲突、升级、字符集、时区、备份恢复、开机自启；这些都会变成项目维护责任。
- 私域用户规模用不上 MySQL 的并发能力；真正需要 MySQL 的部署者，通常已经有 RDS 或 Docker。
- 折中：提供 `docker-compose.mysql.yml`，一条命令起 MySQL + 应用。**MySQL 是可选部署件，不是应用内置件。**

### 4.3 MySQL 的适用与限制

适用：

- 已经有机房 / 云数据库，想统一运维与备份。
- 需要多个应用实例（但仍需共享媒体目录或对象存储）。
- 云厂商托管：阿里云 RDS、腾讯云 CDB、AWS RDS/Aurora、PlanetScale、TiDB Cloud 等 MySQL 协议服务。

限制：

- **只有元数据在 MySQL**。如果媒体仍在本地磁盘，换机器/扩容时媒体不会跟着走；正式上云建议二期接对象存储。
- 在线数据库有网络延迟，事件写入会多几个 RTT；上报频率低，影响可忽略。
- 需要 TLS（云数据库基本强制）与连接池；配置写在环境变量，不写进仓库。
- 多实例写入需要处理迁移锁（`GET_LOCK`），媒体读取需要共享存储，v1 文档明确“单实例推荐”。

### 4.4 PostgreSQL 要不要一起支持

建议**先不做**，但 Repository 接口按多驱动设计。若你的私域用户大量使用 Supabase / Neon / 自建 PG，再加一个 `pg` 驱动，预计增加 1–2 天开发和一组集成测试。见第 17 节决策。

### 4.5 Node 版本基线

- `node:sqlite` 需要 Node **22.13+**（无 flag），推荐 **Node 24 LTS**。
- 项目 `engines` 从 `>=18` 抬到 `>=22.13`；Node 18 已 EOL，Node 20 也已 EOL。
- 启动脚本加 `--disable-warning=ExperimentalWarning`，避免每次启动打印 SQLite 实验警告。
- 如果必须兼容 Node 18，只能改用 `better-sqlite3`（原生模块，需要 `npm install` 和预编译二进制），会破坏“clone 即跑”。**不推荐**。

---

## 5. 配置设计

`config.json` 保持“基础设施配置”，运行期可改的业务设置（保留天数、配额、站点显示名）放数据库 `settings` 表，由控制台修改。

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "token": "bootstrap-token-change-me",
  "database": {
    "driver": "sqlite",
    "sqlite": { "file": "./data/meteor.db" },
    "mysql": {
      "url": "mysql://meteor:password@127.0.0.1:3306/meteor",
      "ssl": false,
      "poolSize": 5
    }
  },
  "storage": {
    "driver": "local",
    "mediaDir": "./data/media",
    "quotaGb": 500
  },
  "retention": {
    "eventDays": 0,
    "imageDays": 365,
    "videoDays": 90,
    "trashDays": 7,
    "requestLogDays": 30
  },
  "timezone": "Asia/Shanghai",
  "nightStartHour": 12,
  "admin": {
    "enabled": true,
    "sessionDays": 7
  }
}
```

环境变量覆盖（部署时优先）：

| 变量 | 说明 |
| --- | --- |
| `MMA_DB_DRIVER` | `sqlite` / `mysql` |
| `MMA_DB_URL` | MySQL 连接串（含密码，建议只放 env / secret） |
| `MMA_DB_SSL` | `1` 启用 TLS；或给 CA 路径 |
| `MMA_SQLITE_FILE` | SQLite 文件路径 |
| `MMA_MEDIA_DIR` | 媒体目录 |
| `MMA_STORAGE_QUOTA_GB` | 存储配额 |
| `MMA_ADMIN_PASSWORD` | 控制台管理员口令（首次或重置） |
| `MMA_TIMEZONE` / `MMA_NIGHT_START_HOUR` | 夜间归属计算 |

> 迁移自 v0.1 时，`data/state.json` 会被导入；原文件保留为 `state.json.imported-<时间戳>`，可回滚。

---

## 6. 数据模型

统一约定：

- 主键用应用生成的字符串 ID（Token 用 `tk_`，请求日志用 ULID），不依赖自增，SQLite/MySQL 行为一致。
- 时间统一存 **BIGINT 毫秒（UTC）**，API 输出 ISO 8601；避免方言的 DATE/TIME 差异。
- 事件原始 payload 存 `TEXT`（MySQL 用 `LONGTEXT`），不做 JSON 强类型，保证契约新增字段零迁移。
- 不建外键，删除在事务里由代码保证；简化批量清理与跨库迁移。
- 软删除：`deleted_at_ms`；回收站保留 `trashDays` 天后物理清理。
- `night_date` 在写入时按 `timezone` + `nightStartHour` 计算（默认 12:00 为界），用于按夜统计；改时区后提供回填命令。

### 6.1 表结构

#### `events` — 事件当前版本（一行一个 event_id）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `event_id` | TEXT PK | 契约里的 event_id |
| `schema_id` | TEXT | 例如 `mma.event/1` |
| `revision` | INT | 当前修订号 |
| `first_received_at_ms` | BIGINT | 首次接收 |
| `received_at_ms` | BIGINT | 本修订接收时间（列表默认排序） |
| `updated_at_ms` | BIGINT | 最后更新（含媒体上传） |
| `observed_at_ms` | BIGINT NULL | 观测时间 |
| `detected_at_ms` | BIGINT NULL | 检测时间 |
| `night_date` | TEXT | `YYYY-MM-DD`，按观测夜 |
| `station_id` / `station_name` | TEXT | 站点 |
| `camera_id` | TEXT | 相机 |
| `mode` | TEXT | live / replay / test… |
| `app_version` | TEXT | MMA 版本 |
| `session_id` | TEXT | 会话 |
| `is_test` | INT | 0/1 |
| `target_count` | INT | 目标数 |
| `primary_class` | TEXT | 第一个 target 的 class |
| `primary_shower` | TEXT | 第一个带流星雨的 designation |
| `token_id` | TEXT | 首次上报的 Token（归属） |
| `last_token_id` | TEXT | 最近一次上报的 Token |
| `body_hash` | TEXT | 当前 payload 的 sha256 |
| `key_format_ok` | INT | Idempotency-Key 是否符合 `event_id:revision` |
| `unknown_fields` | TEXT | JSON 数组 |
| `payload` | TEXT | 当前完整事件 JSON |
| `search_text` | TEXT | 小写拼接：event_id / session / 站点 / 相机 / 备注 |
| `pinned` | INT | 收藏，豁免自动清理 |
| `note` | TEXT | 管理员备注 |
| `deleted_at_ms` | BIGINT NULL | 软删除时间 |
| `deleted_reason` | TEXT | 手动 / 保留策略 |

索引：

```
(received_at_ms DESC, event_id DESC)   -- 默认列表 / 游标分页
(observed_at_ms DESC, event_id)        -- 按观测时间
(night_date, received_at_ms DESC)      -- 按夜统计
(station_id, received_at_ms DESC)
(camera_id, received_at_ms DESC)
(token_id, received_at_ms DESC)
(is_test, received_at_ms DESC)
(pinned, received_at_ms DESC)
(deleted_at_ms)
```

#### `event_revisions` — 每次被接受的修订完整快照

| 列 | 说明 |
| --- | --- |
| `event_id` + `revision` | 复合主键 |
| `body_hash` | payload sha256 |
| `received_at_ms` | 接收时间 |
| `token_id` | 本次上报者 |
| `payload` | 完整 JSON（旧数据导入时可能为 NULL） |
| `payload_available` | 0/1，v0.1 只有哈希的历史修订标 0 |

用途：修订时间线、payload diff、“某条事件被谁在什么时候改过”。

#### `event_media` — 媒体元数据

| 列 | 说明 |
| --- | --- |
| `event_id` + `kind` | 复合主键（preview / track_image / video） |
| `storage` | `local` / `s3` |
| `file_key` | 相对 mediaDir 的路径，或对象 key |
| `size` | 字节 |
| `sha256` | 内容哈希 |
| `content_type` | 例如 `video/mp4` |
| `uploaded_at_ms` | 上传时间 |

媒体过期时删除该行 + 文件，事件保留，详情显示“已按保留策略清理”。

#### `event_classes` / `event_showers` — 筛选与统计的派生表

```
event_classes(event_id, class)          PK(event_id, class)
event_showers(event_id, designation, iau_no, name_cn) PK(event_id, designation)
```

写入事件时同步重建；用于“按类别 / 流星雨筛选”和统计。

#### `tokens` — 客户端 Token

| 列 | 说明 |
| --- | --- |
| `id` | `tk_...` |
| `label` | 例如“张三-主站” |
| `token_hash` | sha256，**不存明文** |
| `token_prefix` | 前 8 位，用于列表展示 |
| `scopes` | JSON，例如 `{"station_ids":["S01"]}`，可空 |
| `created_at_ms` / `last_used_at_ms` / `revoked_at_ms` | 生命周期 |
| `note` | 备注 |

- 创建时只显示一次明文；之后只能看前缀。
- 吊销不删除行，保留历史归属。
- `last_used_at_ms` 每 Token 最多每分钟写一次，避免每个请求都写库。

#### `idempotency` — 幂等键

`key` PK、`body_hash`、`event_id`、`revision`、`response`（JSON）、`created_at_ms`、`expires_at_ms`。
保留 7 天，每小时清理；行为与当前完全一致（同 key 同 body → `duplicate:true`；不同 body → 409）。

#### `request_log` — 请求日志

`id`（ULID）、`ts_ms`、`method`、`path`、`status`、`duration_ms`、`token_id`、`event_id`、`error_code`、`note`、`ip_hash`。
只记 `/v1/*` 与控制台变更操作，不记轮询；默认保留 30 天，控制台可筛选错误。

#### `settings` — 运行期设置

`key` / `value` / `updated_at_ms`。存保留策略、配额、站点显示名、控制台口令哈希、迁移标记等。

#### `schema_migrations`

`version` / `applied_at_ms`。启动时顺序执行迁移；MySQL 用 `GET_LOCK` 防止多实例并发迁移。

---

## 7. 写入路径

### 7.1 事件 `POST /v1/events`

保持现有语义（幂等、stale、同修订不同 body 保留旧内容、未知字段记录），只把内存操作换成事务：

```
1. 校验 Token → token_id（scopes 若限制站点则校验）
2. 校验 Idempotency-Key / schema（与现在一致）
3. 查 idempotency（未过期）
   ├─ 命中且 hash 相同 → 200 duplicate
   └─ 命中且 hash 不同 → 409
4. 查 events 当前 revision
   ├─ 更低 revision → 200 stale
   ├─ 相同 revision 且 body 相同 → duplicate，补写 idempotency
   ├─ 相同 revision 且 body 不同 → stale，保留旧内容
   └─ 更高或新事件 → 事务写 events + event_revisions + classes/showers
5. 写 idempotency（TTL 7 天）
6. 返回 201/200
```

事务内用行锁（MySQL `SELECT ... FOR UPDATE`；SQLite 写事务天然串行）避免并发同键。

### 7.2 媒体 `PUT /v1/events/{id}/media/{kind}`

流程不变：流式写临时文件 → 边写边算 sha256 → 校验 `X-Content-SHA256` → rename → 事务更新 `event_media` 与 `events.updated_at_ms`。

新增：

- 上传失败 / 拒绝写 `request_log`，控制台能看到“哪条事件的视频没传上来”。
- 同一 `event_id + kind` 重传覆盖旧文件；旧文件若路径不同则删除。
- 媒体大小与类型仍由契约 + `maxMediaMb` 控制。

### 7.3 媒体读取 `GET /media/{id}/{kind}`

- 支持 `Range: bytes=...` → `206 Partial Content`，视频可拖动。
- `ETag` 用 sha256，`Cache-Control: private, no-cache`；命中 `If-None-Match` 返回 304。
- 若启用控制台口令，媒体读取需要会话 Cookie（`<img>` / `<video>` 自动带）。

---

## 8. 数据回看（控制台 API）

统一前缀 `/api`，JSON；分页用游标，不用 offset（避免深分页退化）。

### 8.1 事件列表

```
GET /api/events?
  from=2026-11-01&to=2026-11-30        # 接收时间范围，ISO 或 YYYY-MM-DD
  night=2026-11-29                     # 按观测夜
  station=S01&camera=C01
  class=meteor&shower=GEM
  token=tk_xxx
  test=exclude|only|include            # 默认 exclude
  media=any|none|preview|video|track_image
  pinned=1
  q=关键词                              # event_id / session / 站点 / 相机 / 备注
  deleted=active|trash                  # 默认 active
  sort=received_at|observed_at|updated_at|event_id
  cursor=<opaque>&limit=50              # limit ≤ 100
```

返回：

```json
{
  "items": [
    {
      "id": "demo-20221214-194147-002",
      "revision": 2,
      "mode": "live",
      "test": true,
      "observed_at": "2022-12-14T19:41:47+08:00",
      "received_at": "2026-11-30T12:00:00.000Z",
      "night_date": "2022-12-14",
      "station": { "id": "DEMO-STATION-01", "name": "Demo Station" },
      "camera_id": "DEMO-CAM-01",
      "target_count": 1,
      "classes": ["meteor"],
      "shower": "GEM",
      "media": { "preview": 45678, "video": 12345678 },
      "token": { "id": "tk_x", "label": "张三-主站" },
      "pinned": false,
      "flags": ["unknown_fields", "test"]
    }
  ],
  "nextCursor": "...",
  "total": 1234,
  "facets": { "stations": [], "cameras": [], "classes": [], "showers": [] }
}
```

`total` 用于“共 N 条”；事件量极大时可改为 `totalApprox`。`facets` 可单独走 `/api/facets` 缓存，列表接口先不带。

### 8.2 事件详情 / 修订 / 请求

```
GET /api/events/{id}                    # summary + payload + media + revisions + token + note
GET /api/events/{id}/revisions/{rev}    # 指定修订 payload
GET /api/events/{id}/requests           # 该事件相关请求（上传失败、stale、duplicate）
PATCH /api/events/{id}                  # { pinned, note }
POST /api/events/delete                 # { ids: [], reason }
POST /api/events/restore                # { ids: [] }
```

### 8.3 统计 / 概览 / 筛选面

```
GET /api/overview?range=tonight|7d|30d
GET /api/stats?from&to&groupBy=night|station|class|shower|token|media
GET /api/facets?from&to
```

统计返回：事件数 / 真实 / 测试 / 媒体字节 / 上传失败数，按夜、站点、类别、流星雨、Token 分组；存储按 kind 分。

### 8.4 导出

```
GET /api/export/events?format=csv|jsonl&<同列表筛选>   # 流式
GET /api/export/events/{id}.zip                        # payload + 三个媒体
```

ZIP 用 Node `zlib` 自己写（store 模式即可，媒体本身已压缩），不引第三方包；大文件流式输出。

### 8.5 Token / 设置 / 系统

```
GET    /api/tokens
POST   /api/tokens                      # { label, scopes } → 明文只返回一次
PATCH  /api/tokens/{id}                 # label / scopes
POST   /api/tokens/{id}/revoke
GET    /api/settings
PUT    /api/settings                    # retention / quota / timezone / nightStartHour
GET    /api/system                      # 版本、Node、DB 驱动、DB 大小、媒体大小、配额、契约
GET    /api/logs?level=error&cursor=&limit=
POST   /api/maintenance/cleanup         # 立即跑一次保留清理（dryRun 可选）
POST   /api/maintenance/backup          # SQLite：VACUUM INTO，返回下载
```

兼容性：保留 `GET /api/state`（从 DB 取最近 200 条、契约、统计），现有 `scripts/smoke.js` /
`self-check.js` 不改也能过；新 UI 不再用它。

---

## 9. Token 与访问控制

### 9.1 客户端 Token

- 格式：`mrw_` + 32 字节随机（base64url），约 47 字符。
- 存储：只存 sha256；列表显示前缀 + 标签。
- 分发：控制台创建 → 明文弹窗（复制到 MMA）→ 关闭后不可再查看；丢失只能吊销重发。
- 吊销：`revoked_at_ms`，鉴权缓存立即失效；历史事件仍保留 token 标签。
- 归属：`events.token_id` = 首次上报 Token；每个修订记录本次 Token。
- 可选站点范围：`scopes.station_ids`，不匹配返回 `403 TOKEN_SCOPE_DENIED`（默认不限制）。
- 兼容：首次启动时把 `config.token` 种进 `tokens` 表（标签“初始 Token”），之后以数据库为准；`config.token` 仅用于空库引导和本地测试。

### 9.2 控制台访问

这不是用户系统，是**部署者自己的管理口令**：

- 控制台能看 Token 前缀、改设置、删数据，必须有保护。
- 默认：监听 `127.0.0.1` 时可免口令（现状体验）；监听 `0.0.0.0` / 公网时**强制**要求口令，否则拒绝启动并打印解决方式。
- 口令用 scrypt 哈希存 `settings`；`MMA_ADMIN_PASSWORD` 用于首次设置/重置；自动生成时在启动日志打印一次。
- 登录后签发 HMAC 签名的 `HttpOnly` + `SameSite=Strict` Cookie；默认 7 天；退出即失效。
- 变更类请求要求同源头 + `X-MRW-Request: 1`（CSRF 双保险）。
- 登录失败限速（IP + 全局），日志记录。
- 也可用反向代理 Basic Auth / Cloudflare Access / Tailscale；文档给 Caddy、Nginx 示例。
- `/v1/*` 只认 Bearer Token，不认控制台 Cookie；`/media/*` 与控制台同源，走 Cookie。

> 如果坚持“完全不要口令”，就保持只监听 loopback，远程用 SSH 隧道 / 反向代理加认证。见第 17 节。

---

## 10. 数据生命周期

### 10.1 保留策略（按类型）

| 数据 | 默认 | 说明 |
| --- | --- | --- |
| 事件元数据 | 永久 | 删除策略可配 `eventDays`，0 = 永久 |
| 预览图 / 轨迹图 | 365 天 | 体积中等，保留较久 |
| 视频 | 90 天 | 体积最大，优先清理 |
| 回收站 | 7 天 | 软删除后可恢复 |
| 请求日志 | 30 天 | 只保留有诊断价值的 |
| 幂等键 | 7 天 | 契约要求的最小窗口 |

- **收藏（pinned）** 的事件豁免所有自动清理，直到取消收藏。
- 每个事件详情显示媒体是否“已过期清理”；不会因为媒体过期而删事件。
- 清理任务每天本地时间 04:00 跑一次；也支持“立即清理（预览影响）”。
- 删除顺序：先删视频 → 再删图片 → 最后按 `eventDays` 删事件；每批 500 条，避免长事务。

### 10.2 配额与告警

- `storage.quotaGb` 默认 500 GB；控制台总览显示使用率。
- 达到 80% / 90% 时在总览与服务日志告警；**默认不自动删数据**（避免误删）。
- 可选 `onQuota: prune`：按“最旧、未收藏、视频优先”清理，并在操作日志留痕。
- 单文件上限仍是 `maxMediaMb`；媒体过多时在 UI 提示调小 MMA 视频配置。

### 10.3 备份 / 恢复

- SQLite：`POST /api/maintenance/backup` 或 `npm run backup`，用 `VACUUM INTO` 生成一致性快照；包含 `meteor.db` + `manifest.json`（版本、计数、媒体清单）。
- 媒体：推荐 rsync / 卷快照；`npm run backup -- --with-media` 可打包（体积大，慎用）。
- MySQL：文档给 `mysqldump --single-transaction` 示例；应用内导出 JSONL 作为兜底。
- 恢复：停服 → 放回 DB + `data/media` → 启动；启动时校验媒体引用，缺失的标为过期。
- 控制台“系统”页显示最近备份时间与数据计数。

### 10.4 数据一致性

- 启动时轻量校验：`event_media` 指向的文件是否存在；缺失则删除该行并记日志（与当前行为一致）。
- 提供 `npm run doctor`：检查 DB 完整性（SQLite `PRAGMA integrity_check`）、孤立媒体文件、过期数据统计。
- 孤儿媒体清理：扫描 `data/media`，删除 DB 中无引用的文件（需确认后执行）。

---

## 11. 控制台 UI

### 11.1 信息架构

左侧导航 + 顶部状态栏：

1. **总览** — 昨夜/今晚摘要、关键指标、按小时分布、最近事件、存储与保留状态、系统检查清单。
2. **事件** — 筛选条 + 数据表 / 画廊切换、批量选择、导出、分页。
3. **事件详情** — 媒体查看器、元数据、原始 JSON、修订时间线、相关请求、备注/收藏/下载。
4. **统计** — 按夜 / 站点 / 类别 / 流星雨 / Token 的图表与表格，存储增长。
5. **渠道（Token）** — 创建、吊销、按 Token 看事件量、一次性复制接入信息。
6. **系统** — 运行状态、契约、数据库、媒体与配额、保留策略、备份/清理、请求日志、危险区。

“调试工具”（发送样例、conformance、清空数据）收进“系统 → 调试”，不再占据首页。

### 11.2 关键交互

- 路由用 `#/events`、`#/events/:id`、`#/stats` 等 hash，服务端不需要 rewrite，刷新不 404。
- 筛选条件写进 URL query（hash 内），可收藏 / 分享当前视图。
- 事件列表：默认“排除测试事件”；行内显示媒体图标、修订数、未知字段、上传失败标记。
- 详情：左媒体（预览 / 轨迹 / 视频切换，视频原生控件 + Range），右信息（概要 / 原始 JSON 树 / 修订 diff / 请求）；移动端上下堆叠。
- 键盘：`/` 聚焦搜索，`j/k` 上下移动，`Enter` 打开，`Esc` 关闭。
- 空状态给下一步动作（“在 MMA 里点测试连接”“发送样例事件”）。
- 危险操作二次确认（输入事件数或 `DELETE`）。

### 11.3 视觉方向（“夜间观测台”）

- 深色底 `#0b1118`，面板 `#121b24`，细边框 `#223040`，正文 `#e6edf5`，次要 `#8fa3b8`。
- 强调色：青绿 `#4fd1c5`（正常 / 数据），琥珀 `#f6ad55`（警告 / 测试），红 `#fc8181`（错误 / 删除）。
- 字体：系统无衬线 + 等宽显示事件 ID / sha256；数字用 tabular-nums。
- 轻量星空背景（CSS 径向渐变，不引图片）；卡片 10px 圆角、1px 边框，不做重阴影。
- 图表用内联 SVG / Canvas 手写，不引图表库。
- 桌面优先，390px 宽可用；移动端底部导航 + 筛选抽屉。
- 支持 `prefers-reduced-motion`；焦点态清晰；对比度达 WCAG AA。

### 11.4 技术选择

- 继续原生 HTML + CSS + ES Module，拆成 `public/js/pages/*`、`public/js/components/*`，**不引入构建步骤**。
- 状态管理用简单 store + hash router；列表分页用“加载更多”/游标，避免复杂虚拟滚动。
- CSP 保持 `default-src 'self'`，不引外部字体 / CDN。
- 这样部署者仍然 `git clone` + `npm start` 就能用；MySQL 用户才需要 `npm install mysql2`。

---

## 12. 部署形态

### 12.1 原生（Windows / macOS / Linux）

- 保持 `start.cmd` / `start.sh` 双击启动，自动打开浏览器。
- 检查 Node ≥ 22.13（推荐 24 LTS），不满足时给出明确提示。
- SQLite 文件在 `data/meteor.db`，媒体在 `data/media`；备份整个 `data` 即可。
- `stop.cmd` / `stop.sh` 不变。

### 12.2 Linux systemd

更新 `deploy/meteor-report-workbench.service`：

- `Environment=MMA_DB_DRIVER=sqlite`
- `Environment=MMA_TEST_DATA_DIR=/var/lib/meteor-report-workbench`
- `StateDirectory=meteor-report-workbench`
- `ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning /opt/.../server.js`
- 保留 `ProtectSystem=strict`，只放开数据目录。

### 12.3 Docker

新增：

- `Dockerfile`（`node:24-bookworm-slim`，非 root 用户，`/data` 卷）。
- `docker-compose.yml`：app + `./data:/data`，默认 SQLite。
- `docker-compose.mysql.yml`：`mysql:8.4` + app 环境变量 `MMA_DB_DRIVER=mysql`，健康检查、初始化库、字符集 `utf8mb4`。
- 反向代理示例：Caddy（自动 TLS + Basic Auth）或 Nginx。

### 12.4 在线数据库

- 文档给出阿里云 RDS / 腾讯云 / PlanetScale 的 `MMA_DB_URL` 与 TLS 配置示例。
- 提醒：在线 DB 只存元数据；媒体要配对象存储或云盘，否则换机丢媒体。
- 首次连接自动建表；多实例迁移用锁；建议单实例。

---

## 13. 从 v0.1 迁移

1. 启动时检测：`data/meteor.db` 不存在 且 `data/state.json` 存在 → 进入导入。
2. 先备份 `state.json` 为 `state.json.imported-<时间戳>`；导入成功后写 `settings.migrated_from_v01=1`。
3. 导入内容：
   - `events`：当前 revision、时间、站点、相机、payload、未知字段、幂等格式标记；
   - `event_revisions`：`history` 里的哈希（payload 标不可用）+ 当前 revision 的 payload；
   - `event_media`：从 state 的媒体 meta 取 size / sha256 / content_type，校验文件存在；
   - `idempotency`：未过期的键；
   - 派生表：classes / showers 从 payload 计算。
4. 校验：事件数、媒体数、幂等键数与 state 对比，写入日志；不一致则保留原文件并报错，不启动写入。
5. 回滚：停服 → 删除 `meteor.db` → 把 `state.json.imported-*` 改回 `state.json` → 用旧版本启动。
6. 也提供 `npm run migrate -- --dry-run` 先看计数。

---

## 14. 测试与验收

### 14.1 必须保持

- 官方 conformance 13 项全过（幂等、revision、stale、媒体、错误码）。
- `npm test` 在 Windows / macOS / Linux 的 Node 22 / 24 上通过。
- 现有 smoke 对 `/api/state`、`/api/events/:id`、`/media` 的断言继续通过（响应只增字段）。

### 14.2 新增测试

- Repository 单元测试（`node:test`）：事件写入 / stale / duplicate / 修订 / 媒体元数据 / 清理 / 游标。
- 迁移测试：构造 v0.1 `state.json` → 导入 → 计数与 payload 一致。
- 查询测试：1 万条种子事件，筛选 + 分页 + 统计的响应时间（本机目标 < 200 ms）。
- MySQL 集成测试：CI service container，跑同一套 smoke；本地用 `MMA_TEST_MYSQL_URL` 启用。
- 媒体 Range 测试：`Range: bytes=0-9` 返回 206 与前 10 字节。
- UI 冒烟：各页面 200、静态资源存在、无 CSP 违规（手动 + 简单检查）。

### 14.3 验收口径

- 重启后事件、Token、媒体、备注都在。
- 10 万条事件时列表首屏 < 300 ms，翻页稳定。
- 导入 v0.1 数据后，事件数与媒体数一致。
- 手机宽度 390px 下可完成“筛选 → 打开事件 → 看视频 → 收藏”。
- 备份文件可在干净目录恢复并通过 `doctor`。

---

## 15. 分期与工作量

| 阶段 | 内容 | 产出 | 估时 |
| --- | --- | --- | --- |
| M1 存储内核 | DB 抽象、SQLite 驱动、schema、迁移、Repository、事件/媒体/幂等改写、v0.1 导入 | 服务跑在 SQLite 上，conformance + smoke 全过 | 3–4 天 |
| M2 查询与 API | 列表筛选/游标、详情/修订、统计、facets、导出、媒体 Range/ETag | 控制台所需 API 完整 | 2–3 天 |
| M3 Token 与生命周期 | 多 Token、控制台口令、保留策略、配额、请求日志、备份/doctor | 可交给私域用户使用 | 2–3 天 |
| M4 控制台 UI | 6 页、设计系统、路由、响应式、详情媒体、导出/收藏/备注 | 新 UI 上线 | 4–6 天 |
| M5 MySQL 与部署 | mysql2 驱动、TLS、迁移锁、Docker compose、systemd、文档 | 在线/自建 MySQL 可用 | 2–3 天 |
| M6 加固 | 测试补齐、CI、性能、备份恢复演练、文档 | 可发布 v0.2 | 2–3 天 |

合计约 **15–22 个开发日**。建议按 M1 → M2 → M3 先交付“数据可靠 + API 可用”，M4 再换 UI；每阶段都可运行、可回滚。

---

## 16. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| `node:sqlite` 仍是 RC | 升级 Node 可能改 API | 锁定 Node 24 LTS；Repository 隔离；必要时切换 `better-sqlite3` |
| SQLite 单写者 | 高并发上传排队 | 本场景 QPS 低；WAL + busy_timeout；批量清理分批 |
| MySQL 方言差异 | 查询在两边行为不同 | 只用 ANSI 子集；CI 跑 MySQL 集成；迁移/清理单独测 |
| 媒体占满磁盘 | 服务不可用 | 按类型保留 + 配额告警 + 收藏；文档给清理策略 |
| 在线 DB 但媒体本地 | 换机 / 灾备丢媒体 | 文档明确；二期对象存储；备份同时覆盖 DB 与 data |
| 无口令的控制台暴露 | Token / 数据泄露 | 非 loopback 强制口令；文档给反代方案 |
| v0.1 导入不一致 | 数据损坏 | 先备份、dry-run、计数校验、失败不启动 |
| 多实例共享媒体 | 404 | v1 明确单实例；多实例需共享存储 / 对象存储 |

---

## 17. 已确认的决策（2026-11-30）

- **数据库**：B —— SQLite 默认 + MySQL 可选。已实现 `lib/db/sqlite.js`、`lib/db/mysql.js`、两套 schema。
- **媒体**：本地磁盘；S3 兼容对象存储留作二期。
- **控制台保护**：单管理员口令；非 loopback 监听时强制，loopback 且未设置口令时免登录。
- **Token**：多 Token，哈希存储、可吊销、可统计、可选站点范围。
- **交付顺序**：M1 存储 → M2 API → M3 Token/生命周期 → M4 UI → M5 MySQL/部署 → M6 加固；已按此顺序完成。
- **Node 基线**：22.13+（推荐 24 LTS）；start 脚本和 CI 已按此调整。
- **产品命名**：**Meteor Master Observatory / Meteor Master 流星观测台**；仓库名保留 `meteor-report-workbench`。

### 实现与验证

- SQLite 与 MySQL 8.0.43 均跑通官方 conformance 13 项与扩展 smoke（列表/统计/导出/Token/回收站）。
- v0.1 `data/state.json` → SQLite / MySQL 导入均验证（11 个事件、媒体元数据）。
- UI 六页：总览、事件、事件详情、统计、渠道、系统；桌面 1440 与移动 390 已人工检查。
- Docker / systemd / 环境变量示例已加入仓库；Docker 构建未在当前机器验证（本机无 Docker）。

---

## 附录 A：与现有代码的映射

| 现有 | 改造后 |
| --- | --- |
| `lib/store.js`（内存 Map + state.json） | `lib/repo/events.js` + `lib/db/*` + `lib/media.js` |
| `server.js` 内 `handleEventPost` / `handleMediaPut` | 保留 HTTP 编排，业务写操作调用 Repository（异步） |
| `config.token` 单 Token | `tokens` 表 + 首次引导种入；`requireAuth` 查库，多 Token 可吊销 |
| `requestLog` 内存数组 | `request_log` 表 + 控制台查询 |
| `public/index.html` + `app.js` + `styles.css` | `public/js/` 多页面 + `public/css/` |
| `/api/state` | 保留兼容；新 UI 用 `/api/events`、`/api/overview` 等 |
| `data/media/<hash>/<kind>` | 不变；DB 存相对 key，为 S3 预留 `storage` 字段 |
