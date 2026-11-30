# Bundled contract snapshot

This directory is a self-contained snapshot of the Meteor Master AI report API
contract. It lets Meteor Report Workbench run on a machine that does not have
the Meteor Master AI source tree.

Contents:

- `openapi.yaml` — endpoints, capabilities and metadata
- `event.schema.json` — runtime event validation
- `examples/` — sample events used by the status page
- `conformance/run.js` — official conformance suite

The service uses this snapshot only when the live contract directory
(`config.json` → `contract.dir`, default `../meteormaster/docs/report-api`) is
missing or unreadable. To update it from a live checkout:

```bash
npm run sync-contract
```

License: MIT, same as this project. See `../LICENSE` and
`../THIRD-PARTY-NOTICES.md`.
