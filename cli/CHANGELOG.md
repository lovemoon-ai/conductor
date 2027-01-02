# @love-moon/conductor-cli

## 0.18.6

### Patch Changes

- 47eabdd: Stop killing `agy`, `claude`, `codex` and `kimi` turns that are quiet because a tool is still running: a turn now times out only when it is silent and no tool is pending. `agy` and Kimi Code, which hold back output while they wait, are checked through their own session logs, and replies `agy` holds back are delivered right away. `codex exec` turns no longer have a fixed 12-minute limit.
- Updated dependencies [47eabdd]
  - @love-moon/ai-sdk@0.18.6
  - @love-moon/conductor-sdk@0.18.6

## 0.18.5

### Patch Changes

- 968f9c7: Support image input on the Antigravity CLI (`agy`) backend instead of failing the turn with "agy does not support image input".
- 39144fa: `conductor task create --cwd <dir>` sets the initial working directory on the daemon for Default project tasks, matching the new "Initial path" field in the web Create Task dialog.
- Updated dependencies [968f9c7]
  - @love-moon/ai-sdk@0.18.5
  - @love-moon/conductor-sdk@0.18.5

## 0.18.4

### Patch Changes

- 2a115cc: Add the Antigravity CLI (`agy`) AI backend: sessions, resume, quota reporting and install support in the AI manager, selectable as `--backend agy` in `conductor fire` and the daemon.
- 538295f: `conductor task create --global-backend <backend>@<host>` now accepts `--daemon-host`: in the Default project it names the daemon the AI works on over `conductor remote`, matching the web Create Task dialog.
- Updated dependencies [2a115cc]
  - @love-moon/ai-sdk@0.18.4
  - @love-moon/conductor-sdk@0.18.4

## 0.18.3

### Patch Changes

- Updated dependencies [816c3f2]
- Updated dependencies [b8de7ec]
  - @love-moon/ai-sdk@0.18.3
  - @love-moon/conductor-sdk@0.18.3

## 0.18.2

### Patch Changes

- 8ce3491: Fix `conductor task list --all-projects` (and SDK `listTasks()` without a project) failing with `429 task_list_rate_limited` when run more than once a minute: these reads now name their all-projects intent, so only the legacy daemon recovery call stays rate-limited.
- 4c0423e: Reduce reconnect reconciliation bandwidth with daemon-scoped lightweight task queries, trailing request coalescing, and automatic retries.
- Updated dependencies [8ce3491]
  - @love-moon/conductor-sdk@0.18.2
  - @love-moon/ai-sdk@0.18.2

## 0.18.1

### Patch Changes

- @love-moon/conductor-sdk@0.18.1
- @love-moon/ai-sdk@0.18.1

## 0.18.0

### Minor Changes

- 72324fd: Add a local multi-chat runtime with isolated Chromium workers, persistent profiles,
  per-account concurrency, resumable events, request deduplication, and SDK/CLI access.
  Add experimental Kimi and Claude webpage adapters and optional AI SDK socket transport.

  Support Kimi Connect JSON envelopes and DeepSeek XHR SSE patches, with verified
  parallel real-account text chats, independent cancellation, and restart recovery.

  Add DeepSeek --deepthink / --no-deepthink controls and SDK options with persisted
  chat defaults, per-turn overrides, verified UI state, and runtime capability checks.

  Connect Conductor web-kimi and web-deepseek to managed isolated Chromium workers
  by default. Add conductor chat-web login, account credential bootstrap, automatic
  daemon startup and idle shutdown, stable cross-process resume IDs, and browser
  release when tasks close. Preserve the shared-profile queue for other providers.
  Retain cancelled conversation URLs and report confirmed stops as interruptions.

### Patch Changes

- 31b61ea: Bound closed-chat and terminal-turn retention, reclaim browser profiles and orphan
  directories, and keep streaming deltas in memory between durable checkpoints.
  Defer saturated or busy chat startup to the turn queue, validate authentication at
  allocation, and expire queued prompts before crash recovery or delayed submission.
  Keep Gemini on its legacy transport with global runtime sockets and consume the
  Conductor wrapper separator before forwarding a packaged CLI command.
- 924f51c: Time out stalled WebSocket handshakes so a fire can no longer wedge forever
  mid-reconnect, and let an in-place restart replace a task's tmux fire that the
  server sees as disconnected instead of refusing with "task already active".
- Updated dependencies [bdbda18]
- Updated dependencies [063b97c]
- Updated dependencies [31b61ea]
- Updated dependencies [924f51c]
- Updated dependencies [72324fd]
  - @love-moon/ai-sdk@0.18.0
  - @love-moon/conductor-sdk@0.18.0

## 0.17.2

### Patch Changes

- 0a9488e: Add Kimi website text conversations with persistent login, multi-turn context,
  reply progress, new chats and browser diagnostics. Expose the provider through
  ai-sdk's chat-web backend and the web-kimi Conductor configuration alias.

  Explicit unknown chat-web providers now fail with a clear error instead of
  silently opening ChatGPT. The existing kimi CLI backend is unchanged.

- b16c1ae: Allow a shared daemon to run the AI side of a Global AI Backend task while code
  stays on one of the user's own daemons. Advertise
  `shared_ai_global_backend_v1` and forward the task id on remote exec, file, and
  MCP requests so the backend can authorize only that task's remote binding.

  Keep remote grants tied to active tasks: shared credentials cannot mint remote
  bindings, renew them through restarts or persistent rounds, or reactivate ended
  tasks through status updates. Check shared AI compatibility when restarting or
  starting later rounds of an existing remote task too.

- Updated dependencies [b124565]
- Updated dependencies [0a9488e]
  - @love-moon/ai-sdk@0.17.2
  - @love-moon/conductor-sdk@0.17.2

## 0.17.1

### Patch Changes

- 7e92c0f: When a task's model quota runs out ("You've hit your session limit · resets
  1:20am"), fire no longer stops there. It reads the reset time, schedules a
  one-off Conductor scheduled message to continue a minute or few after the
  reset, and posts a single notice. Messages that arrive while waiting are queued
  and handed to the resume turn together instead of each failing with another
  "处理失败". The resume shows up in the task's scheduled-message list, where it
  can be canceled. This also covers a quota hit while Claude works on its own
  between user turns: ai-sdk now reports such a background turn that ends in an
  error result (or a process exit after it) as a failed turn.
- Updated dependencies [7e92c0f]
  - @love-moon/ai-sdk@0.17.1
  - @love-moon/conductor-sdk@0.17.1

## 0.17.0

### Minor Changes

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

### Patch Changes

- 79ca552: Claude no longer switches to `acceptEdits` mode when the daemon runs as root.
  That fallback looked like it worked, but in a headless task it silently refused
  every shell command (ssh, rsync, ...) and every read outside the project. Claude
  now keeps `bypassPermissions` everywhere. As root without `IS_SANDBOX=1`, the
  chat shows a warning right after "session started" telling you to add
  `envs: { IS_SANDBOX: "1" }` to the conductor config (or run the daemon as a
  regular user). Terminal tasks print the same hint. An `IS_SANDBOX` set in config
  `envs` now also reaches terminal (PTY) claude tasks. `conductor config` always
  writes `--dangerously-skip-permissions` for claude.
- c0c1489: `conductor task speak <text> [-o FILE|-]` saves Doubao text-to-speech as an
  .mp3 — the same voice the web chat's new voice-conversation mode reads replies with.
- 39ee057: `conductor update` and the daemon updater compile node-pty against the headers
  the running Node ships, instead of downloading them from nodejs.org, so an
  update no longer needs that host to be reachable. `conductor update` also stops
  an npm install that has not finished after 15 minutes instead of waiting on a
  stalled registry connection forever.
- b09b28a: Remove `conductor task create --remote-worktree <host>`; passing it now fails
  with a pointer to the replacement. Running the AI on one daemon while the code
  lives on another is done only through a global AI backend:
  `--global-backend <backend>@<host>` (add `--worktree` for a worktree on the
  code's daemon). Note the host changes meaning: `--remote-worktree` named the
  daemon holding the code, `--global-backend` names the daemon running the AI, so
  create the task in the project on the code's daemon. The server refuses a caller-supplied
  `launch_config.remoteWorktree`.

  `conductor task create --global-backend` now takes `<backend>@<host>`, the same
  form as `conductor issue start` and the web UI. The older `<host>:<backend>` is
  still accepted.

- 68fe7b9: Add `conductor task preview <id> <path>`: open a temporary link to a file on the
  task's daemon (HTML with its CSS/JS/images, Markdown, images, video), the same
  preview the chat opens when you click a file link in an AI reply or shows in
  place for `![](picture.png)` / `![](recording.mp4)`. The link expires after
  5 idle minutes (30 minutes at most) and only reaches the file's own directory.

  The daemon advertises a new `remote_file_preview` capability; previews need a
  daemon of this version or later. `conductor config` now writes
  `remote_file: true` explicitly into a new config file (the default was already
  on; set it to `false` to decline file transfers and previews).

- Updated dependencies [d088b31]
- Updated dependencies [79ca552]
- Updated dependencies [ccbfeeb]
- Updated dependencies [88e1ae0]
  - @love-moon/ai-sdk@0.17.0
  - @love-moon/conductor-sdk@0.17.0

## 0.16.0

### Minor Changes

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

- 7c45a56: `conductor issue start` can pick the AI for the task it spawns: `--backend <b>`,
  or `--global-backend <backend>@<host>` to run the AI on one of your global AI
  backends while the code stays on the project's daemon (same as the web "Move
  Issue To Doing" dialog). The SDK's `updateIssue` forwards `globalBackend`.

  Requires a Conductor web server that ships issue global backends (the same
  release): deploy the web server before publishing the CLI/SDK. An older server
  ignores `--global-backend` and starts a plain task on the project's daemon; the
  CLI then prints a warning instead of failing silently.

### Patch Changes

- 5c81d06: Claude turns that wait on background subagents now report their full token
  usage. Such a turn emits one result per segment and the task card used to show
  only the last segment; it now sums the result's `modelUsage`, which covers
  every segment, every subagent and small side calls. `conductor serve-ai`'s
  `prompt_tokens` / `completion_tokens` come from the same usage, so they now
  include those too. A turn cut off after an earlier segment keeps that
  segment's usage.
- b69d665: Codex turns that spawn sub-agents now include the sub-agents' tokens in the
  turn usage. Their `thread/tokenUsage/updated` notifications carry the
  sub-agent's own thread id and were dropped with its other events. A
  sub-agent's replayed total is not counted, and whatever it spends after the
  parent turn ends goes to the next turn.
- 1423475: `conductor task persistent` takes `--auto-end-round` / `--no-auto-end-round`. Persistent
  tasks now end the current round automatically (asking the AI for its summary, like
  End round) after an hour without a reply; on by default.
- Updated dependencies [5c81d06]
- Updated dependencies [0495b79]
- Updated dependencies [b69d665]
- Updated dependencies [b68fadf]
- Updated dependencies [7c45a56]
  - @love-moon/ai-sdk@0.16.0
  - @love-moon/conductor-sdk@0.16.0

## 0.15.2

### Patch Changes

- 887d919: "New task from this" on a different daemon now keeps working on the source
  task's files: the new task's AI runs on the chosen daemon and reaches the
  source directory (or the same worktree) through the remote MCP tools, with the
  remote operating protocol in its first prompt. Moving it back to the daemon
  that holds the files makes it an ordinary local task again. Falls back to the
  previous behaviour when the source daemon is offline or either CLI is too old.
  - @love-moon/conductor-sdk@0.15.2
  - @love-moon/ai-sdk@0.15.2

## 0.15.1

### Patch Changes

- 8b0e76b: Global AI backend tasks can now work directly in a project directory that is not
  a git repository (the web app no longer rejects it); git-only steps and the
  "New worktree" round option are hidden for such projects.
  - @love-moon/conductor-sdk@0.15.1
  - @love-moon/ai-sdk@0.15.1

## 0.15.0

### Minor Changes

- b61c881: Global AI backend tasks (RFC 0041) that work directly in another daemon's
  project directory (`launch_config.remoteWorkspace`) now get the same
  `conductor remote mcp` tools as remote-worktree tasks, bound to that
  repository and starting in the project directory.

  The daemon advertises `global_backend_v1` so the web app only offers a daemon
  as a global AI backend when its CLI can drive another daemon.

- cc1e290: New Terminal and Resume Session previews in the create-task dialog.

  - `@love-moon/ai-sdk`: `listSessions` (claude, codex) returns `preview` with
    the first user message, the assistant reply to it, and the session's last
    message.
  - The daemon passes the preview to `list_backend_sessions` as
    `first_user_message`, `first_reply`, `last_message` and `last_message_role`.
  - A PTY task with no project path now starts its shell in `$HOME`. The
    terminal log stays in the dated workspace directory.

- 55b65db: `conductor remote mcp`: structured tools for a task whose worktree lives on
  another daemon (RFC 0040).

  - New `conductor remote mcp --host <daemon> --root <dir> [--cwd <dir>]`, a
    stdio MCP server with `remote_read`, `remote_edit`, `remote_write`,
    `remote_grep`, `remote_glob` and `remote_bash`, bound to that directory.
  - For a `launch_config.remoteWorktree` task the daemon passes the binding to
    fire (`CONDUCTOR_REMOTE_WORKTREE`), and fire attaches the server to Claude
    (`mcpServers`) and Codex (`-c mcp_servers.*`). The agent token is forwarded
    by env only, never on argv.
  - `@love-moon/ai-sdk`: the Codex app-server session accepts `configOverrides`,
    passed to the app-server as `-c key=value`.

### Patch Changes

- Updated dependencies [cc1e290]
- Updated dependencies [55b65db]
  - @love-moon/ai-sdk@0.15.0
  - @love-moon/conductor-sdk@0.15.0

## 0.14.0

### Minor Changes

- e168077: Support `/clear` in task chats. Fire detects a bare `/clear` message (like
  `/compact`) and drops the AI's context instead of sending the text to the model.
  Sessions advertise `capabilities.clear` and implement the new optional
  `runClear()` on top of each backend's own native reset, so the backend process,
  browser or RPC connection stays up:

  - claude: native `/clear` slash command (the SDK's `conversation_reset` reports
    the new conversation id)
  - codex app-server: `thread/start` on the live transport
  - codex exec: drops the replayed history, which is the whole context for a
    stateless CLI
  - copilot: `createSession()` on the same client; the old conversation is
    detached, not deleted
  - kimi wire and legacy print: the CLI's built-in `/clear` (prompt mode opts out)
  - opencode: `session.create` on the same `opencode serve`
  - dsh: rotates onto a fresh wire session id and keeps the runtime subprocess
  - chat-web: `newChat()` in the same browser and profile

  Backends without the capability (external providers) fall back to closing the
  session and continuing on a brand-new one. Either way the task's chat history is
  kept and the task is rebound to the session the backend ends up on, so a later
  restart resumes the cleared conversation rather than the old one. The codex
  fresh-session bootstrap lock now covers that fallback too, and the kimi wire
  transport drops configured `--continue`/`--resume`/`--session` flags (like kimi
  print already did) so they cannot reattach a cleared session to the old
  conversation. Two caveats: the configured `pre_prompt` is not re-sent to the
  cleared session, and a chat-web task running with
  `CONDUCTOR_AI_SDK_DISABLE_WORKER=1` can only clear natively — its fallback would
  hit the browser profile lock, because in that mode the lock owner is fire itself.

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

### Patch Changes

- b06e80e: Fix new tasks never answering when their first message starts with "-" (a
  markdown list, `--model ...`, `-i ...`). The daemon passed the message to Fire
  as `--prefill <message>`, and Fire's argument parser read the leading dash as a
  new flag and dropped the message. It is now passed as `--prefill=<message>`.
- 4141981: `conductor remote exec` now retries a POST lost to a network error or 5xx
  without running the command twice. The CLI sends a `runId`, and an upgraded
  daemon (capability `remote_exec_run_id`) returns the existing run for a repeated
  id. Before retrying, the CLI asks the server whether the daemon dedupes. Old
  servers and daemons keep the 429-only retry.
- b06e80e: "New task from this" can start the new task with a first message you write
  yourself. When one is set, the daemon sends it to the successor AI instead of
  the default prompt that loads the source task's conversation as background. The
  daemon advertises this as the `restart_first_message` capability; for older
  daemons the dialog locks the field (the new task still starts with the default
  background) and the server rejects a custom first message.
- Updated dependencies [e168077]
- Updated dependencies [d4f6fb9]
- Updated dependencies [12a829c]
  - @love-moon/ai-sdk@0.14.0
  - @love-moon/conductor-sdk@0.14.0

## 0.13.3

### Patch Changes

- 9858ad5: Fix Update daemon deleting the running install when the upgrade failed. Any
  failed `npm install -g` (a timeout on a slow registry, a node-gyp error) used to
  trigger an uninstall plus `rm -rf` of the global package before one retry. When
  the retry also failed, the daemon kept running with its files gone and every new
  task died at Fire launch with `MODULE_NOT_FOUND`. The clear-and-retry now only
  runs on `ENOTEMPTY`, and it moves the old install aside and restores it if the
  retry fails.
- Updated dependencies [0859251]
- Updated dependencies [c1b66d1]
- Updated dependencies [f6dbd6b]
  - @love-moon/ai-sdk@0.13.3
  - @love-moon/conductor-sdk@0.13.3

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
- 8c2833d: Support `/compact [focus instructions]` in task chats. Fire detects the command
  per message (like `/goal`), runs the backend's native context compaction
  instead of sending the text to the model, and posts one confirmation with the
  token savings. Sessions advertise `capabilities.compact` and implement the new
  optional `runCompact()`: claude (native `/compact`), codex app-server
  (`thread/compact/start`), copilot (`session.history.compact`), kimi wire and
  legacy print (built-in `/compact`), opencode (`session.summarize`) and dsh
  (summary turn, then a fresh session seeded with the summary). Backends without
  the capability (chat-web, codex exec, Kimi Code prompt mode) reply with a
  not-supported notice. Opencode compaction summaries no longer surface as chat
  replies, and dsh clears its "compacting context" status when automatic
  compaction ends.
- c3a55b8: Fix tmux-mode Fire launches that failed before Fire started. The daemon now
  drops an inherited `TMUX`/`TMUX_PANE` at startup, so a daemon launched from
  another user's tmux pane (e.g. `su` from root's session) no longer aims every
  tmux call at that user's socket and fails with `error connecting to
/tmp/tmux-0/default (Permission denied)`. A launch whose tmux argv would exceed
  tmux's 16KB command limit (`command too long`), such as a persistent-round
  prompt with a long summary, now runs through a self-deleting 0600 launch script
  instead of `bash -c <command>`.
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
- Updated dependencies [6547b2c]
- Updated dependencies [8c2833d]
- Updated dependencies [8e3a4c3]
- Updated dependencies [6989999]
  - @love-moon/conductor-sdk@0.13.2
  - @love-moon/ai-sdk@0.13.2

## 0.13.1

### Patch Changes

- 3948125: Support persistent task rounds (RFC 0039). A `create_task` carrying
  `replace_existing_fire: true` releases the task's previous fire before starting
  the new round instead of ignoring it as a duplicate: tmux sessions are probed
  (and killed if still alive), child processes are stopped and awaited, the old
  fire's terminal status is suppressed, and its undelivered KILLED/COMPLETED
  events are purged from the reused directory. The tmux liveness reaper also stops
  reporting a dead session for a task whose new round is still starting. The
  daemon advertises this as the `persistent_round_v1` capability.
  - @love-moon/conductor-sdk@0.13.1
  - @love-moon/ai-sdk@0.13.1

## 0.13.0

### Minor Changes

- 8edbed5: `conductor remote exec` is safer to drive from an agent, and gains a `wait` verb.

  - New `conductor remote wait -t <daemon> <runId>` re-attaches to a command that
    `exec` left running past its `--timeout`, polling and reporting it exactly as
    `exec` would have. `exec` now prints that command in its "still running" hint
    instead of a raw API path.
  - `exec` retries the initial request on `429 too many concurrent remote exec
requests` with backoff (up to ~15 s), so a burst of parallel short commands no
    longer fails outright. Other errors are still not retried: a 5xx may already
    have started the command.
  - `exec` and `wait` handle SIGINT/SIGTERM: the run id is printed before exiting,
    and with `--kill-on-timeout` the remote command is cancelled as well. Before,
    a tool timeout that killed the CLI silently orphaned the remote process.

### Patch Changes

- Updated dependencies [80ab13e]
  - @love-moon/conductor-sdk@0.13.0
  - @love-moon/ai-sdk@0.13.0

## 0.12.0

### Minor Changes

- b749180: Add `conductor remote cp` for copying a single file to or from another daemon's
  host, and fold the existing `remote-exec` command into a `conductor remote`
  umbrella alongside it.

  - `conductor remote exec ...` replaces `conductor remote-exec ...`. Behaviour is
    unchanged; only the command path moved.
  - `conductor remote cp <src> <dst>` follows scp: exactly one side is written as
    `<daemon>:<path>`, and that decides the direction. Contents are verified end
    to end with SHA-256 and written via a temporary file plus rename, so an
    interrupted copy never truncates an existing file.
  - `conductor remote cp -r` copies a directory, matching scp's destination
    rules. It packs with `tar`, moves the one tarball through the ordinary
    transfer and unpacks on the other side, so permissions and symlinks survive
    and the wire protocol is unchanged. Needs `tar` and `remote_exec` on the
    target; the limit applies to the compressed size.
  - New `remote_file` daemon capability, declinable with `remote_file: false` in
    the config or `CONDUCTOR_REMOTE_FILE=0`, kept separate from `remote_exec` so
    version skew fails with a clean 409 instead of a timeout.
  - Transfers are chunked at 32 MiB with `Content-Range` and resume automatically
    after a network blip, from the server's offset going up and from the local
    partial file coming down. Chunking is also what keeps the server safe at the
    raised limit: no single request is large or long-lived.
  - The per-file limit is now 1 GiB, bounded by a global staged-bytes budget
    (8 GiB), a per-user budget (2 GiB), a free-disk floor, and reservation by
    declared size at creation.
  - Bytes travel over HTTP through the backend rather than the agent WebSocket.
    The socket only carries a small control message. See RFC 0037.

  Deploying this needs the updated `web/nginx_conf`: the file-transfer routes set
  `client_max_body_size` to 64m — a per-chunk cap, not a per-file one — and turn
  off `proxy_request_buffering`.

### Patch Changes

- @love-moon/conductor-sdk@0.12.0
- @love-moon/ai-sdk@0.12.0

## 0.11.2

### Patch Changes

- 938efe7: Fix "New task from this" when the successor runs on a different daemon.

  Picking another daemon in the dialog created the successor row and then killed
  it one second later with `new task failed: Could not resolve resume cwd`. The
  server intentionally drops the source machine's paths for a cross-daemon fork,
  and the target daemon had nothing left to resolve: no launch-config `cwd`, no
  worktree, no local project path (the default project has none, and a project
  bound to another daemon is refused by design), and no source session in its own
  session store.

  Fork modes now fall back to a fresh `<workspace>/<date>/<run>` directory — the
  same fallback `create_task` already uses — so the successor starts like a
  brand-new task on that machine and picks up the conversation through the
  resume-context URL. In-place restarts still fail loudly, because they must reuse
  the original working directory.

  - @love-moon/conductor-sdk@0.11.2
  - @love-moon/ai-sdk@0.11.2

## 0.11.1

### Patch Changes

- cd5e428: Add a built-in "Update daemon" action to the web settings Danger zone.

  This replaces the hand-rolled `update` custom command people were keeping in
  `custom_commands` (upgrade the CLI, then restart the daemon in tmux) with a
  first-class button on any daemon advertising the new `update_daemon` capability.

  The update is designed so that a failure never leaves the machine without a
  daemon:

  - It runs in a **detached** updater process, not inside the daemon, so the
    daemon it replaces can exit without taking the update with it — and a
    crashing update cannot take the daemon down either.
  - Install and verification happen **first**. The running daemon is only stopped
    once the new version is installed, reports the expected version, and passes
    the node-pty native check. Anything failing before that aborts with the old
    daemon still running and still serving tasks.
  - A half-removed global install (the `ENOTEMPTY` case) is uninstalled, its
    package directory removed, and the install retried once.
  - Progress is journaled to `~/.conductor/state/daemon-update.json` (full output
    in `~/.conductor/logs/daemon-update.log`), so the outcome survives the restart
    and the web UI can poll for it across the daemon's reconnect.

  Homebrew installs, non-global installs, and shared guest daemons refuse the
  action up front with the reason shown in the UI.

- 8ad51f3: Adopt the tmux-detached Fire processes a previous daemon left running, instead
  of judging them stale and marking their tasks `killed`.

  With `fire_tmux_mode`, daemon shutdown deliberately leaves Fires alive. But a
  fresh daemon started with an empty `activeTaskProcesses` map, and both stale
  sweeps — `recoverStaleTasks()` on startup and `reconcileAssignedTasks()` on
  websocket reconnect — decided "this task is dead" from that map alone. Every
  survivor of the hand-off was therefore PATCHed to `killed` seconds after the
  new daemon connected, destroying the work the hand-off exists to preserve.
  This regressed three times (2026-07-23, 2026-07-31, 2026-08-31).

  The daemon now hands its Fires over to its successor:

  - Each tmux spawn persists a hand-off record under
    `$CONDUCTOR_HOME/daemon/fire-sessions/`. It carries the fields the liveness
    reaper cannot recompute — most importantly `exitMarkerToken`, a per-spawn
    nonce without which a successor could never read a Fire's exit code.
  - Startup enumerates surviving `conductor-fire-*` sessions and re-registers
    them, so they regain the same watcher a freshly spawned Fire has. Both stale
    sweeps wait for that pass before judging anything, and also adopt in place
    any live session they find without a record.
  - A session that outlived the Fire inside it is detected via its exit marker,
    killed, and reported — adopting it would strand the task at `running`.

  Two failure modes that used to read as "nothing is running" are now handled
  explicitly: `tmux list-sessions` failing (a wedged server, a timeout) is no
  longer indistinguishable from "no sessions", and a `tmux -V` probe that fails
  once at startup no longer makes the daemon blind to tmux for its whole life.
  Neither authorizes a kill any more.

  Also fixed along the way:

  - `stop_task`, `restart_task`, `refresh_session_inplace` and duplicate
    `create_task` gated on a record's child process, which an adopted record does
    not have. Stopping an adopted task reported it killed while leaving the Fire
    running; restarting one could spawn a second Fire into the same worktree.
  - `Recovered N stale task(s) to killed` counted candidates rather than
    successes, so it claimed recovery even after the PATCH returned 409 or 500.
  - Tasks whose spawn is still in flight are no longer eligible for stale kills.

  Behaviour outside `fire_tmux_mode` is unchanged.

  - @love-moon/conductor-sdk@0.11.1
  - @love-moon/ai-sdk@0.11.1

## 0.11.0

### Minor Changes

- c987457: Allow creating a project whose workspace path does not exist yet.

  The daemon now accepts `create_if_missing` on `validate_project_path` and will
  `mkdir -p` the workspace before snapshotting it, advertising the new
  `project_path_create` capability. In the web Create Project dialog a missing
  path no longer dead-ends: it offers "Create this directory and continue", so a
  typo still fails loudly instead of silently creating the wrong folder.
  `conductor project create` gains `--create-workspace` for the same behavior.

- ccf902d: Add daemon sharing so a host can invite other conductor accounts to run tasks on their machine.

  A host daemon can create share invitations from the web settings page. Each invite is scoped to one guest user and carries a `allow_cli_list` whitelist. When the guest accepts, the host daemon spawns an isolated guest daemon with a dedicated workspace and token; the guest sees only their own tasks and cannot access the host's projects or files outside the shared workspace.

  Guest daemons are supervised by the host daemon: if the host restarts, guest configs are regenerated from the backend on the next reconcile; revoking a share stops the guest daemon and removes its workspace.

  This changes the agent-token schema (a new `scope` column is required on the backend) and adds `conductor_guest`, `allow_cli_list`, and `daemon_name` handling to the guest config path.

### Patch Changes

- 30afccc: Make the claude backend usable when conductor runs as root.

  Claude Code refuses `bypassPermissions` / `--dangerously-skip-permissions` under
  root unless `IS_SANDBOX=1` or `CLAUDE_CODE_BUBBLEWRAP` is set, so every claude
  turn died immediately on root installs (docker, CI, bare VPS). Both routes a
  claude command takes are now root-aware, sharing one check
  (`isClaudeRootPermissionRestricted`, which mirrors claude's own gate):

  - The agent-SDK session downgrades the permission mode to `acceptEdits` (auto
    mode) and stops passing `allowDangerouslySkipPermissions`.
  - The daemon's tool-preset PTY path rewrites the configured `allow_cli_list`
    command via `resolveClaudeCommandForRoot`, using the same env the spawned
    child receives, so a per-task `IS_SANDBOX=1` opt-out is honored.
  - `conductor config` no longer writes `--dangerously-skip-permissions` into a
    config generated on a root machine.

  The mode is also configurable now: `claude --permission-mode acceptEdits` in
  `allow_cli_list` is lifted out of the command string. An unrecognized mode still
  falls back to the default instead of failing, but logs a warning at session boot.

  ai-sdk gains three exports: `isClaudeRootPermissionRestricted`,
  `resolveClaudeCommandForRoot`, `resolveClaudePermissionPolicy`.

- a3c41dd: Document every supported key in the config file `conductor config` generates.

  The generated `config.yaml` only ever contained six keys, so nothing told a new
  user that the other fifteen existed. They are now all present as commented-out
  entries carrying their default value and env-var override, grouped into
  Connection / Coding CLIs / Environment / Daemon behaviour / Optional features:

  - `websocket_url`, previously written only when device authorization returned one
  - `pre_prompt`, `custom_commands`, `cdp_user_data_dir`
  - `remote_exec`, `fire_tmux_mode`, `auto_update`, `auto_update_respawn`,
    `update_window`
  - `ai_manager.codex.auth_json`, `serve_ai.{host,port,backend,api_key}`,
    `channels.feishu.*`
  - `envs.no_proxy`, `envs.DEEPSEEK_API_KEY`, `envs.DEEPSEEK_BASE_URL` alongside
    the proxy keys and `AISDK_PROVIDER_PATH` that were already shown

  Three notes correct documentation that would otherwise mislead. The commented
  `websocket_url` example is derived from this install's own `backend_url` (via
  the same rule as `ConductorConfig.resolvedWebsocketUrl`) instead of naming the
  official host, so a self-hosted user who uncomments it is not pointed at
  someone else's server. `daemon_name` is flagged as the one key whose precedence
  is inverted — the config value wins over `CONDUCTOR_DAEMON_NAME`. `log_level`
  is marked as validated on load but not yet consumed by any component.

  Behaviour is unchanged: the same six keys are still written uncommented, and
  the daemon still derives its own WebSocket URL from `backend_url` regardless of
  the `websocket_url` key.

- ccf902d: Refuse `--force` daemon restart when it would take over an unrelated daemon instance.

  Previously `conductor daemon --force` blindly replaced any existing lock, which could kill a daemon belonging to a different conductor home, backend URL, or agent token. The lock now stores an identity fingerprint (home directory, backend URL, agent token prefix, and daemon name) and `--force` only overwrites when the fingerprint matches. A mismatch reports the running daemon's identity and exits with code 7.

  This makes `--force` safe for "restart my own stuck daemon" while preventing accidental cross-instance takeovers.

- 884945c: Keep every task in a multi-agent group in one working directory. Creating a
  task with several agents and `worktree` enabled put the worker in
  `.conductor/worktrees/<branch>/` but pinned each reviewer to the project root,
  so reviewers read the base branch instead of the worker's changes. Reviewers
  now inherit the worker's worktree.

  Reviewers join as reuse-only members: they carry the full worktree identity —
  so archiving one member no longer deletes a directory its siblings are still
  running in — but never run `git worktree add` themselves. The daemon
  additionally serializes worktree preparation per on-disk root, so concurrent
  group members can no longer race on creating the same branch, and treats a
  worktree as ready only once preparation has fully completed rather than as soon
  as `.git` appears.

  Two new optional daemon environment variables:
  `CONDUCTOR_WORKTREE_REUSE_WAIT_TIMEOUT_MS` (default `180000`) and
  `CONDUCTOR_WORKTREE_REUSE_POLL_INTERVAL_MS` (default `250`).

- Updated dependencies [30afccc]
  - @love-moon/ai-sdk@0.11.0
  - @love-moon/conductor-sdk@0.11.0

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

### Patch Changes

- 43c4f87: Fix `conductor fire` and `conductor diagnose` with an explicit `--config-file`
  resolving `agent_token`/`backend_url` from daemon-injected `CONDUCTOR_*` env
  instead of the file. Fire could dial the file's websocket with the inherited
  token and loop on `4002 invalid-token`; diagnose queried the wrong backend and
  404'd. An explicit config file now wins over inherited env, matching the
  daemon's behavior.
- 43c4f87: Fix `conductor update` installing into the wrong npm prefix.
- Updated dependencies [43c4f87]
- Updated dependencies [43c4f87]
  - @love-moon/ai-sdk@0.10.0
  - @love-moon/conductor-sdk@0.10.0

## 0.9.0

### Minor Changes

- 3a499cc: Add `conductor remote-exec` for running a single command on another daemon's
  host, over a new `remote_exec_request`/`remote_exec_response` daemon protocol
  pair gated by a `remote_exec` capability. Supports `--workspace`, `--env`,
  `--timeout` with automatic polling for long commands, `--kill-on-timeout`, and
  ssh-style exit codes. Hosts can decline with `remote_exec: false` in the config.
- a15b55d: Add per-turn multi-image and local context-file inputs, plus authenticated attachment materialization from Conductor Web to the executing daemon.

### Patch Changes

- Updated dependencies [a15b55d]
  - @love-moon/ai-sdk@0.9.0
  - @love-moon/conductor-sdk@0.9.0

## 0.8.0

### Minor Changes

- 959dd1d: Add project-configured worker and reviewer task groups, task-group discovery in
  the SDK and `conductor task group`, and a lightweight daemon protocol for
  refreshing the project agent registry.
- fe76139: Add `conductor task create` for creating app tasks with title, prompt, backend,
  project resolution, and optional parent task-card grouping. App tasks now
  require an online compatible daemon, and grouping results are exposed to
  callers so partial success is visible without retrying task creation.

### Patch Changes

- Updated dependencies [959dd1d]
- Updated dependencies [fe76139]
  - @love-moon/conductor-sdk@0.8.0
  - @love-moon/ai-sdk@0.8.0

## 0.7.7

### Patch Changes

- 400f3a7: Report a terminal task status when a stop request finds no active process, so a
  task whose Fire already died converges instead of sitting in `killing` forever.

  Drop queued terminal status events before an in-place restart reuses a working
  directory. The durable upstream outbox lives inside that directory, so an
  undelivered `KILLED` from the previous run was flushed on startup and killed the
  task that had just finished resuming.

- 67498dc: Report a Fire that dies inside its tmux session instead of leaving the task
  hanging. In tmux mode the daemon's child is the short-lived `tmux new-session`
  client, not the Fire, so an abnormal death (crash, OOM, SIGKILL) went unreported
  and the task sat at `running` until reconcile relabelled it as a user stop. The
  Fire now records its own exit code into its log under a per-launch nonce, and the
  liveness reaper classifies the death from that marker and publishes a terminal
  status with the real cause.
- Updated dependencies [400f3a7]
  - @love-moon/conductor-sdk@0.7.7
  - @love-moon/ai-sdk@0.7.7

## 0.7.6

### Patch Changes

- 7bbb412: Add `CONDUCTOR_HOME` support for relocating user-level configuration, logs,
  Fire locks, sessions, update metadata, and AI manager caches while leaving
  project-scoped `.conductor` directories and Fire task markers in place.

  Migrate device authorization to `conductor.conductor-ai.top` while preserving
  compatibility with the legacy official endpoint and self-hosted backends.

- Updated dependencies [7bbb412]
  - @love-moon/conductor-sdk@0.7.6
  - @love-moon/ai-sdk@0.7.6

## 0.7.5

### Patch Changes

- Updated dependencies [f91a5df]
  - @love-moon/ai-sdk@0.7.5
  - @love-moon/conductor-sdk@0.7.5

## 0.7.4

### Patch Changes

- Updated dependencies [d5eca1c]
- Updated dependencies [d5eca1c]
  - @love-moon/ai-sdk@0.7.4
  - @love-moon/conductor-sdk@0.7.4

## 0.7.3

### Patch Changes

- 689fd07: Normalize daemon backend HTTP URLs and extend the watchdog self-heal budget.
- Updated dependencies [689fd07]
  - @love-moon/ai-sdk@0.7.3
  - @love-moon/conductor-sdk@0.7.3

## 0.7.2

### Patch Changes

- Updated dependencies [80c5255]
  - @love-moon/conductor-sdk@0.7.2
  - @love-moon/ai-sdk@0.7.2

## 0.7.1

### Patch Changes

- Updated dependencies [3f35925]
  - @love-moon/conductor-sdk@0.7.1
  - @love-moon/ai-sdk@0.7.1

## 0.7.0

### Minor Changes

- 689fc50: Add scheduled message management APIs and conductor task schedule list/create/delete commands.

### Patch Changes

- Updated dependencies [689fc50]
  - @love-moon/conductor-sdk@0.7.0
  - @love-moon/ai-sdk@0.7.0

## 0.6.1

### Patch Changes

- Updated dependencies [650fc55]
  - @love-moon/ai-sdk@0.6.1
  - @love-moon/conductor-sdk@0.6.1

## 0.6.0

### Minor Changes

- bcc80b5: Initialize Git submodules automatically when preparing task worktrees.

### Patch Changes

- @love-moon/conductor-sdk@0.6.0
- @love-moon/ai-sdk@0.6.0

## 0.5.1

### Patch Changes

- 39a49fc: fix: reclaim orphaned chat-web browser and cap chat-web task lifetime

  chat-web persists one Chromium profile per provider, guarded by a per-profile
  SingletonLock. A task whose browser was not cleaned up (e.g. the ai-sdk worker
  was SIGKILLed) left an orphaned Chromium holding that lock, so the next task for
  the same provider failed to launch with `Opening in existing browser session`.

  - chat-web now reclaims stale/orphaned profile locks before launching (kills an
    orphan whose owner process is gone, clears dead locks) and refuses with a
    clear `ProfileLockedError` when a genuine live chat still holds the profile.
  - The ai-sdk worker now closes its session (and browser) on SIGTERM/SIGINT and
    bounds the close so it can't hang, preventing browser leaks on shutdown.
  - conductor fire caps a chat-web task's active lifetime (default 24h,
    `CONDUCTOR_CHATWEB_MAX_ACTIVE_MS`) and auto-stops it as
    `KILLED / max_active_duration`; chat history is preserved.

- Updated dependencies [39a49fc]
  - @love-moon/ai-sdk@0.5.1
  - @love-moon/conductor-sdk@0.5.1

## 0.5.0

### Patch Changes

- @love-moon/conductor-sdk@0.5.0
- @love-moon/ai-sdk@0.5.0

## 0.4.2

### Patch Changes

- e8936fb: Upgrade the GitHub Copilot SDK permission protocol so Copilot-backed tasks auto-approve tool calls with current Copilot CLI releases instead of failing with `unexpected user permission response`.
- Updated dependencies [e8936fb]
  - @love-moon/ai-sdk@0.4.2
  - @love-moon/conductor-sdk@0.4.2

## 0.4.1

### Patch Changes

- aada753: Add explicit ChatGPT and Gemini web backend aliases, expose project icon
  configuration in generated CLI settings, and default browser-backed session
  checks to headed mode for reliable authenticated detection.
- Updated dependencies [aada753]
  - @love-moon/ai-sdk@0.4.1
  - @love-moon/conductor-sdk@0.4.1

## 0.4.0

### Minor Changes

- 4ecc359: Publish the chat-web browser runtime and wire it into the CLI and AI SDK for
  ChatGPT and Gemini web sessions, including provider error handling and local
  development installation support.

  Ship app SDK realtime history catch-up and the CLI/AI SDK goal-mode and custom
  command runtime updates included in this release.

### Patch Changes

- d83cb65: Fix pnpm-installed daemon PTY support by allowing the `node-pty` build script during pnpm CLI updates and by failing native dependency repair with a clear error when pnpm has already recorded `node-pty` under ignored builds.
- Updated dependencies [4ecc359]
  - @love-moon/ai-sdk@0.4.0
  - @love-moon/conductor-sdk@0.4.0

## 0.3.2

### Patch Changes

- 8e1d4a8: Prefer the bundled Copilot platform executable before the JS entrypoint so Node
  20 installs do not fail with `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite`.
- Updated dependencies [8e1d4a8]
  - @love-moon/ai-sdk@0.3.2
  - @love-moon/ai-manager@0.3.2
  - @love-moon/conductor-sdk@0.3.2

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

- Updated dependencies [4e8d4e5]
  - @love-moon/conductor-sdk@0.3.1
  - @love-moon/ai-sdk@0.3.1
  - @love-moon/ai-manager@0.3.1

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

- 23ac015: Add `fire_tmux_mode` for the daemon. When enabled (via the `fire_tmux_mode: true`
  key in `~/.conductor/config.yaml` or the `CONDUCTOR_FIRE_TMUX_MODE=true`
  environment variable), each Fire process is launched inside a detached
  `tmux new-session -d` so that it runs under the tmux server with no
  parent/child relationship to the daemon. Restarting or terminating the daemon
  no longer affects running Fire processes; explicit `stop_task` requests use
  `tmux kill-session` to terminate the corresponding session.

  If `fire_tmux_mode` is enabled but `tmux` is not installed on PATH, the daemon
  logs a warning at startup and silently falls back to direct spawn instead of
  failing every `create_task` with ENOENT.

  If a tmux session fails to launch (e.g. duplicate session name, tmux server
  crashed), the daemon now reports a terminal status to the backend instead of
  leaving the task stuck on RUNNING.

  Session names embed a per-spawn uniqueness suffix
  (`conductor-fire-<taskId>-<base36-time><rand>`) so a re-spawn of the same task
  id while a prior session is still alive does not collide. The daemon also runs
  a periodic best-effort liveness reaper (default every 30s; override via
  `config.TMUX_LIVENESS_POLL_MS`) that walks tmux-mode entries in
  `activeTaskProcesses` and removes any whose session no longer exists, so the
  in-memory map does not accumulate stale entries when Fire exits naturally
  inside its session.

### Other Changes (retroactively documented)

The following changes shipped in `@love-moon/conductor-cli@0.3.0` but were
merged without a `changeset` entry and so didn't make it into the
auto-generated section above. See
`claw/lessons/arch_release-packages-pnpm-changesets-20260512.md` for the
process gap and the rule that every PR touching `cli/**` or `modules/**`
must run `npm run changeset`.

**New CLI commands**

- `cli`: `conductor project|issue|task` entity commands (RFC 0025). Adds
  scriptable CLI access to project/issue/task CRUD against the connected
  daemon. (`2e10756`)
- `cli`: `conductor project` accepts `--daemon-host` to disambiguate
  same-named projects across multiple daemons. (`08eefee`)
- `cli`: `conductor project list` now prints a daemon column. (`552731b`)

**Daemon — Fire tmux mode (companion to `fire_tmux_mode`)**

- Daemon now `tmux send-keys`-friendly: env vars are propagated via
  `tmux -e` flags so the Fire process inherits the spawn environment.
  (`3cd3022`)
- Live Fire output is now visible via `tmux attach` thanks to a `tee`
  inside the session shell. (`f07fbc6`)
- `stop_task` and `cleanup_task_worktree` now reap orphan tmux sessions.
  (`1f7ef28`)
- A killed tmux-mode task reports `KILLED` directly from the daemon
  instead of waiting on Fire to flip the status. (`59c6472`)
- `restart_task` clears stale tmux entries before re-spawning and refuses
  with a clearer error if the session can't be acquired. (`c659663`)

**Daemon stability**

- Fix: reconcile / stale-recovery no longer kills `init` successor tasks
  that haven't received their initial websocket message yet. (`d9258ba`)
- Fix: late websocket send after disconnect no longer crashes daemon
  restart. (`a3532cc`)
- Fix: stale fire task attach is now guarded against double-binding.
  (`dc73be9`)

**Worktree**

- Worktree folders are now named by branch (slugified) rather than by
  the task id, making them human-meaningful inside repos with many
  concurrent tasks. (`ed124b5`)
- The worktree scanner now skips symlinks that are git-tracked, so user
  symlinks inside a worktree don't get treated as candidates. (`5281952`)

**Quota / accounts UI**

- Codex quota snapshots are now restored from the daemon cache on
  refresh, so the daemon page doesn't blank out while a fresh fetch is
  in flight. (`130bd93`)

**Internal refactor (no consumer API change)**

- `modules/ai-sdk`: resume logic has been split into per-provider
  modules under `src/resume/<provider>.js`. The public exports
  (`createAiSession`, `BUILT_IN_BACKENDS`, etc.) are unchanged.
  Source-level only; the published `@love-moon/ai-sdk` version pinned
  in `cli@0.3.0`'s manifest is still `0.2.42`, so consumer behavior is
  identical to before — the refactor will reach npm with the next
  ai-sdk release that includes a `changeset`. (`846f05a`)

### Patch Changes

- Updated dependencies [be3b3cb]
  - @love-moon/conductor-sdk@0.3.0
