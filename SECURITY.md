# Security policy

Meteor Report Workbench is a local testing tool, not a production server.

## Defaults

- It listens on `127.0.0.1` by default.
- The HTTP API is protected by a bearer token (`config.json` → `token`).
- The status page and debug API (`/api/*`, `/media/*`) have no login. They are
  loopback-only by default and are protected by a Host check.
- There is no TLS. If you change `host` to `0.0.0.0`, everyone on that LAN can
  open the status page and read the token. Do not expose it to the internet.

## Reporting a vulnerability

Please open a private security advisory on the project's repository, or email
the maintainer at <mordom@foxmail.com>. Do not include tokens, credentials, or
private event payloads in a public issue.

## Before opening the repository

Run a secret scanner over the whole history (for example `gitleaks` or
`trufflehog`), rotate any credential that was ever committed, and keep `.env`,
signing certificates and logs out of the repository.
