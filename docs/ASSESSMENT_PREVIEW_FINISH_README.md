# Spotlight Assessment Preview

## How it works

The preview runs on this website alone. It does not call Sentinel.

- **Device lookup and file checks run in the visitor's browser.** Files are read locally and never uploaded. The checks are a port of the Sentinel public preview: Cisco IOS, FortiOS, SonicWall (command-line text and `.exp` settings exports), Nessus `.nessus`, CrowdStrike Discover and Spotlight API JSON, UniFi device lists and Spotlight-mapped CSV. Palo Alto, Juniper, EdgeOS, pfSense, OPNsense, MikroTik, Sophos, WatchGuard, Check Point, Aruba, H3C, Huawei, Cisco ASA and NX-OS exports are recognized and reported as partial, without checks.
- **Emailed copies use four Netlify Functions** in `netlify/functions`:
  1. `GET /api/preview/status` tells the page whether to show the email form.
  2. `POST /api/preview/request` validates the contact and the browser's report, stores both in Netlify Blobs for 24 hours, and emails a private link from `sales@spotlightsecurity.ai`. Nothing goes to Pipedrive or Slack yet.
  3. `POST /api/preview/verify` runs when the visitor opens the link and selects **Open the report** (a click, so email security scanners that open links do not confirm anyone). The first open confirms the address, creates or reuses the Pipedrive person, creates one lead (Leads Inbox, owned by the API token's user), adds a short note, and posts one alert to Slack.
  4. `preview-maintenance` runs every 10 minutes on the published deploy. It deletes reports older than 24 hours and old rate-limit counters, and retries failed Pipedrive or Slack deliveries (up to 8 tries, then one "add by hand" Slack message; the same message goes out if a lead is still undelivered when its 24 hours end).
- Pipedrive and Slack receive name, email, organization, route (company or MSP), client label, file and finding counts, and a reference. Never files or findings.

## Settings (Netlify, Site configuration, Environment variables)

Set these with the **Functions** scope where the plan offers scopes, the same value for all deploy contexts, and secrets marked as secret. Environment changes apply to the next deploy.

| Variable | Value |
| --- | --- |
| `SPOTLIGHT_PREVIEW_LEADS_ENABLED` | `true` to offer the email form; `false` is the off switch |
| `SPOTLIGHT_PREVIEW_EMAIL_FROM` | `sales@spotlightsecurity.ai` |
| `SPOTLIGHT_PREVIEW_EMAIL_TRANSPORT` | `ses` (default) or `google` |
| `SPOTLIGHT_PREVIEW_SES_REGION` | AWS region of the SES identity, default `us-east-2` |
| `SPOTLIGHT_PREVIEW_SES_ACCESS_KEY_ID` | Access key of a send-only IAM user (SES only) |
| `SPOTLIGHT_PREVIEW_SES_SECRET_ACCESS_KEY` | Its secret (SES only) |
| `SPOTLIGHT_PREVIEW_SMTP_PASSWORD` | Google app password of the sending mailbox (Google only) |
| `SPOTLIGHT_PREVIEW_SMTP_USERNAME` | Optional; defaults to the From address (Google only) |
| `SPOTLIGHT_PREVIEW_PIPEDRIVE_DOMAIN` | `spotlightsecurity` |
| `SPOTLIGHT_PREVIEW_PIPEDRIVE_API_TOKEN` | Personal API token of the lead owner |
| `SPOTLIGHT_PREVIEW_SLACK_WEBHOOK_URL` | Incoming webhook for the team's lead channel |
| `SPOTLIGHT_PREVIEW_SITE_URL` | Optional; extra HTTPS origin allowed to request emails |

The email form appears only when the switch is `true` and every required value is present and well formed. Function logs name a missing variable (`preview_config_incomplete`) but never print values.

The SES IAM user needs only this policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": "ses:SendEmail",
    "Resource": "*",
    "Condition": { "StringEquals": { "ses:FromAddress": ["sales@spotlightsecurity.ai", "Spotlight Security <sales@spotlightsecurity.ai>"] } }
  }]
}
```

The function sends as `Spotlight Security <sales@spotlightsecurity.ai>`. AWS does not document whether `ses:FromAddress` sees the display name, so the policy lists both forms. Create the SES identity, production access and IAM key in the same region as `SPOTLIGHT_PREVIEW_SES_REGION`; SES sandbox status is per region.

## Abuse limits

- Each request is limited to 300 KB, the site's own origin (production domain or this site's deploy previews), and JSON.
- Per hour: 3 email requests per mailbox (plus-tags and Gmail dots count as one mailbox), 20 per network (an IPv4 address or an IPv6 /64), 10 per recipient domain; 300 per day for the whole site. Counters use conditional writes, so simultaneous requests cannot slip past them.
- Name, organization and client label cannot contain links, email addresses or phone numbers.
- The server re-checks every report: Spotlight's own findings always use Spotlight's wording, unknown fields are dropped, text is capped and cleaned, credentials written as assignments are redacted, and links and email addresses are removed.
- The report page shows nothing until the visitor selects **Open the report**, says that file text has not been checked by Spotlight, and shows no requester-typed contact details.
- Only a SHA-256 hash of each link token is stored. The report page removes the token from the address bar before it loads the report.
- The email contains no visitor-supplied text. Slack shows visitor text as plain text, so links and mentions do not work.
- The browser analysis runs in a Web Worker and is stopped after 30 seconds, so an unusual file cannot freeze the page.

## Secrets and deploy previews

This repository is public. If deploy previews are built for pull requests from forks, their function code could run with the delivery secrets. Before the secrets are added, set Netlify's sensitive variable policy (Project configuration, Build & deploy, Continuous deployment) to require approval for deploy previews from forks. After the launch test, the five secret values can be limited to the Production deploy context.

## Local development

```
npm test
npm run preview:dev
```

`preview:dev` serves the site at `http://127.0.0.1:8899/assessment-preview` with the production Content-Security-Policy and runs the real functions with fake email, Pipedrive and Slack. Nothing leaves the computer: captured emails and deliveries are at `/__dev/outbox`, and each email link is printed in the console. `PREVIEW_EMAIL_OFF=1 npm run preview:dev` shows the page with the email form switched off.

## Launch checklist

- [ ] Sender works: SES domain identity verified and out of the sandbox, or the Google app password set.
- [ ] Pipedrive token and Slack webhook entered in Netlify by their owners, never in chat or the repo.
- [ ] Netlify sensitive variable policy requires approval for fork deploy previews.
- [ ] Deploy preview test passed for both routes (own company and MSP): email arrives, the link and **Open the report** show the report, one lead in the Leads Inbox, one Slack alert, second open sends nothing new.
- [ ] Off switch tested: `SPOTLIGHT_PREVIEW_LEADS_ENABLED=false` plus a redeploy hides the form.
- [ ] Alex approved the consent text and `preview-privacy.html`.
- [ ] Test leads and people deleted from Pipedrive.

## Claims we can make

- Checks text exports from a growing set of platforms, in the visitor's browser. Files never leave their computer.
- Recognizes supported security settings, gaps and imported findings.
- Shows the evidence, age, source and limits behind each result.
- Lists the advisories (CVEs) named in imported scanner results.
- Identifies possible export, sidecar and agent paths for review.

## Claims to avoid

- Every make and model is supported, or a listed model is lab-qualified.
- A sidecar is deployed because the lookup labels it a candidate.
- The preview finds every vulnerability, or matches vulnerability feeds (that happens in a full assessment).
- Every password or key in a file is detected. The notice is best effort; values are never put in the results.
- Dragos native exports are verified; current examples use Spotlight-mapped CSV.
- Imported scanner findings were independently proven by Spotlight.
- AI analyzed the configuration.
- Nothing is ever stored. An emailed copy of the results is stored for 24 hours.

## Retention

| Information | Handling |
| --- | --- |
| Files chosen in the preview | Read in the browser; never uploaded |
| Emailed report and contact details | Netlify Blobs, deleted after 24 hours (expired links stop working at once) |
| Pipedrive person, lead and note | Kept under the company's Pipedrive practice |
| Slack alert | Contact summary and counts only |

## Emergency shutoff

1. Set `SPOTLIGHT_PREVIEW_LEADS_ENABLED` to `false` in Netlify, then Deploys, Trigger deploy. The form disappears and Pipedrive and Slack deliveries pause (they resume when the switch is turned back on, within each report's 24 hours). Links already sent still open their reports until they expire.
2. To stop the whole preview page, set `window.SPOTLIGHT_PREVIEW_ENABLED = false` in `assets/js/preview-config.js` and deploy.
3. To cut off a leaked credential, revoke it at the source (AWS access key, Google app password, Pipedrive token, Slack webhook), enter the new one in Netlify and redeploy.

## Verification

```
npm test
node tools/preview-dev-server.mjs
```

The tests cover the browser engine against Sentinel's synthetic fixtures, the server-side report check, AWS Signature Version 4 (against the published AWS example), SES and SMTP sending, the full request, verify and retry flow, rate limits and origin rules.
