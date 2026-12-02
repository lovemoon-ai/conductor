# Claude quota: "no anthropic-ratelimit-* headers on HTTP 404"

## Symptom
Claude quota stopped showing usage and showed
`no anthropic-ratelimit-* headers on HTTP 404` (or stale cached data).

## Root cause
`getClaudeQuota` (`modules/ai-sdk/src/manager/quota/claude.ts`) reads the limits
from the `anthropic-ratelimit-unified-*` response headers of a 1-token
`/v1/messages` request. The model for that request was hardcoded to
`claude-sonnet-4-5`. Anthropic retired that model, so the API answered
`404 not_found_error "model: claude-sonnet-4-5"` with no rate-limit headers.
The rate-limit API itself did not change. With the same token,
`claude-haiku-4-5` and `claude-sonnet-4-6` returned 200 with all headers.

## Fix
- Default probe models are now `["claude-haiku-4-5", "claude-sonnet-4-6"]`.
  Haiku is the cheapest model that still returns the unified headers.
- On HTTP 404 the probe tries the next model, so one retirement no longer
  breaks quota.
- Test: `modules/ai-sdk/test/manager/quota-claude-probe.test.ts`.

## How to avoid next time
- Any hardcoded model ID will eventually be retired. Give side-channel
  requests (probes, health checks) a fallback list instead of a single model.
- When the quota error mentions an HTTP status, replay the request with curl and
  read the response body. The 404 body names the bad model right away.
