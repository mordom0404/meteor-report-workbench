# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **部署者 / 管理员**：天文爱好者、流星监测站运营者或个人站长。自己有一台服务器、NAS、迷你主机或云主机，愿意用 Node 或 Docker 部署，但不一定懂数据库运维。日常在电脑或手机上查看昨夜数据、核对上报、管理上报 Token。
- **私域上报用户**：拿到部署者分发的 Token，在 Meteor Master AI（MMA）里填入 Base URL + Token，让相机自动上报事件。他们**不登录网页**，也不需要账号。

## Product Purpose

把一台服务器变成可自部署的流星观测控制台：接收 MMA 上报的流星事件与预览图 / 轨迹图 / 视频，可靠落库，按夜、站点、相机、类别、流星雨、上报者回看与管理，并能把 Token 分发给自己的私域用户。成功意味着部署者不需要数据库运维知识也能长期运行，数据可查、可导出、可备份、可清理。

## Positioning

不是又一个云端 SaaS，而是**部署者完全拥有数据**的单机控制台：默认零外部依赖（SQLite + 本地媒体），需要时再切换 MySQL；上报端只认服务器分发的 Token，不引入用户账号体系。它同时理解流星观测的语义（观测夜、站点、相机、流星雨、测试事件），而不是通用 webhook 收件箱。

## Operating Context

- MMA 通过 `POST /v1/events` 与 `PUT /v1/events/{id}/media/{kind}` 上报；契约来自 `docs/report-api`，字段会演进。
- 一个部署者通常服务 1–10 个站/相机，每晚几十到几百条事件；媒体（尤其视频）是存储大头。
- 管理员在夜间观测后或第二天早上集中查看数据；需要快速判断“昨夜收了多少、哪些站正常、哪条值得留、哪条上传失败”。
- 部署环境可能是 Windows 办公机、macOS、Linux 服务器、NAS 或 Docker；不假设有公网域名、TLS 或外部数据库。
- 控制台可能只在本机打开，也可能通过局域网 / 反向代理暴露；暴露时必须保护。

## Capabilities and Constraints

- 已确认：SQLite 内置默认、MySQL 可选；媒体本地磁盘默认，S3 兼容 / 阿里云 OSS / 腾讯云 COS 对象存储已落地（本地优先 + 异步同步）；多 Token 可吊销；单管理员口令；按类型保留（事件元数据 / 图片 / 视频分开）；收藏豁免清理；导出 CSV / JSONL / 单事件 ZIP。
- 已确认：无终端用户账号、无角色权限、无多租户隔离；Token 只做客户端认证与来源归属。
- 已确认：MMA 客户端要求 **Meteor Master AI 6.0+**；5.x 及更早版本不支持本控制台的上报链路。
- 已确认：Node 22.13+（推荐 24 LTS）；SQLite 路径保持零 npm 运行时依赖；MySQL 用户需要 `mysql2`；对象存储用户需要 optional SDK。
- 已确认：前端保持原生 HTML/CSS/ES Module，无构建步骤，CSP 只允许同源资源。
- 契约新增字段不能阻塞上报；数据库只索引稳定字段，原始 payload 完整保留。
- 单实例为默认部署；MySQL 多实例需要共享媒体存储与队列，暂不承诺。
- 未决：原生七牛 / Azure / GCS 是否加入；PostgreSQL 是否加入；多实例横向扩展。

## Brand Commitments

- 产品名：**Meteor Master Observatory / Meteor Master 流星观测台**；仓库 slug 保留 `meteor-report-workbench`，避免链接与部署脚本变化。
- 中文为主、技术术语保留英文；语气克制、具体、面向操作，不用营销话术。
- 默认深色“夜间观测台”视觉：深蓝黑底、青绿数据色、琥珀警告色；这是现有实现的延续，不是全新品牌。
- 不伪造用户、客户、价格、性能基准或部署证明。

## Evidence on Hand

- 契约与示例：`contract/openapi.yaml`、`contract/event.schema.json`、`contract/examples/`。
- 现有实现：`server.js`、`lib/`、`public/`；v0.1 数据在 `data/state.json` 与 `data/media/`。
- 设计决策：`docs/design/storage-and-console.md`。
- 没有真实用户评价、商业数据或外部案例；界面中的统计与事件必须来自真实 API 或明确标注的演示数据。

## Product Principles

1. **数据先于装饰**：任何界面元素都要帮助部署者判断数据是否可信、是否完整、是否该留。
2. **默认零运维**：能用一个文件、一个目录解决的问题，不引入外部服务。
3. **失败要看得见**：上传失败、契约警告、过期清理、配额接近都必须出现在该出现的位置。
4. **私域边界清晰**：Token 是上报凭据，管理员口令是控制台边界，两者不混为一谈。
5. **可逆**：删除有回收站，清理有预览，迁移保留旧文件，危险操作要二次确认。

## Accessibility & Inclusion

- 目标 WCAG 2.2 AA：正文对比度 ≥ 4.5:1，焦点可见，键盘可完成筛选、打开详情、关闭弹层。
- 支持 `prefers-reduced-motion`；不用颜色作为唯一状态信号。
- 中文与英文混排可读；数字使用等宽/表格数字，避免列跳动。
