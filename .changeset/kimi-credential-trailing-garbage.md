---
"@love-moon/ai-sdk": patch
---

Fix Kimi quota failing with `credential not readable: Unexpected non-whitespace character after JSON`: when kimi-cli's concurrent writes leave a stray tail on `kimi-code.json`, quota now reads the leading object and atomically repairs the file.
