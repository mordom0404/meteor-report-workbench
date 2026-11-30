# Examples

All JSON files here are UTF-8 and match [`../event.schema.json`](../event.schema.json)
unless explicitly marked invalid.

| File | Purpose |
| --- | --- |
| `event-minimal.json` | Smallest valid event; no media |
| `event-full.json` | Full event; includes optional site/camera/target fields and preview metadata |
| `event-revision.json` | Revision 2 of `event-full.json` (same `event_id`, higher `revision`) |
| `event-invalid.json` | Intentionally invalid (empty `targets`, bad revision/longitude/date); use it to test 400 responses |
| `health-response.json` | Example `GET /v1/health` response |
| `ping-response.json` | Example `POST /v1/ping` response |
| `error-response.json` | Example `400` error body |

The `media` objects only declare file metadata; the example directory does not contain
actual image/video bytes. The conformance script uploads a small synthetic preview buffer.
