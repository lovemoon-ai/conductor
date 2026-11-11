# web-kimi / web-deepseek tasks fail on macmini (2026-11-11)

## Symptom
- `web-kimi` task (config `chat-web --model kimi --headed`): `初始提示执行失败: Chat worker timed out`, no session ready.
- `web-deepseek` task: `Browser login needs renewal`; a later retry instead hung 150s and ended `UNCERTAIN` (conversation flagged for review).

## Root cause
1. **Missing browser revision.** 0.18.0 (Nov 9) bumped the bundled Playwright to 1.65 → needs `chromium-1254`. Only
   `chromium_headless_shell-1254` got installed, so headless worked but headed Kimi had no `Google Chrome for Testing`.
   The in-worker auto-install then either (a) downloaded 190 MB inside the 60s worker `open` timeout → `WORKER_TIMEOUT`, or
   (b) ran `npx --yes playwright install chromium`, which resolves Playwright **from the cwd** — in the conductor repo
   that is 1.60 (`chromium-1223`, already present), so it "finished in 1s" and installed nothing.
2. **DeepSeek token revoked server-side** (`/api/v0/users/current` → `40003 invalid token`). This part is real and needs
   `conductor chat-web login deepseek`. But DeepSeek renders the composer from cached state before redirecting to
   `/sign_in`, so the readiness check could pass, the turn got submitted, and the send loop waited for the full deadline.

## Fix
- `install-chromium.ts`: run `node <chat-web's playwright>/cli.js install chromium` — the same Playwright that launches.
- `runtime/worker.ts`: during a turn, a navigation to a login path throws `AUTH_REQUIRED` immediately.
- Host repair on macmini: installed `chromium-1254`.

## Avoid next time
- Never shell out to `npx <pkg>` for something that must match a bundled dependency's version; resolve the dependency's
  own bin via `createRequire(...).resolve("<pkg>/package.json")`.
- After a CLI upgrade that bumps Playwright, smoke-test a **headed** chat-web provider, not just headless.
- Login checks on SPAs must keep watching for the sign-in redirect after submit, not only before it.
