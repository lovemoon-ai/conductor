---
"@love-moon/chat-web": patch
---

Fix web-kimi / web-deepseek failing after a Playwright upgrade: the Chromium
auto-install now runs the bundled Playwright's CLI instead of `npx playwright`,
which resolved a cwd-dependent version and could "succeed" without installing
the browser revision chat-web launches. A session that bounces to sign-in after
submit now fails fast with `AUTH_REQUIRED` instead of a 150s `UNCERTAIN`.
