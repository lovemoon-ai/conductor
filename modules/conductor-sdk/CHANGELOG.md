# @love-moon/conductor-sdk

## 0.18.6

## 0.18.5

## 0.18.4

## 0.18.3

## 0.18.2

### Patch Changes

- 8ce3491: Fix `conductor task list --all-projects` (and SDK `listTasks()` without a project) failing with `429 task_list_rate_limited` when run more than once a minute: these reads now name their all-projects intent, so only the legacy daemon recovery call stays rate-limited.

## 0.18.1

## 0.18.0

### Patch Changes

- 924f51c: Time out stalled WebSocket handshakes so a fire can no longer wedge forever
  mid-reconnect, and let an in-place restart replace a task's tmux fire that the
  server sees as disconnected instead of refusing with "task already active".

## 0.17.2

## 0.17.1

## 0.17.0

### Patch Changes

- 88e1ae0: Support `/stop` in task chats. A bare `/stop` message, sent from the web, the
  CLI or a channel, makes the server interrupt the AI's running turn right away
  instead of waiting for fire to read the message once that turn ends. When fire
  does read the queued `/stop`, it posts a confirmation and does not send it to
  the model. `/stop` also drops every message queued before it (except the
  server's end-of-round summary request); resend what you still want. The server
  targets the reply it knows is running, so older fires stop it too;
  `interrupt_turn` no longer needs a reply target, and without one fire
  interrupts the turn it is running, including the initial prompt and pre_prompt
  turns. In the web chat, the ⋯ menu gains `/stop`, `/clear` and `/compact`,
  which send those commands as messages, and Interrupt (Esc) sends `/stop`,
  ignored while an earlier `/stop` is unanswered. The Interrupt action is gone
  from the message toolbar.

## 0.16.0

### Minor Changes

- 7c45a56: `conductor issue start` can pick the AI for the task it spawns: `--backend <b>`,
  or `--global-backend <backend>@<host>` to run the AI on one of your global AI
  backends while the code stays on the project's daemon (same as the web "Move
  Issue To Doing" dialog). The SDK's `updateIssue` forwards `globalBackend`.

  Requires a Conductor web server that ships issue global backends (the same
  release): deploy the web server before publishing the CLI/SDK. An older server
  ignores `--global-backend` and starts a plain task on the project's daemon; the
  CLI then prints a warning instead of failing silently.

### Patch Changes

- 0495b79: The CLI can now do what the web app can:

  - `conductor task`: `stop`, `interrupt`, `restart`, `delete`, `archive`/`unarchive`,
    `rename`, `pin`/`unpin`, `move`, `labels`, `share`/`unshare`, `persistent`,
    `round start|end`, `cleanup-worktree`, `terminal open|show|close`, `resume`,
    `attachment download`, `shared <token|link>` (read a shared task), `transcribe <audio>`
    (speech to text), and `schedule update`. `create` also takes `--daemon-host`, `--agent` (multi-agent group),
    `--global-backend`, `--worktree`, `--remote-worktree` and `--persistent`.
    `send --attach` uploads files, `messages --follow` streams new messages, and
    `list --all-projects` / `--project-ids` lists tasks across projects.
  - `conductor project`: `update`, `refresh`, `delete`, `reorder`, `agents`,
    `collab invite|show-invite|join|leave`, `labels list|add|rename|remove`.
  - `conductor issue`: `delete`, and `list --all-projects` / `--project-ids`.
  - `conductor daemon`: `restart`, `upgrade [--status|--wait]`, `sessions`, `accounts`,
    `switch-account`, `commands list|run|status`, `share create|list|revoke|show-invite|accept`.
  - New `conductor search`, `conductor settings` (global backends, catchphrases, daily
    report, task-list and card-group preferences, generated reports) and `conductor auth`
    (`whoami`, `tokens list|create|revoke`).

  Fix: `conductor project hide/unhide` (and the SDK's `setProjectHidden`) no longer erase
  the project's metadata (task labels, memos, binding data).

  On a cross-daemon merged project, `project hide/unhide`, `delete` and
  `update --merge-opt-out` act on every daemon, like the web. `hide/unhide --json`
  still prints the target project, plus `ids` for every project changed.
  `delete --daemon-host <h>` deletes only that copy; a group delete stops at the
  first failure and says which ids were deleted. `update --merge-opt-out` lists the
  same-name projects it also split or re-merged.

- b68fadf: `conductor issue` now matches the web issue board:
  `start --daemon <host> [--project <id>]` picks the daemon, or the merged-group
  sibling project, that the task runs on (on another member's shared project the
  server decides). `--priority` takes `P0|P1|P2`, and `--status` uses
  `todo|doing|done`; `create` no longer offers `doing`. `list --status` is sent to
  the server and still applied locally, so an older server that ignores it filters
  too. An invalid argument now exits 2 without sending a request. The SDK's
  `updateIssue` forwards `projectId`, and `listIssues` sends multiple statuses to
  the server and filters the result the same way.

  The matching web server changes (metadata patches merge instead of replacing,
  `GET /api/issues?status=` filtering) should be deployed before publishing.

## 0.15.2

## 0.15.1

## 0.15.0

## 0.14.0

### Minor Changes

- 12a829c: Show each AI reply's token usage beside its timestamp: the turn's tokens, the
  task total after it, and the input cache share (the part of the turn's input
  served from the prompt cache).

  - `@love-moon/ai-sdk`: new `summarizeTurnUsage(usage)` normalizes a turn's usage
    into `{ tokens, inputTokens, cachedInputTokens }` (Claude: fresh input + cache
    writes + cache reads; Codex: input already includes cached). The Codex
    app-server provider's turn/goal `usage` now also carries `turnInputTokens` and
    `turnCachedInputTokens`.
  - `@love-moon/conductor-sdk`: `sendTurnUsage` accepts `input_tokens`,
    `cached_input_tokens` and the reply's `message_id`.
  - `conductor fire` reports a finished turn's usage after its reply, naming that
    reply (for streamed sessions, the turn's last streamed reply), so the server
    records it on the message (`metadata.turn_usage`) and pushes it to open chats.

## 0.13.3

## 0.13.2

### Patch Changes

- 6547b2c: Add read-only daemon queries and archived-task search to the CLI:
  `conductor daemon list [--all]` (online daemons, version, AI backends),
  `conductor daemon tools <host>` (installed AI tools and reachability),
  `conductor daemon quota <host> [--tool] [--refresh]` (usage windows / balance
  per tool), and `conductor task list --archived [--search] [--all-projects]
[--page]`. The SDK's `BackendApiClient` gains `listAgents`,
  `getAiManagerStatus`, `getAiManagerQuota` and `listAchievedTasks` over the
  existing web API routes; no server change.
- 8e3a4c3: Report how many model tokens each turn consumed. After every turn (or `/goal`)
  `conductor fire` sends the turn's token count (fresh input + cache reads/writes +
  output) over the new `task_turn_usage` websocket event, and the server adds it
  to the task's running total shown in the task detail card. A persistent task's
  total restarts with each round.

  Failed or interrupted turns and `/compact` are counted too; when a turn's usage
  is unknown the fire reports `null`, which clears the task's last-turn count.

  - `@love-moon/conductor-sdk`: new `ConductorClient.sendTurnUsage(taskId, { tokens })`.
  - `@love-moon/ai-sdk`: the Codex app-server provider's turn/goal `usage` now
    carries `turnTotalTokens`, the turn's share of Codex's thread-cumulative total.
    Claude and Codex turn errors carry the tokens spent before the failure as
    `error.usage` (Claude sums streamed usage when an interrupted query ends
    without a result).
  - Claude and Codex backends are counted; other backends report nothing yet.

- 6989999: `conductor task list --include-moved` also lists tasks moved into the project
  from other projects (`project_id == P OR second_project_id == P`), with a MOVED
  column naming the origin/target project. `--json` output now carries
  `secondProjectId`. The SDK gains `TasksApi.listTasks({ includeMoved })`,
  `BackendApiClient.listTasks({ projectScope: 'display' })` and
  `Task/TaskSummary.secondProjectId`; it merges the server's existing real and
  display scopes, so no server change is needed.

## 0.13.1

## 0.13.0

### Patch Changes

- 80ab13e: `listTasks({ projectId })` now lists a project's tasks by their real project.

  Tasks can now be moved (filed) under any project in the web UI. That move is
  display-only, and `GET /api/tasks?project_id=` keeps grouping by where a task is
  filed for user-facing clients. The SDK now sends `project_scope=real`, so an
  agent's `list_tasks` still sees every task that actually belongs to the project
  (including ones the user filed elsewhere) and does not pick up tasks filed into
  it from other projects.

## 0.12.0

## 0.11.2

## 0.11.1

## 0.11.0

## 0.10.0

### Minor Changes

- 43c4f87: Runtime health preflight and agent schedule access control. The daemon now
  advertises positive backend runtime health (`x-conductor-runtime-health`) so the
  backend can reject task creation with `503 runtime_unavailable` before any
  timeline activity, and adds `disable_built_in_cli_list` to opt out of built-in
  SDK backends. The SDK attributes agent-originated scheduled-message calls with
  `X-Conductor-Actor: agent` so per-task `agent_schedule_access`
  (full/read_only/blocked) can govern `conductor task schedule` from agents while
  human/UI calls stay unrestricted.

## 0.9.0

### Minor Changes

- a15b55d: Add per-turn multi-image and local context-file inputs, plus authenticated attachment materialization from Conductor Web to the executing daemon.

## 0.8.0

### Minor Changes

- 959dd1d: Add project-configured worker and reviewer task groups, task-group discovery in
  the SDK and `conductor task group`, and a lightweight daemon protocol for
  refreshing the project agent registry.
- fe76139: Add `conductor task create` for creating app tasks with title, prompt, backend,
  project resolution, and optional parent task-card grouping. App tasks now
  require an online compatible daemon, and grouping results are exposed to
  callers so partial success is visible without retrying task creation.

## 0.7.7

### Patch Changes

- 400f3a7: Report a terminal task status when a stop request finds no active process, so a
  task whose Fire already died converges instead of sitting in `killing` forever.

  Drop queued terminal status events before an in-place restart reuses a working
  directory. The durable upstream outbox lives inside that directory, so an
  undelivered `KILLED` from the previous run was flushed on startup and killed the
  task that had just finished resuming.

## 0.7.6

### Patch Changes

- 7bbb412: Add `CONDUCTOR_HOME` support for relocating user-level configuration, logs,
  Fire locks, sessions, update metadata, and AI manager caches while leaving
  project-scoped `.conductor` directories and Fire task markers in place.

  Migrate device authorization to `conductor.conductor-ai.top` while preserving
  compatibility with the legacy official endpoint and self-hosted backends.

## 0.7.5

## 0.7.4

## 0.7.3

## 0.7.2

### Patch Changes

- 80c5255: Canonicalize every GitHub SSH host alias (`github.com`, `github-*`,
  `github.com-*`) to `github.com` when normalizing git remote URLs. GitHub
  identifies a repository solely by its `owner/repo` path, so the same repo cloned
  through different SSH aliases (e.g. `github-dang217` vs `github-duinodu`) now
  merges across daemons by owner/repo instead of being blocked by a hardcoded
  per-alias allowlist. Non-GitHub hosts (gitlab.com, self-hosted, GitHub
  Enterprise) are left untouched so unrelated repos never merge.

## 0.7.1

### Patch Changes

- 3f35925: Canonicalize the `github-duinodu` SSH host alias when normalizing Git remotes.

## 0.7.0

### Minor Changes

- 689fc50: Add scheduled message management APIs and conductor task schedule list/create/delete commands.

## 0.6.1

## 0.6.0

## 0.5.1

## 0.5.0

## 0.4.2

## 0.4.1

## 0.4.0

## 0.3.2

## 0.3.1

### Patch Changes

- 4e8d4e5: Include `CHANGELOG.md` in published npm tarballs.

  The `files` array in each package's `package.json` previously only
  listed the build output (`bin`/`src` for the CLI, `dist` for the
  modules). npm's `files` whitelist replaces the default include set,
  and CHANGELOG is not one of the auto-included files (only
  `package.json`, `README*`, `LICENSE*`, and `main` are unconditional).

  As a result, every release through 0.3.0 published tarballs with no
  CHANGELOG, so a consumer running `npm install` or unpacking the brew
  artifact had no way to see what changed in the version they just
  installed. The repo `cli/CHANGELOG.md` and the GitHub Release body
  remain the canonical source until 0.3.1 ships with this fix.

## 0.3.0

### Minor Changes

- be3b3cb: Project list now merges same-name git projects that share a remote URL across daemons into a single card.

  - `ProjectContext.snapshot()` (SDK) now captures the origin remote URL via `git config --get remote.origin.url` and exposes a `normalizeGitRemoteUrl` helper for callers that need their own equality comparison.
  - The daemon's `validate_project_path` response carries a new `git_remote_url` field. Old daemons that don't send it stay forward-compatible — the web server treats missing values as "unmergeable" so projects from those daemons render standalone until they're refreshed.
  - New web API surface:
    - `PATCH /api/projects { mergeOptOut: true }` opts a project out of auto-grouping (manual split for accidental name collisions).
    - `PATCH /api/projects { refresh: true }` re-runs the daemon validation handshake and back-fills `git_remote_url` for projects created before this feature.
    - `GET /api/issues?project_ids=a,b` fetches issues from multiple projects in one call; responses include `daemonHost` + `projectName` for cross-daemon attribution.
  - Schema: two new optional columns on `projects`: `git_remote_url` (nullable string) and `merge_opt_out` (boolean, default false). Run `pnpm -C web db:push` before upgrading.

### Other Changes (retroactively documented)

The following changes shipped in `@love-moon/conductor-sdk@0.3.0` but
were merged without a `changeset` entry. See
`claw/lessons/arch_release-packages-pnpm-changesets-20260512.md` for
why this happened and the rule that every PR touching `modules/**`
must run `npm run changeset`.

- SDK helpers and types behind the new CLI `conductor project|issue|task`
  entity commands (RFC 0025). Programs that already depended on SDK
  project/issue/task surfaces gain a few stable convenience entry
  points; callers using only the public client API see no change.
  (`2e10756`)
- Reconnect: the SDK client survives the daemon-side websocket
  late-send-after-disconnect crash path (companion fix to the daemon
  change in `@love-moon/conductor-cli@0.3.0`). (`a3532cc`)
- Reconnect: stale `taskAttach` calls from a previously-bound fire
  process no longer establish ghost bindings. (`dc73be9`)
