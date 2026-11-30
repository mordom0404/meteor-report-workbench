# 流星上报工作台 · Meteor Report Workbench

[![ci](https://github.com/mordom0404/meteor-report-workbench/actions/workflows/ci.yml/badge.svg)](https://github.com/mordom0404/meteor-report-workbench/actions/workflows/ci.yml)

本地接收、检查、回放 Meteor Master AI（MMA）上报事件的测试工作台。
用来联调 MMA「流星上报 → 自定义平台」，也可以在不启动 MMA 的情况下
手工发事件、看预览图 / 轨迹图 / 视频、跑契约自检。

> **状态：v0.1.0 测试工作台，不是生产服务。**
> 未来可能扩展为「用户可以自建的上报事件服务器」，增加用户、事件管理等功能；
> 当前版本刻意不包含账号体系、权限、数据库服务，只做单机测试。

## 功能

- 实现 report API 的 4 个端点：`health` / `ping` / `events` / `media`
- 幂等（`Idempotency-Key`）、`event_id + revision` 修订、stale 处理
- `preview` / `track_image` / `video` 三种媒体，原始字节流式落盘并校验 sha256
- 状态页：统计、契约清单、事件列表 / 详情、预览图、请求日志
- 一键测试连接、发送样例事件、运行官方 conformance、清空数据
- 契约热重载：直接读 MMA 的 `docs/report-api`，也内置一份 `contract/` 快照
- 零 npm 运行时依赖，Windows / macOS / Linux 通用

## 环境要求

- **Node.js 18+**（推荐 20/22 LTS）
- 无需 `npm install`（没有依赖；`package.json` 只用于脚本）
- 默认只监听 `127.0.0.1:8787`

## 快速开始

```bash
git clone https://github.com/mordom0404/meteor-report-workbench.git
cd meteor-report-workbench
```

### Windows

```bat
cd /d C:\path\to\meteor-report-workbench
start.cmd
```

也可以直接 `npm start`。停止：在窗口按 `Ctrl+C`，或双击 `stop.cmd`。

### macOS / Linux

```bash
cd /path/to/meteor-report-workbench
npm start
# 或者
bash start.sh
# macOS 也可以双击 start.command
```

停止：`Ctrl+C`，或另开一个终端执行 `bash stop.sh`；macOS 也可以双击
`stop.command`。（`start.sh` / `stop.sh` 首次使用可 `chmod +x start.sh stop.sh`。）

启动后打开：

```
http://127.0.0.1:8787/
```

默认端口 `8787`、Token `test-token`，都在 `config.json` 里改。

> Windows 双击 `start.cmd` 如果窗口一闪而过，先看 `logs/start-cmd.log`；
> 脚本会把启动时间、node 检测和退出码写进去。端口被占用时窗口会停住并显示原因。

### Linux 服务器部署（systemd）

仓库带了 [`deploy/meteor-report-workbench.service`](deploy/meteor-report-workbench.service)
和 [`deploy/meteor-report-workbench.env.example`](deploy/meteor-report-workbench.env.example)：

```bash
# 1. 建系统用户和目录（Node 18+ 先装好）
sudo useradd --system --home /opt/meteor-report-workbench --shell /usr/sbin/nologin meteor
sudo mkdir -p /opt/meteor-report-workbench
sudo cp -a . /opt/meteor-report-workbench
sudo chown -R meteor:meteor /opt/meteor-report-workbench

# 2. 配置（Token / 监听地址）
sudo cp /opt/meteor-report-workbench/deploy/meteor-report-workbench.env.example \
        /etc/meteor-report-workbench.env
sudo editor /etc/meteor-report-workbench.env

# 3. 安装服务
sudo cp /opt/meteor-report-workbench/deploy/meteor-report-workbench.service \
        /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now meteor-report-workbench

# 4. 检查
systemctl status meteor-report-workbench
curl http://127.0.0.1:8787/v1/health
journalctl -u meteor-report-workbench -f
```

说明：

- systemd 会创建 `/var/lib/meteor-report-workbench` 作为数据目录；升级时保留它。
- unit 里的 `ExecStart=/usr/bin/node` 按实际 Node 路径修改（nvm / fnm 安装的路径不同）。
- 默认仍然只监听 `127.0.0.1`。要在局域网访问，把 env 里的
  `MMA_TEST_HOST` 改成 `0.0.0.0`，并用防火墙限制来源；状态页没有登录、会显示 Token。
- 这个服务没有 TLS / 账号体系。对公网请放在带 TLS 和认证的反向代理后面，
  或者只把它当作测试台，不要直接暴露。
- `npm test` 在 Ubuntu CI runner 上也会跑；`stop.sh` 优先用 `lsof`，
  Linux 没有 `lsof` 时回退到 `ss` / `fuser`。

## 在 MMA 里配置

在 MMA「流星上报 → 自定义平台」新增通道：

| 字段 | 值 |
| --- | --- |
| Base URL | `http://127.0.0.1:8787` |
| Token | `test-token`（`config.json` 的 `token`） |
| 站点 ID | 任意，例如 `DEMO-STATION-01` |
| 相机 ID | 任意，例如 `DEMO-CAM-01` |
| 经度 / 纬度 | 可留空（MMA 会回退到工程标定里的地点） |

点「测试连接」：先 `GET /v1/health`（不需要 Token），再 `POST /v1/ping`
（校验 Token）。状态页「接入信息」里也可以自测。

> Base URL 不要带尾部斜杠；写成 `http://127.0.0.1:8787/v1` 也能用，MMA 会去重。
> 局域网另一台机器要连时，把 `config.json` 的 `host` 改成 `0.0.0.0`，
> Base URL 换成这台机器的内网 IP。注意状态页没有登录，会暴露 Token。

## 端点

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/v1/health` | 否 | 存活检查，返回 `api_version`、`max_media_mb`、`supported_schemas` |
| `POST` | `/v1/ping` | 是 | 校验 Token，返回平台能力 |
| `POST` | `/v1/events` | 是 | 创建 / 按 `event_id + revision` 更新事件 |
| `PUT` | `/v1/events/{event_id}/media/{kind}` | 是 | 原始字节流上传媒体；`kind` 为 `preview` / `track_image` / `video` |

事件与媒体语义按 `docs/report-api` 的 README 第 6 / 7 节：

- `Idempotency-Key` 必填；同 key + 同 body → `200 duplicate:true`；
  同 key + 不同 body → `409 IDEMPOTENCY_CONFLICT`。
- 同 `event_id` 更低 `revision` → `200 stale:true`，不覆盖。
- 同 `event_id` 相同 `revision`：body 相同视为重复；不同则保留旧内容。
- 更高 `revision` → 更新（`200`）；新事件 → `201`。
- 未知字段忽略，但会写进响应 `unknown_fields` 并在状态页标出。
- 媒体流式写盘、算 sha256；`X-Content-SHA256` 不一致返回 `400 SHA256_MISMATCH`；
  超过 `maxMediaMb` 返回 `413`，不会留下半截文件。
- 只做字节落盘，不校验 MP4 / PNG 容器是否真的可播放。

## 契约来源与同步

服务不硬编码字段、枚举和版本，运行时读取契约：

1. **live 契约**：默认读 `../meteormaster/docs/report-api`（`config.json` → `contract.dir`），
   监听 `openapi.yaml` + `event.schema.json`，保存后约 1 秒自动重载。
2. **内置快照**：如果 live 目录不存在，自动使用本项目的 `contract/`；
   状态页会标「内置快照」，主目录恢复后下一次 reload 自动切回 live。
3. **独立运行**：没有 MMA 源码仓库也能跑。`contract/` 包含
   `openapi.yaml`、`event.schema.json`、`examples/`、`conformance/run.js`。
4. **手动指定**：
   ```bash
   MMA_REPORT_API_DIR=/path/to/meteormaster/docs/report-api npm start
   ```
   Windows PowerShell：
   ```powershell
   $env:MMA_REPORT_API_DIR='U:\DNG\meteormaster\docs\report-api'; npm start
   ```
5. **更新内置快照**（维护时）：
   ```bash
   npm run sync-contract
   ```
   从 live 目录复制 `openapi.yaml` / `event.schema.json` / `examples/` / `conformance/` 到 `contract/`。

校验规则来自 `event.schema.json`：改 `required` / `enum` / `minimum` / `maxLength` / `$defs`
都是零代码生效。`openapi.yaml` 的 `info.version`、`paths`、`x-mma-media.current`
决定 `health` / `ping` 能力和状态页端点清单。契约不一致、或 schema 用了校验器
还不支持的关键字时，状态页会给出警告。

> 如果改了 `openapi.yaml` 里的 schema 部分，记得在 MMA 仓库跑
> `node docs/report-api/tools/build-schema.js` 重新生成 `event.schema.json`；
> 本服务不替 MMA 生成契约。

### 只有新增端点需要改代码

字段 / 枚举 / 范围变化都是零代码。新增端点时，状态页会标「契约新增，未实现」，
在 `server.js` 的 `IMPLEMENTED_ENDPOINTS` 加一行并补路由即可。

## 验证

```bash
npm test              # 自包含：临时启动服务 + 内置契约 + 官方 conformance + smoke
npm run conformance   # 对已运行的服务跑官方 conformance（13 项）
npm run smoke         # 本地行为自检（幂等冲突 / stale / 未知字段 / SHA / 媒体读回）
npm run deliver-check # 可选：用本机 MMA 仓库的 deliver.js 走三媒体真实投递
```

`npm test` 不依赖 `8787` 上已有的服务，也不需要 MMA 源码仓库，Windows / macOS /
Linux 都能直接跑。CI（`.github/workflows/ci.yml`）会在三种系统和 Node 18/20/22
上执行它。

其余三个脚本都接受 `--base` / token 位置参数，例如：

```bash
npm run smoke -- http://127.0.0.1:8788 test-token
```

`deliver-check` 需要本机有 MMA 源码仓库；找不到时会打印提示并跳过（退出码 0），
不影响独立使用。

## 数据与日志

- `data/state.json`：事件、修订历史、幂等键（保留 7 天）
- `data/media/<event_id hash>/<kind>.<ext>`：媒体原始字节
- `logs/`：`start.cmd` 启动日志、后台运行日志（不入库）
- 状态页「清空数据」删除事件 / 媒体 / 幂等键
- 重启不丢事件；`/api/state` 只返回摘要，点开行才取完整 payload

## 配置

`config.json`：

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "token": "test-token",
  "maxMediaMb": 200,
  "jsonLimitKb": 2048,
  "mediaReject": { "preview": 0, "track_image": 0, "video": 0 },
  "dataDir": "./data",
  "contract": {
    "dir": "../meteormaster/docs/report-api",
    "watch": true
  }
}
```

| 环境变量 | 覆盖 |
| --- | --- |
| `PORT` / `MMA_TEST_PORT` | 端口 |
| `MMA_TEST_HOST` | 监听地址（`127.0.0.1` / `0.0.0.0`） |
| `MMA_REPORT_TOKEN` | Token |
| `MAX_MEDIA_MB` | 单文件媒体上限 |
| `MMA_REPORT_API_DIR` | live 契约目录 |
| `MMA_TEST_DATA_DIR` | 数据目录 |
| `MMA_TEST_CONFIG` | 换一份 config 文件 |
| `REJECT_VIDEO_STATUS` / `REJECT_TRACK_STATUS` / `REJECT_PREVIEW_STATUS` | 强制对应媒体 PUT 返回 4xx/5xx（失败路径冒烟） |

相对路径都相对本工具目录解析。

## 失败路径手动冒烟

与官方 reference-server 的开关对齐（默认全关，只影响当前进程）：

```powershell
$env:REJECT_VIDEO_STATUS='413'; npm start   # 视频永久失败
$env:REJECT_VIDEO_STATUS='503'; npm start   # 视频可重试失败
$env:REJECT_TRACK_STATUS='415'; npm start   # 轨迹图失败，事件仍提交
```

状态页会在「接入信息」里标出当前强制拒绝的媒体。

## 排错

| 现象 | 处理 |
| --- | --- |
| Windows 双击后窗口闪退 | 看 `logs/start-cmd.log`；确认 Node 18+ 已安装，或端口没被占用 |
| `401 UNAUTHORIZED` | MMA 的 Token 与 `config.json` 的 `token` 不一致 |
| MMA 提示必须 HTTPS | MMA 只对 loopback / RFC1918 / `.local` 放行 `http://`；`127.0.0.1` 可以 |
| `409 IDEMPOTENCY_CONFLICT` | 同 key 发了不同 body，是契约要求的行为 |
| `400 INVALID_EVENT` | 看响应 `error.details[].path`，状态页也会显示 |
| `413 PAYLOAD_TOO_LARGE` | 事件 JSON 超过 `jsonLimitKb`，或媒体超过 `maxMediaMb` |
| 契约显示「内置快照」 | live 目录不存在；检查 `contract.dir` / `MMA_REPORT_API_DIR` |
| 端口被占用 | `stop.cmd` / `bash stop.sh`，或改 `config.json` 的 `port` |

## 安全边界

- 这是联调工具：单进程、内存索引 + JSON 落盘、无 TLS、无登录、无多租户。
- 默认只监听 `127.0.0.1`。改成 `0.0.0.0` 后同一局域网都能打开状态页（含 Token），
  只适合受信任的内网；不要把端口映射到公网。
- 状态页的调试接口只接受同源请求，并校验 Host，降低 CSRF / DNS rebinding 风险。

## 目录结构

```
server.js               HTTP 服务（/v1 + /api + 静态页）
lib/config.js           配置与契约目录解析
lib/contract.js         读取 openapi / schema，热重载
lib/schema-validator.js 由 event.schema.json 驱动的校验器
lib/store.js            事件 / 幂等键 / 媒体落盘
public/                 状态页（原生 HTML/CSS/JS）
scripts/                conformance / smoke / deliver-check / sync-contract
contract/               内置契约快照（独立运行用）
start.cmd / stop.cmd    Windows 启动 / 停止
start.sh / stop.sh      macOS / Linux 启动 / 停止
start.command / stop.command  macOS Finder 双击入口
deploy/                 Linux systemd unit 和 env 示例
```

## 路线图

当前只做测试工作台，以下**尚未实现**：

- 用户 / 账号 / 权限
- 多租户事件管理、查询与导出
- 生产级存储、备份、TLS 与反向代理配置

## 作者

Yao Lu · [mordom@foxmail.com](mailto:mordom@foxmail.com) ·
[https://photohelper.cn/meteormaster](https://photohelper.cn/meteormaster)

## 许可

MIT，Copyright (c) 2026 Yao Lu。见 [LICENSE](LICENSE)；契约快照与第三方说明见
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
