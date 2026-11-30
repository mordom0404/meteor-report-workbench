# Changelog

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
