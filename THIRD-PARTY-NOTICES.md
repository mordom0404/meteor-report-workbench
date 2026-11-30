# Meteor Master Observatory - third-party notices

This project is original code (MIT). The default SQLite deployment has **no runtime
npm dependencies**; it only uses Node.js built-in modules. The optional MySQL
driver uses `mysql2` (MIT, see below).

## Optional MySQL driver

`mysql2` (https://github.com/sidorares/node-mysql2), MIT license. It is declared as
an optional dependency and only loaded when `database.driver` is `mysql` or
`MMA_DB_DRIVER=mysql`.

## Optional object storage SDKs

These are optional dependencies, loaded only when the corresponding storage driver
is configured:

| Package | License | Project |
| --- | --- | --- |
| `@aws-sdk/client-s3` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/lib-storage` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/s3-request-presigner` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `ali-oss` | MIT | https://github.com/ali-sdk/ali-oss |
| `cos-nodejs-sdk-v5` | MIT | https://github.com/tencentyun/cos-nodejs-sdk-v5 |

The default `local` media driver does not load any of them.

## Bundled contract snapshot (`contract/`)

`contract/openapi.yaml`, `contract/event.schema.json`, `contract/examples/` and
`contract/conformance/run.js` are a snapshot of the Meteor Master AI report API
contract from the `docs/report-api` directory of the Meteor Master AI project.

- Copyright (c) 2026 Yao Lu
- License: MIT (same as this project)
- Snapshot date: 2026-11-30

The snapshot exists so this tool can run on a machine that does not have the
Meteor Master AI source tree. If you have the main repository, point
`MMA_REPORT_API_DIR` (or `config.json` → `contract.dir`) at its
`docs/report-api` directory to use the live contract instead.

## Optional MMA delivery check

`npm run deliver-check` is a development-only check. When a local Meteor
Master AI checkout is available, it loads `utils-main/report-channel/deliver.js`
from that checkout to send a realistic report. That code is **not bundled** in
this project and remains under the Meteor Master AI project's own license.

## UI

The console uses system fonts and locally served CSS/JavaScript only. It does not
load third-party fonts, icon packs, analytics, or CDN resources.
