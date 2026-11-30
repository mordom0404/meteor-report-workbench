# Contributing

Thanks for helping improve Meteor Report Workbench.

## Requirements

- Node.js 18+ (the CI matrix also runs 20 and 22)
- No npm runtime dependencies; `npm install` is not needed

## Run it

```bash
npm start
# open http://127.0.0.1:8787/
```

## Test it

```bash
npm test
```

`npm test` starts a temporary server with the bundled contract and a temporary
data directory, then runs the official conformance suite and the local smoke
tests. It works on Windows, macOS and Linux and does not need a running server
or the Meteor Master AI source tree.

If you are working on the MMA integration, these commands assume a server is
already running:

```bash
npm run conformance
npm run smoke
npm run deliver-check   # requires a local Meteor Master AI checkout
```

## Cross-platform rules

- `server.js` and `lib/` must not assume a path separator or a shell; use
  `path.join` / `path.resolve` and Node built-ins.
- Windows launchers (`*.cmd`) use CRLF; macOS/Linux launchers (`*.sh`) use LF
  and `#!/usr/bin/env bash`. `.gitattributes` enforces this.
- Keep `contract/` in sync when the MMA report API changes:
  `npm run sync-contract`.
- Add a test for behavior changes. `npm test` must pass before opening a pull
  request.

## Secrets

Never commit tokens, signing certificates, `.env` files, or real event data.
The repository's `.gitignore` covers the local `data/`, `logs/` and signing
material; keep it that way.
