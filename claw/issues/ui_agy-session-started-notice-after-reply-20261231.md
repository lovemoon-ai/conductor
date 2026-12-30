# agy: "agy session started" notice lands after the first reply (P2)

- Found: 2026-12-31 release QA (0.18.4 RC, commit 2603689e), black-box.
- Severity: P2 (cosmetic). Layer: execution (agy session event ordering).

## Symptom
For a new task on the Antigravity (`agy`) backend, the system message
`agy session started: <id> (model=agy)` is stored **after** the AI's first reply.
The task card preview in the task list then shows the session notice instead of the reply.
For claude the order is: user → `claude session started` → reply.

## Reproduction (3/3)
1. Daemon with `allow_cli_list: { agy: agy }` (dev CLI or npm-packed RC).
2. `conductor task create --project <project on that daemon> --backend agy --title t --prompt "reply with exactly: pong"`
3. `GET /api/tasks/<id>/messages` → `user`, `sdk: pong`, `sdk: agy session started: … (model=agy)`.
Seen on tasks 49f22027 (UI), 9e92a8aa and d5a10f1f (RC daemon).

## Expected
Session-start notice before the first reply, as with claude.

Note for the fixer: if this is fixed as a user-visible bug, add a lesson under `claw/lessons/`.
