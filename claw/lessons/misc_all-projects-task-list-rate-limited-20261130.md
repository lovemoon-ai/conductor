# `conductor task list --all-projects` fails with 429 (2026-11-30)

## Symptom
During 0.18.2 release QA, `conductor task list --all-projects` worked once and then failed with
`Backend responded with 429: task_list_rate_limited` for the next 60 seconds. The same happened when any other
client behind the same egress IP (for example a legacy daemon reconciling) had used the budget first. Prod has
had this since the Nov 20 deploy of 3eb806c8.

## Root cause
The per-IP safeguard added for the reconnect bandwidth storm (3c1fcc45, 3eb806c8) limits every `GET /api/tasks`
with no query parameters, which it treats as the legacy daemon recovery call. The CLI's `--all-projects` listing
and the SDK's `listTasks()` without a project send that same bare request, so user reads were limited too.

## Fix
The CLI `--all-projects` listing and SDK `listTasks()` with no filters now send `all_projects=1`. Any query
parameter exempts a request, so only the legacy daemon's bare recovery call stays limited. No server change.

## Avoid next time
- When a server rate limit keys on request shape, grep every client for that shape before shipping. Include the
  CLI, the SDK, and the web, not only the caller you are targeting.
- Release QA should repeat user-facing list commands back to back after any rate-limit change.
