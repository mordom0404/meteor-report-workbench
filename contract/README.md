# Bundled contract snapshot

This directory is a self-contained snapshot of the Meteor Master AI report API
contract. It lets Meteor Master Observatory run on a machine that does not have
the Meteor Master AI source tree.

> The console integration requires **Meteor Master AI 6.0+**. The bundled contract
> is used for local conformance/smoke tests; MMA 5.x is not supported by the console
> reporting path.

Contents:

- `openapi.yaml` — endpoints, capabilities and metadata
- `event.schema.json` — runtime event validation
- `examples/` — sample events used by the console
- `conformance/run.js` — official conformance suite

The service uses this snapshot only when the live contract directory
(`config.json` → `contract.dir`, default `../meteormaster/docs/report-api`) is
missing or unreadable. To update it from a live checkout:

```bash
npm run sync-contract
```

License: MIT, same as this project. See `../LICENSE` and
`../THIRD-PARTY-NOTICES.md`.
