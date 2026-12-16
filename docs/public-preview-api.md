# Assessment preview API

Same-origin Netlify Functions in `netlify/functions`. The page's Content-Security-Policy allows `connect-src 'self'` only. Every response is JSON with `Cache-Control: no-store`.

## GET /api/preview/status

```json
{ "email": true }
```

`email` is `true` only when `SPOTLIGHT_PREVIEW_LEADS_ENABLED` is on and every delivery setting is present. The page shows the email form only then.

## POST /api/preview/request

Requires `Origin` equal to the request's own origin (the production domain, this site's deploy previews, or `SPOTLIGHT_PREVIEW_SITE_URL`), `Content-Type: application/json`, and a body under 300 KB.

```json
{
  "name": "Ava Example",
  "email": "ava@example.com",
  "company": "Example Utility",
  "audience": "company",
  "client_label": "East plant",
  "consent": true,
  "report": { "schema_version": 1, "files": [], "findings": [] }
}
```

- `audience` is `company` or `msp`; `client_label` (up to 100 characters) is kept only for `msp`.
- `report` is the browser's report. The server runs `normalizeReport` from `assets/js/preview-report-schema.mjs`: unknown fields are dropped, Spotlight's own findings take their wording from `RULES`, and imported text is cleaned and capped.

| Status | Body | Meaning |
| --- | --- | --- |
| 202 | `{"status":"verification_sent"}` | Stored for 24 hours; the link was emailed |
| 400 | `{"error":"invalid_contact","field":"email"}` | A contact field or consent is invalid (names, organizations and client labels cannot hold links, email addresses or phone numbers) |
| 400 | `{"error":"invalid_report"}` or `{"error":"invalid_json"}` | The report or body was not accepted |
| 403 | `{"error":"origin_not_allowed"}` | Wrong or missing origin |
| 413 / 415 | `too_large` / `json_required` | Body too big or not JSON |
| 429 | `{"error":"rate_limited","scope":"email"}` | Per hour: 3 per mailbox (`email`, plus-tags and Gmail dots ignored), 10 per recipient domain (`domain`), 20 per IPv4 address or IPv6 /64 (`ip`); 300 per day for the site (`site`) |
| 503 | `{"error":"unavailable"}` or `{"error":"email_failed"}` | Switched off, settings incomplete, or the email could not be sent (nothing is kept) |

The email link is `https://<site>/assessment-report#token=<43 characters>`. Only `sha256(token)` is stored.

## POST /api/preview/verify

```json
{ "token": "<43-character token from the link>" }
```

`200`:

```json
{
  "status": "verified",
  "report": { "schema_version": 1, "summary": "...", "files": [], "findings": [] },
  "expires_at": "2026-12-08T15:00:00.000Z"
}
```

The report page calls this only after the visitor selects **Open the report**, and shows no contact details. `404 {"error":"not_found"}` for unknown, malformed or expired tokens. The first successful call confirms the email address and delivers the lead: Pipedrive person (found by email or created), one lead titled `Website preview <reference> · <company>`, a short note, and one Slack alert. It reserves a 10-minute retry slot first, so a delivery cut short is finished by maintenance. Later calls return the report without sending anything. With `SPOTLIGHT_PREVIEW_LEADS_ENABLED` off, the report still opens but delivery waits until the switch is back on.

## Scheduled maintenance

`preview-maintenance` runs every 10 minutes on the published deploy, within a 20-second budget and starting at a different record each run: it deletes reports 24 hours after the request, deletes old rate-limit counters, and retries failed Pipedrive or Slack deliveries with backoff from 1 minute to 1 hour, up to 8 tries. Each retry claims its record with a conditional write first. If Pipedrive still fails, or a lead is undelivered when its 24 hours end, Slack gets one message asking the team to add the lead by hand.
