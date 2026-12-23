---
status: accepted
date: 2026-11-20
decision-makers: the owner
---

# The owner chooses each share link's expiry, from an hour to 7 days

## Context and Problem Statement

Share links are presigned ([0005](0005-share-links-are-presigned-on-the-bucket.md)), so
SigV4 caps them at 7 days. A fixed expiry would be wrong for most links; a free one has to
stay inside the cap.

## Considered Options

| Option | Why not |
|---|---|
| Presets of 1 hour, 1 day, 3 days and 7 days, or any whole number of hours or days between, with a default in Settings → General | Chosen |
| A fixed expiry | Wrong for most links |

## Decision Outcome

Chosen option: "The owner picks, within 1 to 168 hours", because the owner knows how long
a link is needed for. The picker shows the moment the link stops working before it is
made, and says 7 days is the most S3 allows. `SHARE_LINK_DEFAULTS.minExpiryHours` and
`maxExpiryHours` in `server/src/core/defaults.ts` bound it on the server, and the app
reads them from `appSettingsLimits`. A `share` over MCP that leaves it out takes the
default.

### Consequences

* Good, because one picker serves the share dialog and the default in settings.
* Bad, because there is no "never".
* Revisit if links go through the app.
