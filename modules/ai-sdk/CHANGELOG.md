# @love-moon/ai-sdk

## 0.18.6

### Patch Changes

- 47eabdd: Stop killing `agy`, `claude`, `codex` and `kimi` turns that are quiet because a tool is still running: a turn now times out only when it is silent and no tool is pending. `agy` and Kimi Code, which hold back output while they wait, are checked through their own session logs, and replies `agy` holds back are delivered right away. `codex exec` turns no longer have a fixed 12-minute limit.

## 0.18.5

### Patch Changes

- 968f9c7: Support image input on the Antigravity CLI (`agy`) backend instead of failing the turn with "agy does not support image input".

## 0.18.4

### Patch Changes

- 2a115cc: Add the Antigravity CLI (`agy`) AI backend: sessions, resume, quota reporting and install support in the AI manager, selectable as `--backend agy` in `conductor fire` and the daemon.

## 0.18.3

### Patch Changes

- 816c3f2: Fix Claude quota showing `no anthropic-ratelimit-* headers on HTTP 404`: the probe model `claude-sonnet-4-5` was retired. The probe now uses `claude-haiku-4-5` and falls back to the next model on 404.
- b8de7ec: Fix Kimi quota failing with `credential not readable: Unexpected non-whitespace character after JSON`: when kimi-cli's concurrent writes leave a stray tail on `kimi-code.json`, quota now reads the leading object and atomically repairs the file.

## 0.18.2

## 0.18.1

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

- bdbda18: Preserve lightweight conversation identity archives across profile/history GC so
  Conductor can resume the same provider conversation using its existing local ID.
  Archive idle, workerless open chats; persist the completed-turn resume guard; and
  distinguish slow page loading from confirmed authentication failures.

  Upgrading a CLI while an older managed runtime is running can report
  RUNTIME_UPGRADE_REQUIRED when queuedStartup or durableResume support is missing.
  After active chats finish, run `conductor chat-web runtime stop` and retry;
  the next managed session starts the updated runtime. Alternatively, a runtime
  with no active turns or pinned login windows exits after ten minutes without
  requests. The CLI never terminates running chats automatically.

  Profile deletion now starts only after the retention checkpoint commits, and
  closed chats awaiting uncertainty review retain their profiles and turn history.
  Accepted prompts refresh idle activity before collection, keeping their parent
  conversation resident even when a client submits directly after a long idle.

- 063b97c: Show daemon-host inspection and acknowledgement commands on uncertain chat-web
  errors and REVIEW_REQUIRED, including interrupted sends and timeouts. Keep
  acknowledgement explicit: it does not replay a request, and the user sends the
  next message after checking the provider conversation. The web error message
  contains the commands; acknowledgement currently runs through the host CLI.

  Compact streamed event history into full text snapshots instead of failing
  after 2000 events. Sequence numbers remain monotonic across compaction and
  restart; replay cursors may cross gaps and recover through a message_snapshot.
  The one-million-character text limit remains enforced.

  Return CHAT*CLOSED when closing a chat races a headed resume. Strip CONDUCTOR*\*
  identity variables from detached runtime and browser-worker environments while
  preserving browser and proxy configuration.

  Upgrade note: an already-running shared runtime continues executing its old
  code. After active chats finish, run `conductor chat-web runtime stop` and retry
  to launch the updated runtime. Older runtimes lacking required capabilities
  report RUNTIME_UPGRADE_REQUIRED; unused managed runtimes exit after ten minutes
  without requests or pinned login windows. No running chat is stopped
  automatically during upgrade.

- 31b61ea: Bound closed-chat and terminal-turn retention, reclaim browser profiles and orphan
  directories, and keep streaming deltas in memory between durable checkpoints.
  Defer saturated or busy chat startup to the turn queue, validate authentication at
  allocation, and expire queued prompts before crash recovery or delayed submission.
  Keep Gemini on its legacy transport with global runtime sockets and consume the
  Conductor wrapper separator before forwarding a packaged CLI command.

## 0.17.2

### Patch Changes

- b124565: Add QueuedChatSession with a shared local browser broker and a FIFO turn queue
  across processes. Each task retains its own conversation tab; idle tasks no
  longer hold exclusive access to the provider profile. The AI SDK uses queued
  sessions when available and reports waiting positions through working status.

  Cancel pending turns on disconnect, stop/close failed conversation tabs before
  advancing the queue, and release the browser after its last client exits.
  Keep the exclusive ChatSession API available for direct Playwright access.

  Keep logical sessions usable after an active stop, timeout, or provider failure.
  Restore the original provider conversation for the next explicit user operation;
  require explicit clear when safe restoration is unavailable, and never replay a
  failed prompt. Allow clear after a failed first submission. Correct the Windows
  named-pipe address escaping.

- 0a9488e: Add Kimi website text conversations with persistent login, multi-turn context,
  reply progress, new chats and browser diagnostics. Expose the provider through
  ai-sdk's chat-web backend and the web-kimi Conductor configuration alias.

  Explicit unknown chat-web providers now fail with a clear error instead of
  silently opening ChatGPT. The existing kimi CLI backend is unchanged.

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

## 0.17.0

### Patch Changes

- d088b31: Claude tasks keep one Claude process per session, with its input left open
  between turns, instead of starting a new one-shot process for every turn.
  Background subagents now run to completion: before, claude killed them 10
  minutes after the main agent's turn ended, so long multi-agent tasks went quiet
  until the user sent another message. When they finish, Claude's follow-up reply
  is posted to the chat without waiting for a user message. Subagent narration is
  no longer posted as a task reply.
- 79ca552: Claude no longer switches to `acceptEdits` mode when the daemon runs as root.
  That fallback looked like it worked, but in a headless task it silently refused
  every shell command (ssh, rsync, ...) and every read outside the project. Claude
  now keeps `bypassPermissions` everywhere. As root without `IS_SANDBOX=1`, the
  chat shows a warning right after "session started" telling you to add
  `envs: { IS_SANDBOX: "1" }` to the conductor config (or run the daemon as a
  regular user). Terminal tasks print the same hint. An `IS_SANDBOX` set in config
  `envs` now also reaches terminal (PTY) claude tasks. `conductor config` always
  writes `--dangerously-skip-permissions` for claude.
- ccbfeeb: Kimi Code tasks no longer kill background subagents after 12 minutes. `kimi -p`
  stays silent while it waits for a task it launched with `run_in_background`,
  and the session's idle deadline used to treat that silence as a stuck turn and
  terminate kimi together with the task. Once a turn launches a background task,
  the deadline now waits for kimi to exit on its own.

## 0.16.0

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

## 0.15.2

## 0.15.1

## 0.15.0

### Minor Changes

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

- d4f6fb9: Add opt-in Codex reply timing diagnostics to distinguish first-text generation
  from buffering before a complete message is forwarded. Traces contain IDs and
  monotonic durations, never prompt or reply text.

## 0.13.3

### Patch Changes

- 0859251: Show Codex progress notes as soon as Codex finishes writing them. The session
  did not recognize the app-server's `agentMessage` items, so a commentary message
  was held back until the next message started or the turn ended, often minutes
  later during long tool runs.
- c1b66d1: Fix Codex tasks that stopped mid-reply after the agent spawned sub-agents. In
  multi-agent mode the Codex app-server also streams the sub-agent threads, and
  the first sub-agent to finish ended the parent turn. The parent's later
  messages and final answer were dropped, and a sub-agent's report could show up
  as the AI reply. The session now ignores notifications from other threads.
- f6dbd6b: Show completed Codex replies while subsequent tools are still running, and keep replies intact when their final text and completion arrive together.

## 0.13.2

### Patch Changes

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

## 0.13.1

## 0.13.0

## 0.12.0

## 0.11.2

## 0.11.1

## 0.11.0

### Minor Changes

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

## 0.10.0

### Minor Changes

- 43c4f87: Add the `codex-app-server-session` provider, recover Codex oversized threads by
  rolling onto a fresh provider thread with bounded recent history (one retry per
  turn), and trim the dsh quota raw payload.

## 0.9.0

### Minor Changes

- a15b55d: Add per-turn multi-image and local context-file inputs, plus authenticated attachment materialization from Conductor Web to the executing daemon.

## 0.8.0

## 0.7.7

## 0.7.6

### Patch Changes

- 7bbb412: Add `CONDUCTOR_HOME` support for relocating user-level configuration, logs,
  Fire locks, sessions, update metadata, and AI manager caches while leaving
  project-scoped `.conductor` directories and Fire task markers in place.

  Migrate device authorization to `conductor.conductor-ai.top` while preserving
  compatibility with the legacy official endpoint and self-hosted backends.

## 0.7.5

### Patch Changes

- f91a5df: Read Codex weekly quota from the official app-server account rate-limit RPC, ignore model-specific buckets, and invalidate legacy response-header caches.

## 0.7.4

### Patch Changes

- d5eca1c: Adapt Codex quota parsing to the 0.144 weekly-only limit while retaining compatibility with legacy header layouts and cached snapshots.
- d5eca1c: Support Kimi Code CLI prompt sessions, current session storage, and credential locations while retaining legacy Kimi wire compatibility.

## 0.7.3

### Patch Changes

- 689fd07: Accept the current Copilot SDK token option spelling in quota helpers.

## 0.7.2

## 0.7.1

## 0.7.0

## 0.6.1

### Patch Changes

- 650fc55: fix: upgrade @anthropic-ai/claude-agent-sdk and honor `--effort` from `allow_cli_list` commands

  The bundled `cli.js` shipped by `@anthropic-ai/claude-agent-sdk@^0.2.72` was
  based on Claude Code 2.1.72, which predates the `fable` model alias. Users
  configuring `claude --model fable --effort low` in their `allow_cli_list` saw
  runs fail with `There's an issue with the selected model (fable). It may not
exist or you may not have access to it.` even though their system-installed
  `claude` accepted the alias.

  - Bump `@anthropic-ai/claude-agent-sdk` to `^0.3.173`, whose platform-specific
    binary packages ship Claude Code 2.1.173 and recognize the `fable` alias.
  - `ClaudeAgentSdkSession` now lifts `--effort` out of the configured
    `commandLine` when the caller did not pass an explicit `options.effort`, so
    `claude --model fable --effort low` actually propagates the effort level to
    the SDK. Explicit `options.effort` still wins.
  - Add reusable `extractLongFlagFromCommandLine` helper in `shared.js` for other
    providers that need to lift backend-specific flags out of their command
    string.

## 0.6.0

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

## 0.5.0

## 0.4.2

### Patch Changes

- e8936fb: Upgrade the GitHub Copilot SDK permission protocol so Copilot-backed tasks auto-approve tool calls with current Copilot CLI releases instead of failing with `unexpected user permission response`.

## 0.4.1

### Patch Changes

- aada753: Add explicit ChatGPT and Gemini web backend aliases, expose project icon
  configuration in generated CLI settings, and default browser-backed session
  checks to headed mode for reliable authenticated detection.

## 0.4.0

### Minor Changes

- 4ecc359: Publish the chat-web browser runtime and wire it into the CLI and AI SDK for
  ChatGPT and Gemini web sessions, including provider error handling and local
  development installation support.

  Ship app SDK realtime history catch-up and the CLI/AI SDK goal-mode and custom
  command runtime updates included in this release.

## 0.3.2

### Patch Changes

- 8e1d4a8: Prefer the bundled Copilot platform executable before the JS entrypoint so Node
  20 installs do not fail with `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite`.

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
