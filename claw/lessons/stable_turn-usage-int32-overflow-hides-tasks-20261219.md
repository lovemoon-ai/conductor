# One huge Codex turn hid every task in its project

## Symptom
The `humanoid-deploy` project showed almost no tasks in the web UI from
2026-12-18 on. The prod log repeated (3000+ times):

```
P2023 Inconsistent column data: Value 2378647169 does not fit in an INT column,
try migrating the 'last_turn_token_usage' column type to BIGINT
  at src/app/api/tasks/route.ts (tasks.GET.list)
```

## Root cause
Task `346c3979…` (Codex, gpt-6.1-sol, filed under humanoid-deploy) ran one
turn from 12-13 to 12-18 that used 2,378,647,169 tokens, almost all of them
cached input. `task_turn_usage` wrote that into `tasks.last_turn_token_usage`,
which is a Prisma `Int` (32-bit). SQLite stored it without complaint, but
Prisma refuses to read it, so every `findMany` that included the row threw.
One bad row took down the whole task list for that project (and any unfiltered
list).

## Fix
- Data: set that row's `last_turn_token_usage` to 2147483647.
- Code: the `task_turn_usage` handler clamps `lastTurnTokenUsage` to INT32 max.
  `tokenUsageTotal` is a Float and still gets the real count, and the reply's
  `turn_usage` metadata keeps the exact number.

## Avoiding it next time
A value that SQLite accepts can still fail Prisma's read. Before writing an
external, unbounded counter into an `Int` column, clamp it or use `Float`/`BigInt`.
Long agent turns (Codex goal mode) push token counts past 2^31.
