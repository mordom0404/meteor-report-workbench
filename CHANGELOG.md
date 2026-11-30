# Changelog

## 0.3.0 — 2026-11-30

### Media storage

- Pluggable `MediaStore`: `local`, S3-compatible (`s3`), native Alibaba OSS (`oss`),
  native Tencent COS (`cos`); provider presets for AWS S3, Cloudflare R2, Backblaze B2,
  MinIO, DigitalOcean Spaces, Wasabi, OSS, COS and Qiniu.
- Local-first upload: bytes land in `data/media`, `event_media` and `media_sync_queue`
  are written in one DB transaction, then a background worker uploads to the bucket.
- `storage.sync.mode`: `async` (default) or `sync`; `async` returns immediately after the
  local write, `sync` waits for the bucket and returns 503 if it fails.
- `storage.localRetentionDays`: default 7 days after a successful sync; `0` deletes the
  local copy immediately. Unsynced/failed copies are never removed by cache cleanup.
- `storage.delivery`: `proxy` (default, Range pass-through), `redirect`, or `auto`
  (large videos 302 to a short-lived presigned URL). Buckets stay private.
- Schema v2: `local_key`, `sync_state`, `sync_target`, `sync_attempts`, `sync_error`,
  `synced_at_ms`, `local_expires_at_ms`, and `media_sync_queue`; SQLite/MySQL migrations.
- ZIP export streams cloud objects; retention deletes cloud objects and local cache
  separately; `doctor` reports sync state and local cache; `npm run storage:check`
  validates put/get/Range/presign/multipart/delete.
- System page: active bucket/profile, connection test, manual sync, local-cache setting,
  pending/failed counts; event detail shows per-media sync badge.

### Branding

- Display name is now **Meteor Master Observatory / Meteor Master 流星观测台**.
  The repository slug remains `meteor-report-workbench`; the English product noun is
  no longer "Console", to avoid implying control over MMA.
- Documented the client requirement: **Meteor Master AI 6.0+**; MMA 5.x is not
  supported by the console reporting path.
- Project mark: the observatory-on-the-earth-horizon illustration on a black
  night-sky background (`public/brand/icon.svg`) is the console icon (rail and
  login card), the favicon / apple-touch icon, and the README logo; the PNG
  renditions are generated from it. `public/brand/social-preview.png` is the
  1280×640 image for the GitHub social preview.

### Compatibility

- `npm install` now installs optional AWS SDK, `ali-oss`, and `cos-nodejs-sdk-v5`;
  local-only deployments still run without `npm install`.
- Existing v0.2 databases migrate to schema v2 on startup.

## 0.2.0 — 2026-11-30

### Storage

- SQLite storage via `node:sqlite` (WAL, single file); zero npm runtime dependencies.
- Optional MySQL 8 storage via `mysql2`; schema, pool, schema lock, and dialect-specific upserts.
- Automatic v0.1 `data/state.json` import (SQLite and MySQL), with the original file preserved.
- Media metadata in the database; media bytes remain under `data/media`.
- Cursor pagination, filters, facets, statistics, request log, and per-kind media retention.

### Console

- New six-page console: 总览 / 事件 / 详情 / 统计 / 渠道 / 系统.
- Night band, recent events, storage composition, system signals.
- Event detail: preview / track / video, payload, revision timeline, related requests, pin and note.
- CSV / JSONL export, single-event ZIP (streaming, store-only ZIP writer).
- Multi-token management with one-time reveal, revocation, optional station scopes.
- Admin password (scrypt + HttpOnly cookie), enforced for non-loopback listeners.
- Settings for retention and quota; trash/restore/purge; cleanup preview and run; SQLite backups.

### Operations

- Node baseline raised to 22.13+ (24 LTS recommended); start scripts check the version.
- `npm run backup` and `npm run doctor`.
- Dockerfile, SQLite and MySQL Compose files, updated systemd unit and env example.
- CI matrix Node 22/24; added MySQL service job.
- Expanded smoke coverage: console API, export, trash, token lifecycle.

### Removed

- `lib/store.js` (in-memory Map + full `state.json` rewrite).
- The original single-page dashboard UI (`public/styles.css`, old `app.js`).
