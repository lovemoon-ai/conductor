---
"@love-moon/conductor-cli": patch
"@love-moon/conductor-sdk": patch
---

Fix `conductor task list --all-projects` (and SDK `listTasks()` without a project) failing with `429 task_list_rate_limited` when run more than once a minute: these reads now name their all-projects intent, so only the legacy daemon recovery call stays rate-limited.
