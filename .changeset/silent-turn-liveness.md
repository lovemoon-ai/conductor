---
"@love-moon/ai-sdk": patch
"@love-moon/conductor-cli": patch
---

Stop killing `agy`, `claude`, `codex` and `kimi` turns that are quiet because a tool is still running: a turn now times out only when it is silent and no tool is pending. `agy` and Kimi Code, which hold back output while they wait, are checked through their own session logs, and replies `agy` holds back are delivered right away. `codex exec` turns no longer have a fixed 12-minute limit.
