---
"@love-moon/ai-sdk": patch
---

Fix Claude quota showing `no anthropic-ratelimit-* headers on HTTP 404`: the probe model `claude-sonnet-4-5` was retired. The probe now uses `claude-haiku-4-5` and falls back to the next model on 404.
