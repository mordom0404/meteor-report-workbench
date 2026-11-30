# 媒体存储与对象存储接入方案

- 状态：已确认，M7.1–M7.5 已实现（迁移向导除外）
- 日期：2026-11-30
- 范围：把本地 `data/media` 扩展为可插拔的对象存储，支持国内常用服务与海外常见服务
- 关联：[storage-and-console.md](storage-and-console.md)

> 实现状态：`local` / `s3` / 原生 `oss` / 原生 `cos` 驱动、异步同步队列、
> `localRetentionDays`、proxy/auto 302、ZIP/retention/doctor/系统页已完成。
> 历史迁移命令未做（当前没有真实用户）。

---

## 0. 结论

**推荐：统一的 S3 兼容驱动 + 少量原生驱动 + 本地先落盘、后台异步同步。**

- **S3 兼容层**覆盖绝大多数服务：AWS S3、Cloudflare R2、Backblaze B2、MinIO、
  DigitalOcean Spaces、Wasabi，以及阿里云 OSS、腾讯云 COS、七牛 Kodo 的 S3 兼容模式。
- **原生驱动**补两个中国用户最常用、S3 兼容有摩擦的服务：阿里云 OSS（`ali-oss`）、
  腾讯云 COS（`cos-nodejs-sdk-v5`）。
- **上传先落本地、立即返回，再由后台队列同步到云桶**。这样 200MB 视频不会把 MMA 请求
  卡在云上传上；云桶暂时不可用时数据也已经在本地，不会丢。同步成功后按配置保留本地副本
  （默认 7 天，0 = 成功后立即删）。
- **下载默认由服务器代理**；可选 `auto`：视频超过阈值时 302 到短期签名 URL。
- 媒体行记录**存储 profile** 与**同步状态**；支持「本地 + 多个云桶」并存，不把用户锁死在一个桶里。
- 存储 SDK 全部做成 **optional dependency**，默认 SQLite/本地磁盘仍然零依赖。

一句话：**一个 `MediaStore` 接口 + `local` / `s3` / `oss` / `cos` 四个驱动，
本地缓存 + 异步同步队列，S3 用 provider preset 覆盖长尾，迁移/保留/清理按 profile 工作。**

### 已确认的决策（2026-11-30）

- Provider 范围：**B — S3 通用 + 原生 OSS/COS**。
- 下载分发：**proxy 默认 + 视频 auto 302**。
- 本地副本：**上传云成功后再计时；默认保留 7 天；配置 0 = 成功后立即删除**。
- 凭据：**环境变量 / config 只写变量名**，不把明文密钥放进仓库或数据库。
- 旧数据：当前没有真实用户，不需要历史迁移；下面仍保留可选的迁移命令，供未来换桶使用。


---

## 1. 现状与约束

### 1.1 现在的媒体链路

```
MMA --PUT /v1/events/{id}/media/{kind}--> server
  写临时文件 -> 边写边算 sha256 -> rename 到 data/media/<eventHash>/<kind>.<ext>
  -> event_media(storage='local', file_key='<eventHash>/<kind>.<ext>', size, sha256)
GET /media/{id}/{kind} -> fs.createReadStream(file) + Range/ETag
```

已有基础：

- `event_media.storage` 字段已经存在（目前只有 `local`），可以自然扩展成 profile 名。
- `file_key` 是相对 `mediaDir` 的 key，可以换成对象 key。
- 上传有 `maxMediaMb`、流式落盘、sha256 校验；读取有 Range/ETag；导出 ZIP 会读本地文件；
  保留清理、`doctor`、`clear` 也都直接操作本地文件。
- 这些位置都要改成**存储适配器**，而不是在 `server.js` 里堆 `if (s3)`。

### 1.2 关键约束

1. **MMA 只支持「向平台 PUT 原始字节」**，不支持预签名直传，也不会回调我们的完成接口。
   所以上传只有两条路：
   - 服务器中转（推荐）；
   - 返回 307 重定向到预签名 URL（不推荐：服务器无法校验字节、无法可靠写媒体行、依赖 MMA 的
     重定向行为，失败会变成桶里的孤儿对象）。
2. **媒体是存储大头**：一个站一晚可能几 GB 到几十 GB，视频占绝大多数。
   对象存储解决的是**持久化、扩容、备份**，不解决服务器上行带宽；上传仍会经过服务器。
3. **桶默认必须私有**：事件包含站点坐标、相机信息，预览图/视频可能涉及隐私。
4. **中文用户希望「选 OSS/COS」而不是「自己拼 S3 endpoint」**，所以需要 provider preset 和原生驱动。
5. **凭据不能进数据库、API 响应、前端或日志**；优先环境变量/配置文件，UI 只显示「已配置」。
6. 现有部署可能只有 SQLite + 本地盘，不能因为引入对象存储就要求 `npm install` 一堆包。

---

## 2. 总体架构

```
                       ┌──────────────────────────────┐
 MMA ──PUT bytes──────▶│ server.js /v1/media          │
                       │  temp -> local media + sha   │
                       │  DB row + sync queue         │
                       └──────────────┬───────────────┘
                                      │ 200 (本地已接收)
                                      ▼
                       ┌──────────────────────────────┐
                       │ sync worker (background)      │
                       │  retry / backoff / progress   │
                       └──────────────┬───────────────┘
                                      │ storage.put(profile,key,local)
                                      ▼
                       ┌──────────────────────────────┐
                       │ MediaStore (adapter)          │
                       │  local | s3 | oss | cos       │
                       └───────┬──────────────┬────────┘
                               │              │
                      data/media        对象存储桶（私有）
                               │              │
 浏览器 ──GET /media──▶ server ─┴──proxy──────┘
   或 302 ──────────────────────▶ 预签名 URL（可选，视频）
```

- 写入：先落本地媒体文件并算 sha256，写 `event_media` + `media_sync_queue`，立即返回。
- 同步：后台 worker 把本地文件上传到 `sync_target`；成功后更新媒体行、记录本地到期时间。
- 读取：本地副本存在且未过期 → 读本地；否则按 `storage` profile 读云。
- 清理：本地缓存按 `local_expires_at_ms` 删；云端媒体按保留策略删。
- 未来换桶：可选迁移命令逐行 `source.openRead` → `target.put` → 更新行。

---

## 3. 存储抽象

### 3.1 接口

```js
class MediaStore {
  async init()
  async health()                                  // { ok, latencyMs, message }
  async put({ key, filePath, size, contentType, sha256, metadata })
  async stat(key)                                 // { size, contentType, etag }
  async openRead({ key, range })                  // { stream, size, contentType, etag, range }
  async delete(key)
  async deleteMany(keys)                          // 可选，批量
  async presignGet(key, ttlSeconds)               // 可选
  async list(prefix)                              // 可选，迁移/doctor
}
```

- `put` 接受本地临时文件路径，内部决定单 PUT 还是 multipart；不把整个视频读进内存。
- `openRead` 支持 Range；S3/OSS/COS 的 GetObject Range 直接透传。
- `presignGet` 只用于 `delivery=redirect/auto`；默认不启用。
- `list` 用于迁移/孤儿检查，按需实现；没有 list 权限时 doctor 降级。

### 3.2 目录

```
lib/storage/index.js        profile 解析、active profile、key 生成
lib/storage/local.js        local
lib/storage/s3.js           S3 兼容（AWS SDK v3 + lib-storage）
lib/storage/oss.js          阿里云 OSS 原生（ali-oss，可选）
lib/storage/cos.js          腾讯云 COS 原生（cos-nodejs-sdk-v5，可选）
lib/storage/migrate.js      迁移/校验
```

`lib/storage/index.js` 负责：

```js
createStorage(config) -> {
  active: profile,
  resolve(profileName) -> MediaStore,
  keyFor(eventId, kind, contentType, profile) -> string,
  profiles: Map,
}
```

---

## 4. Provider 策略

### 4.1 为什么 S3 兼容优先

S3 协议已经是对象存储事实标准。用一套 S3 驱动 + provider preset，可以覆盖：

| 服务 | 接入方式 | 关键配置/注意 |
| --- | --- | --- |
| AWS S3 | `s3` | region、bucket，virtual-host |
| Cloudflare R2 | `s3` | `https://<account>.r2.cloudflarestorage.com`，region `auto`，通常 path-style |
| Backblaze B2 | `s3` | `s3.<region>.backblazeb2.com` |
| MinIO | `s3` | 自建 endpoint，path-style |
| DigitalOcean Spaces | `s3` | `<region>.digitaloceanspaces.com` |
| Wasabi | `s3` | `s3.<region>.wasabisys.com` |
| 阿里云 OSS | `s3` + preset / 原生 `oss` | 只支持 virtual-host；S3 V4 兼容认证需要在 OSS 侧启用；ETag 大小写/分片算法与 S3 不同 |
| 腾讯云 COS | `s3` + preset / 原生 `cos` | endpoint `cos.<region>.myqcloud.com`；2024-01-01 后新桶仅 virtual-host；桶名带 APPID |
| 七牛 Kodo | `s3` + preset / 原生 `qiniu` | S3 兼容是子集，功能有限；复杂场景用原生 |
| Google Cloud Storage | `s3`（XML API + HMAC）/ 原生 `gcs` | 需要 HMAC key；部分 S3 行为差异 |
| Azure Blob | 原生 `azure` | 不兼容 S3，必须 `@azure/storage-blob` |
| 又拍云 | 原生 `upyun` | REST API，不兼容 S3 |

> 阿里云 OSS 的 S3 兼容说明：只支持 virtual-hosted style；S3 V4 签名需要 OSS 侧开启/支持，
> 否则会返回 `0002-00000033`。参考资料：
> [OSS S3 compatibility](https://www.alibabacloud.com/help/en/oss/developer-reference/compatibility-with-amazon-s3)、
> [OSS V4 signature error](https://www.alibabacloud.com/help/en/oss/user-guide/0002-00000033)。
>
> 腾讯云 COS：官方提供 S3 兼容接入，endpoint `cos.<Region>.myqcloud.com`，新桶仅支持
> virtual-hosted style。参考资料：
> [使用 AWS S3 SDK 访问 COS](https://cloud.tencent.com/document/product/436/41284)。
>
> 七牛 Kodo：提供 S3 兼容 SDK/工具接入，但只保证已实现接口的兼容性。参考资料：
> [七牛 S3 兼容 SDK](https://developer-doc.qiniu.com/products/kodo/development-guidelines/aws-s3-compatible/4096-s3-compatible-sdk)。

### 4.2 为什么还要原生 OSS/COS

- **OSS**：S3 V4 需要额外开启；原生 `ali-oss` 在国内文档、内网 endpoint、STS、图片处理上更稳。
- **COS**：S3 兼容可用，但原生 SDK 对 APPID 桶名、内网 endpoint、CDN、图片处理更完整。
- 给用户一个「Provider: 阿里云 OSS / 腾讯云 COS / S3 兼容」的选择，比只给 endpoint 输入框友好。

### 4.3 不要做的事

- 不要为每个厂商写独立业务代码；只在 `MediaStore` 后面做驱动。
- 不要默认 public-read；不要用 CDN 公共 URL 替代鉴权。
- 不要尝试把 MMAPUT 直接改成浏览器/客户端直传；MMA 不支持。
- 不要把大视频 base64/整块读进内存；multipart + 流式。

---

## 5. 配置设计

### 5.1 多 profile

```json
{
  "storage": {
    "active": "oss",
    "tempDir": "./data/tmp",
    "localRetentionDays": 7,
    "sync": {
      "mode": "async",
      "intervalSec": 5,
      "concurrency": 2,
      "maxAttempts": 10
    },
    "delivery": "proxy",
    "redirectThresholdMb": 32,
    "profiles": {
      "local": {
        "driver": "local",
        "dir": "./data/media"
      },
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
        "bucket": "meteor-1250000000",
        "prefix": "meteor/prod/",
        "secretIdEnv": "MMA_COS_SECRET_ID",
        "secretKeyEnv": "MMA_COS_SECRET_KEY"
      },
      "r2": {
        "driver": "s3",
        "provider": "cloudflare-r2",
        "endpoint": "https://<account>.r2.cloudflarestorage.com",
        "region": "auto",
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

- `active` 只决定**新上传**去哪个 profile；已有行按 `event_media.storage` 读。
- `tempDir` 用于上传中转；启动时清理超过 24h 的临时文件。
- `localRetentionDays`：云同步成功后本地副本保留天数；**默认 7**；`0` = 成功后立即删除。
  同步失败/未同步的本地副本**不会**被这个策略删掉（避免丢数据）。
- `sync.mode`：`async`（默认，本地落盘后立即返回）/ `sync`（等云上传成功才返回；
  适合合规要求「云端为主」的部署）。
- `sync.intervalSec` / `concurrency` / `maxAttempts`：后台队列轮询、并发与重试上限。
- `active=local` 时不产生同步队列，行为和当前版本一致。
- `delivery`：`proxy`（默认）/ `redirect` / `auto`。
- `redirectThresholdMb`：`auto` 下超过该大小的视频走 302。
- `forcePathStyle`：MinIO/R2 通常 true；OSS/COS 必须 false。
- 密钥只从环境变量读取；配置里只写变量名，不写明文。
- 也支持把 `accessKeyId` / `secretAccessKey` 直接写在环境变量 `MMA_STORAGE_<PROFILE>_*`，
  由 `storage/index.js` 合并；优先级：env > profile 字段 > provider 默认。

### 5.2 环境变量（建议）

| 变量 | 说明 |
| --- | --- |
| `MMA_STORAGE_ACTIVE` | 覆盖 active profile |
| `MMA_STORAGE_LOCAL_RETENTION_DAYS` | 本地副本保留天数；0 = 同步成功后立即删 |
| `MMA_STORAGE_SYNC_MODE` | `async` / `sync` |
| `MMA_STORAGE_DELIVERY` | `proxy` / `redirect` / `auto` |
| `MMA_S3_ENDPOINT` / `MMA_S3_REGION` / `MMA_S3_BUCKET` | 单 profile 快捷方式 |
| `MMA_S3_ACCESS_KEY_ID` / `MMA_S3_SECRET_ACCESS_KEY` | S3 凭据 |
| `MMA_S3_FORCE_PATH_STYLE` | `1` / `0` |
| `MMA_S3_PREFIX` | 对象前缀 |
| `MMA_OSS_*` / `MMA_COS_*` / `MMA_R2_*` | 各 provider 快捷方式 |
| `MMA_STORAGE_REDIRECT_TTL` | 签名 URL 秒数，默认 300 |

---

## 6. 数据模型

`event_media` 需要增加同步/本地缓存字段：

| 列 | 变化 |
| --- | --- |
| `storage` | 当前读来源：`local` 或 profile 名（`oss` / `cos` / `r2` / `minio`） |
| `file_key` | 当前读 key：本地相对路径，或对象 key |
| `local_key` | 本地副本 key（同步成功后仍可能保留）；没有则为 NULL |
| `sync_state` | `none` / `pending` / `synced` / `failed` |
| `sync_target` | 目标 profile（`active` 的快照） |
| `sync_attempts` | 已尝试次数 |
| `sync_error` | 最近一次错误（脱敏、截断） |
| `synced_at_ms` | 同步成功时间 |
| `local_expires_at_ms` | 本地副本到期时间；只有 `synced` 后才设置 |
| `size` / `sha256` / `content_type` / `uploaded_at_ms` | 不变 |

`media_sync_queue`（持久化队列）：

| 列 | 说明 |
| --- | --- |
| `id` | 自增或字符串 id |
| `event_id` + `kind` | 复合唯一，防止重复入队 |
| `target_profile` | 目标 profile |
| `local_key` | 待上传的本地文件 |
| `content_type` / `size` / `sha256` | 上传所需元数据 |
| `attempts` / `next_attempt_ms` / `last_error` | 重试状态 |
| `created_at_ms` / `updated_at_ms` | 时间 |

索引：`media_sync_queue(next_attempt_ms)`、`event_media(sync_state, local_expires_at_ms)`。

对象 key 建议：

```
<profile.prefix>media/<eventHash>/<kind>.<ext>
# 例：meteor/prod/media/190eea353186fd11/video.mp4
```

本地缓存 key 仍可沿用当前 `data/media/<eventHash>/<kind>.<ext>`，这样旧读取路径和
`doctor` 的本地检查大部分不用变。

- `eventHash` 与当前本地目录一致（sha1(event_id)[:16]），不暴露 event_id。
- 同 event/kind 重传覆盖同一 key；需要保留历史时开启桶版本控制，不在应用层做。
- 不同 profile 的 key 可以相同，靠 profile 区分。

---

## 7. 写入路径

### 7.1 上传（本地先落盘 + 异步同步）

```
1. 校验 Token、scope、事件存在
2. 流式写 data/tmp/<eventHash>-<kind>-<pid>-<ts>.part
3. 边写边算 sha256，校验 X-Content-SHA256，检查 maxMediaMb
4. rename 到本地媒体路径 data/media/<eventHash>/<kind>.<ext>
5. DB 事务：
   event_media: storage='local', file_key=localKey, local_key=localKey,
                sync_state='pending', sync_target=active
   media_sync_queue: (event_id, kind, target_profile, local_key, size, sha, content_type)
6. 返回 200（异步模式）
7. 后台 worker 读取本地文件 -> storage.put(target, cloudKey)
   成功：storage=target, file_key=cloudKey, sync_state='synced',
         synced_at_ms=now, local_expires_at=now + localRetentionDays
         若 localRetentionDays=0：立即删除本地文件，local_key=NULL
   失败：attempts++, next_attempt=退避；超过 maxAttempts -> sync_state='failed'
         本地文件保留，UI/doctor 报警
```

- **异步是默认**：MMA 只等本地落盘，不被云上传 RTT/带宽拖住。
- `sync.mode=sync` 时第 6 步改为等待 worker/上传完成；失败返回 503，并保留本地与队列，
  MMA 重试时同一 event/kind 复用同一 key。
- `active=local`：第 5 步 `sync_state='none'`，不入队，完全保持当前行为。
- 本地文件是**缓存**，不是临时文件；同步成功后仍可能保留 `localRetentionDays` 天。
- 本地保留天数只从**同步成功**开始计时；未同步/失败的文件不会被缓存清理删掉。
- 读路径优先本地（存在且未过期），否则读 `storage` 指向的云对象。
- multipart：默认 16MB 阈值、8MB part、并发 3；S3 用 `@aws-sdk/lib-storage` 的 `Upload`，
  OSS/COS 用各自 SDK 的分片接口。
- 同步重试：网络、408、429、5xx 退避重试；401/403/404 也重试少量次数并标记配置错误。
- 超时：连接 10s、单次请求 60s、整体 10min；AbortController 销毁流。
- 同步并发：默认 2，避免小服务器被视频打满；写请求并发与上传并发分开限流。

### 7.2 事务边界

本地文件和对象存储都不在数据库事务里。顺序是：

```
temp -> local final -> DB(media + queue) -> 200 -> background upload
```

- 本地文件已好、DB 写失败：本地孤儿，`doctor` 清理。
- DB 已写、进程崩溃：队列在 DB 里，重启后 worker 继续；本地文件还在，可恢复。
- 先 DB 后本地：会出现 DB 行指向不存在的文件，读取 404，不采用。
- 同步成功、DB 更新失败：云端对象是孤儿；本地仍可读，doctor 可发现；重试时同 key 覆盖。

### 7.3 失败码

| 场景 | HTTP | code |
| --- | --- | --- |
| 本地磁盘满 / 写本地失败 | 507 | `INSUFFICIENT_STORAGE` |
| 对象超过上限 | 413 | `PAYLOAD_TOO_LARGE` |
| `sync.mode=sync` 且桶不可达/5xx/超时 | 503 | `MEDIA_STORAGE_UNAVAILABLE` |
| `sync.mode=sync` 且凭据/权限错误 | 500 | `MEDIA_STORAGE_AUTH` |
| `sync.mode=sync` 且桶/前缀不存在 | 500 | `MEDIA_STORAGE_NOT_FOUND` |

异步模式下云存储失败不会让 MMA 收到 4xx/5xx；失败进入 `event_media.sync_state='failed'`
和同步队列，控制台显示「未同步」，本地文件继续可读。503 时加 `Retry-After: 30`。

---

## 8. 读取与分发

### 8.1 proxy（默认）

`GET /media/:id/:kind`：

1. 查 `event_media`，拿 `storage`、`file_key`、`local_key`、`local_expires_at_ms`。
2. 如果 `local_key` 存在、本地文件存在且未过期 → 直接读本地（最快，且云同步失败也能看）。
3. 否则：`storage=local` 但文件缺失 → 404 + 日志；云端 → `storage.openRead({key, range})`。
4. 云：把 Range 透传给 S3/OSS/COS。
5. 响应头：`Content-Type`、`Content-Length`、`Accept-Ranges`、`Content-Range`、`ETag`（用 sha256）、
   `Cache-Control: private, no-cache`。
6. 流式 pipe；客户端断开时销毁上游流。

优点：桶私有、权限集中在应用、Range/ETag 统一，本地缓存让刚上传的视频读取不依赖云。
缺点：服务器承担下载带宽。

### 8.2 redirect / auto（可选）

- `redirect`：`302 Location: presignGet(key, 300)`；浏览器直接从桶下载，服务器不转发字节。
- `auto`：图片/小文件 proxy；视频且 `size >= redirectThresholdMb` 时 redirect。
- 如果本地缓存还在，优先本地 proxy（减少云请求）；本地过期/不存在时才 302。
- 签名 URL 只对 GET 有效；TTL 默认 300s，可配。
- 需要桶允许公网访问（私有桶的签名 URL 也可以），并在 CDN/浏览器场景配置 CORS；
  `<video>`/`<img>` 直接播放通常不需要 CORS，但 canvas/缩略图需要。
- 日志和 Referer 可能泄露 URL；本项目已设置 `Referrer-Policy: no-referrer`，URL 也会过期。
- **默认 proxy**，因为私域数据更看重不暴露桶地址；视频多、服务器带宽小的部署再开 `auto`。

### 8.3 ZIP 导出

`handleExportEventZip` 现在直接读本地文件。改造：

- `storage.openRead({key})` 拿到流；
- `ZipWriter.addStream(name, stream, size, date)` 写 store 模式；
- 云端流不支持 `fs.stat`，用 DB 的 `size` 和 `content_type`；
- 单个事件最多 3 个媒体，仍可流式输出。

### 8.4 播放器

- `<video controls>` 走 `/media/...`；proxy 模式支持 Range，可拖动。
- redirect 模式下浏览器直接向桶发 Range，也支持。
- 预览图可加 `loading="lazy"`；列表缩略图仍用原图（后续可做 thumbnail）。

---

## 9. 迁移与本地缓存清理

当前没有真实用户，**首期不做历史迁移**；下面保留迁移命令，供未来换桶/换 provider 使用。
日常的「本地副本保留」由 `localRetentionDays` 控制，和迁移是两件事。

### 9.1 迁移命令（可选，未来换桶）

```bash
npm run storage:migrate -- --to oss --dry-run
npm run storage:migrate -- --to oss --delete-source
npm run storage:migrate -- --from local --to r2 --concurrency 4
```

流程：

```
rows = event_media where storage != target
for each batch:
  source = storage.resolve(row.storage)
  target = storage.resolve(target)
  stream = source.openRead(row.file_key)
  target.put(newKey, stream, size, sha)
  verify size + (可选) sha
  update event_media set storage=target, file_key=newKey
  if --delete-source: source.delete(oldKey)
```

- 幂等：目标 key 相同，重复上传覆盖；已迁移行跳过。
- 断点：每批提交后继续；中断重跑不会重复迁移。
- 进度：每 100 条打印计数/字节；可选 `--json` 输出。
- 旧 key 保留：`--keep-source`（默认只改 DB，不删旧对象）；确认后加 `--delete-source`。
- 迁移期间新上传已走 `active`；旧行按 `storage` 读，不会 404。

### 9.2 UI

「系统 → 存储」增加：

- 当前 active profile、provider、bucket、prefix、endpoint（脱敏）。
- 「测试连接」：`HEAD bucket` 或 `list prefix`，返回延迟。
- 本地缓存：当前占用、`localRetentionDays`、未同步/失败条数、手动「立即同步」。
- 「迁移」：选择 from/to、dry-run、进度、失败列表（未来换桶时用）。
- 凭据只显示「已从环境变量读取」，不显示值。
- 危险操作：切换 active 只影响新上传；不自动迁移。

### 9.3 保留清理

本地缓存清理和云端媒体保留是两条独立规则：

1. **本地缓存过期**：`sync_state='synced'` 且 `local_expires_at_ms <= now` → 删本地文件，
   清空 `local_key`；不影响云端对象。未同步/失败的行永远不按这个规则删。
2. **云端媒体过期**：按原有 `imageDays` / `videoDays` 删除云对象 + `event_media` 行；
   如果本地还有副本，一并删除。
3. **回收站**：软删除不变；物理清理时删云对象和本地副本。
4. **`clear`**：按所有媒体行删除云对象和本地副本；大批量可走 bucket lifecycle，
   避免长时间阻塞请求。

`runCleanup` 的 `removeFiles` 改成 `storage.removeMany(rows)`：

- 行里有 `storage`，按 profile 删除；本地/云统一。
- 删除成功后再删 DB 行；失败则保留行，下次重试。
- 本地缓存清理失败只记日志，不阻塞云端清理。

### 9.4 doctor

- 本地模式：现有检查。
- 云模式：`--remote` 对每行 `HEAD`（可限采样/前缀），报告缺失对象、大小不一致。
- 同步状态：报告 `sync_state='pending'` 超过阈值、`failed`、本地副本缺失/过期未删。
- 孤儿对象：`list(prefix)` 与 DB key 对比；需要 `ListBucket` 权限，默认不跑（成本/权限）。
- 本地缓存孤儿：`data/media` 中无 DB 引用的文件（同步成功后仍保留的也算有引用）。
- 输出建议：先用 doctor 本地/云检查，再决定是否 `--fix`。

### 9.5 备份

- 数据库备份不变（`npm run backup`）。
- 媒体不再由应用打包；文档明确：
  - 开启桶版本控制；
  - 用 `rclone` / `ossutil` / `coscli` 做异地备份；
  - 生命周期规则与应用的保留策略对齐，避免账单和隐私问题。
- 不要把云存储密钥放进备份包。

---

## 10. 安全

- 桶：**私有**，Block Public Access；不要用 public-read 做「方便」。
- 最小权限（以 AWS 为例）：

```json
{
  "Effect": "Allow",
  "Action": [
    "s3:PutObject",
    "s3:GetObject",
    "s3:DeleteObject",
    "s3:AbortMultipartUpload",
    "s3:ListMultipartUploadParts"
  ],
  "Resource": "arn:aws:s3:::my-meteor/meteor/prod/*"
}
```

需要迁移/doctor 时再加 `s3:ListBucket`（限定 prefix 条件）。
- 凭据：环境变量 / systemd `EnvironmentFile` / Docker secret；不写 config.json，不进 DB，不进 API。
- TLS：endpoint 必须 `https://`（本地 MinIO 可 http）。
- 服务端加密：S3 `AES256` / KMS；OSS SSE；COS SSE；按 provider 配置。
- 签名 URL：TTL 短（默认 300s），只用于 GET；日志不记录完整 URL。
- 对象 key 由服务端生成，不接受客户端提供的路径。
- Provider endpoint 来自配置，不接受用户请求参数；避免 SSRF。
- 账号隔离：不同部署者用不同桶/前缀；不要把同一个桶的写权限发给不可信用户。

---

## 11. 依赖与体积

| 驱动 | 依赖 | 默认安装 |
| --- | --- | --- |
| `local` | 无 | 是（零依赖） |
| `s3` | `@aws-sdk/client-s3` + `@aws-sdk/lib-storage` + `@aws-sdk/s3-request-presigner` | optional |
| `oss` | `ali-oss` | optional |
| `cos` | `cos-nodejs-sdk-v5` | optional |
| `qiniu` | `qiniu` | optional（二期） |
| `azure` | `@azure/storage-blob` | optional（二期） |
| `gcs` | `@google-cloud/storage` | optional（二期） |

- 只有 `active`/被引用的驱动需要安装；启动时按 driver 懒加载，缺包给出明确提示。
- Docker 镜像可以预装 S3 + OSS + COS，镜像会大一些；默认镜像只装 S3 可选。
- 如果坚持零依赖：只支持 `local`；或后续用自实现 SigV4（不推荐，兼容性和边界太多）。

---

## 12. 测试

### 12.1 必测

- `local` 现有测试全过。
- S3 用 **MinIO**（Docker/CI service）测：
  - put/get/head/delete；
  - Range 206；
  - multipart（>16MB）；
  - presign GET；
  - 重传覆盖；
  - 异步上传：PUT 立即 200，队列 pending → synced；等待后 GET 走本地/云端都一致；
  - 桶不可达（async）：PUT 仍 200，本地可读，`sync_state` 进入 pending/failed，恢复后自动补传；
  - 桶不可达（sync）：PUT 返回 503，本地与队列保留，重试同 key；
  - `localRetentionDays=0`：同步成功后本地文件删除，GET 走云；
  - `localRetentionDays=7`：同步后本地仍可读，到期由清理任务删除；
  - 同步失败/未同步的本地副本不会被缓存清理删掉。
- 迁移（未来换桶）：local → MinIO，行数/字节/sha 一致；中断重跑。
- 保留清理：删除 MinIO 对象 + DB 行；本地缓存到期只删本地。
- ZIP 导出：从 MinIO 流式取 3 个媒体，tar 校验。
- `clear`：MinIO 对象清理。

### 12.2 可选（需要凭据）

- 阿里云 OSS（原生 + S3 模式）
- 腾讯云 COS（S3 模式 + 原生）
- R2 / B2（S3）
- 这些测试用环境变量门控，CI 没有凭据时 skip，不阻塞主流程。

### 12.3 CI

- 新增 `storage` job：MinIO service container，跑 `scripts/storage-check.js`。
- 现有 conformance/smoke 使用 local；storage job 用 `MMA_STORAGE_ACTIVE=minio` 跑同一套
  smoke，验证 upload → GET → range → export → retention。
- 主矩阵不加 SDK 依赖，保持零依赖 SQLite 测试。

---

## 13. 分期与工作量

| 阶段 | 内容 | 估时 |
| --- | --- | --- |
| M7.1 抽象与本地回归 | `MediaStore`、profile、key、读写改 adapter、测试不变 | 2–3 天 |
| M7.2 S3 驱动 + MinIO | AWS SDK、preset、multipart、Range、retry、错误码、CI | 3–4 天 |
| M7.3 本地缓存 + 异步同步 | schema、`media_sync_queue`、worker、`localRetentionDays`、状态/告警 | 2–3 天 |
| M7.4 原生 OSS/COS | `ali-oss` / `cos-nodejs-sdk-v5`、preset、可选依赖、凭据 | 2–3 天 |
| M7.5 清理/导出/doctor | retention、ZIP、clear、doctor --remote；迁移 CLI（可选） | 2 天 |
| M7.6 UI 与文档 | 存储设置/健康/同步状态、README、部署/env | 1–2 天 |

合计约 **12–17 个开发日**；可先交付 M7.1–M7.3（本地 + S3 + 异步同步），
再补原生 OSS/COS 和清理/UI。

---

## 14. 已确认

1. **Provider 范围**：B —— S3 通用 + 原生 OSS/COS。
2. **下载分发**：proxy 默认 + 视频 auto 302。
3. **本地副本**：云同步成功后计时；默认 7 天；配置 0 = 成功后立即删除；未同步/失败不删。
4. **凭据**：环境变量 / config 只写变量名。
5. **历史数据**：当前没有真实用户，不做历史迁移；迁移命令只作为未来换桶工具。
6. **同步模式**：默认 `async`，保留 `sync` 配置给「云端成功才算上报成功」的部署。
7. **桶可见性**：私有；proxy 或短期签名 URL。

---

## 15. 与现有代码的改动点

| 现有 | 改造 |
| --- | --- |
| `lib/media.js` 本地路径 | `lib/storage/local.js` + `storage/index.js` |
| `handleMediaPut` 写 `data/media` | 写本地 → DB(media + queue) → 200；worker 异步上传 |
| `handleMediaGet` `fs.createReadStream` | 本地缓存优先；否则 `storage.openRead` + Range/302 |
| `handleExportEventZip` `zip.addFile` | `zip.addStream`（本地或云） |
| `retention.removeFiles` | 本地缓存 TTL + `storage.deleteMany`（按行 profile） |
| `handleClear` 删 mediaDir | 按行删对象/本地 + 清 DB；大批量走 lifecycle |
| `doctor` 扫本地目录 | 本地/队列/可选 `--remote` HEAD/list |
| `vendor` 无 | optional SDKs，懒加载 |
| `event_media.storage` 只有 local | 增加 `local_key/sync_state/sync_target/local_expires_at_ms`；新增 `media_sync_queue` |

---

## 16. 参考资料

- 阿里云 OSS 的 S3 兼容操作与差异：
  <https://www.alibabacloud.com/help/en/oss/developer-reference/compatibility-with-amazon-s3>
- OSS S3 V4 签名未开启错误：
  <https://www.alibabacloud.com/help/en/oss/user-guide/0002-00000033>
- 腾讯云 COS 使用 AWS S3 SDK：
  <https://cloud.tencent.com/document/product/436/41284>
- 七牛 Kodo S3 兼容 SDK：
  <https://developer-doc.qiniu.com/products/kodo/development-guidelines/aws-s3-compatible/4096-s3-compatible-sdk>
