# Security policy

Meteor Master Observatory is a self-hosted single-instance deployment. It is not a hardened
multi-tenant SaaS; read the boundaries below before exposing it.

## Defaults

- Listens on `127.0.0.1` by default.
- `/v1/*` is protected by per-client bearer tokens; only SHA-256 hashes are stored.
- The console (`/api/*`, `/media/*`, `/`) is protected by a single administrator
  password. When the listener is not loopback, a password is required; if none is
  configured, a random one is generated and printed once on startup.
- Sessions use an HMAC-signed, HttpOnly, SameSite=Strict cookie. Set
  `MMA_COOKIE_SECURE=1` when the console is served over HTTPS (or use the
  `X-Forwarded-Proto` header from a trusted reverse proxy).
- Media reads require the console session. If object storage is configured, buckets
  must be private and scoped to the deployment prefix.
- Object storage credentials live in environment variables (or an env file); never
  commit them. Prefer a dedicated key with only PutObject/GetObject/DeleteObject on
  the media prefix. `storage.delivery=auto` may return a 300-second presigned URL for
  large videos.
- There is no TLS in the app. Put it behind Caddy / Nginx with TLS for any
  non-loopback deployment.
- There are no end-user accounts, roles, or per-user isolation. Every token
  reports into the same deployment; the console can filter by token.

## Do not

- Do not expose the console directly to the public internet.
- Do not share one token between unrelated people; issue one per user/site.
- Do not rely on the default `test-token`; change it before distributing tokens.
- Do not commit `.env`, `data/`, tokens, or database dumps.

## Reporting a vulnerability

Please open a private security advisory on the project's repository, or email
the maintainer at <mordom@foxmail.com>. Do not include tokens, credentials, or
private event payloads in a public issue.

## Before opening the repository

Run a secret scanner over the whole history (for example `gitleaks` or
`trufflehog`), rotate any credential that was ever committed, and keep `.env`,
signing certificates and logs out of the repository.
