# stable: daemon reconnect 误杀任务，悬空 symlink 导致 restart 失败（2026-07-31）

## 结论

涉及任务：

- `6c4df1c9-5da5-4e50-9a6f-ea3b703baa2b`「录制支持音量键控制」
- `2fc582e1-02b8-49ff-b617-5b9a402d765d`「支持上传图片」

这是两个连续缺陷叠加造成的：

1. **任务被 kill**：macmini daemon 曾于 2026-07-31 07:44 左右重启。旧 daemon
   按设计保留了两个任务的 tmux Fire，但新 daemon 没有 adopt 这些会话。10:09
   daemon WebSocket `pong_timeout` 后重连，`reconcileAssignedTasks` 只认
   `activeTaskProcesses`，把仍在 tmux 中正常运行、但不在新进程内存表中的任务当成
   stale task，向后端标记 killed。App 随后给两个 Fire 下发
   `stop_task(stopped_from_app)`，Fire 才真正退出。不是用户主动停止。
2. **无法 restart**：两个 worktree 都留有指向已不存在源文件的 symlink。
   `ensureTaskWorktreeSymlinks` 使用 `existsSync` 判断目标路径是否已存在；
   `existsSync` 会跟随 symlink，对悬空链接返回 false。代码随后再次调用
   `symlinkSync`，因目录项其实仍存在而抛出 `EEXIST`，restart 在启动 Fire 前失败。

诊断类型：`live`。

层级：

- kill：daemon reconnect/reconcile 与 task ownership。
- restart：daemon worktree/symlink 准备执行层。
- 不是消息 outbox、AI backend 或当前主机离线问题。

## 线上诊断快照

两个任务当前都是：

- `status=killed`
- `agent_host=macmini`
- `execution_host=macmini`
- `bound_agent_connected=true`
- `assigned_agent_connected=true`
- 无 pending user message，最近 user outbox 均已 ack
- `diagnosis.code=task_terminal`
- `source=live`

restart 的最新状态摘要已经明确记录异常：

```text
6c4df1c9:
restart failed: EEXIST: file already exists, symlink '../../../../xr/.gradle'
-> '/Users/wangwang/ws/operator/.conductor/worktrees/7b9a60/xr/.gradle'

2fc582e1:
restart failed: EEXIST: file already exists, symlink '../../../../web/.env'
-> '/Users/wangwang/ws/conductor/.conductor/worktrees/92c933/web/.env'
```

## kill 时间线

daemon 全局日志：

```text
2026-07-31 07:44:08  Received SIGINT, shutting down
2026-07-31 07:44:08  leaving tmux-detached Fire task 2fc582e1... running
2026-07-31 07:44:08  leaving tmux-detached Fire task 6c4df1c9... running
2026-07-31 07:44:15  Daemon starting
2026-07-31 07:44:24  Failed to mark stale task 6c4df1c9... killed: HTTP 500
2026-07-31 07:44:29  Failed to mark stale task 2fc582e1... killed: HTTP 409
2026-07-31 07:44:29  Recovered 6 stale task(s) to killed

2026-07-31 10:09:01  daemon-ws disconnected: pong_timeout
2026-07-31 10:09:11  Connected to backend
2026-07-31 10:09:19  Reconciled tasks after reconnect:
                     backendAssigned=10 localActive=6 markedKilled=3
```

两个 Fire 的任务日志：

```text
2026-07-31 10:09:08  2fc582e1 recovering task after reconnect
2026-07-31 10:09:14  2fc582e1 received stop_task (stopped_from_app)
2026-07-31 10:09:14  6c4df1c9 received stop_task (stopped_from_app)
```

两个任务在此前都正常处理完最后一条用户消息，outbox 已 ack，没有执行失败或 pending
消息；因此 10:09 的 terminal transition 来自 daemon reconcile，而不是 AI 进程失败。

## restart 失败验证

两个失败路径当前都确实是悬空链接：

```text
/Users/wangwang/ws/operator/.conductor/worktrees/7b9a60/xr/.gradle
  -> ../../../../xr/.gradle

/Users/wangwang/ws/conductor/.conductor/worktrees/92c933/web/.env
  -> ../../../../web/.env
```

`ls -l` 能看到链接本身，但 `test -e` 对两条路径都返回 false，说明链接目标不存在。
这会稳定复现：

```text
existsSync(linkPath) = false
symlinkSync(source, linkPath) -> EEXIST
```

## 与既有问题的关系

与
`stable_task_836520ca_worktree_dangling_symlink_restart_fail_20260723.md`
是同一组缺陷再次发生：

- 新 daemon 不 adopt 旧 daemon 保留的 tmux Fire，reconcile 会误杀。
- `ensureTaskWorktreeSymlinks` 用 `existsSync` 判断 symlink，无法幂等处理悬空链接。

## 建议修复

1. daemon 启动或 reconnect reconcile 前，扫描并 adopt
   `conductor-fire-<taskId>-*` tmux 会话，再计算 stale task。
2. `ensureTaskWorktreeSymlinks` 使用 `lstat` 判断链接目录项是否存在，用
   `readlink` 校验现有链接是否指向预期源路径；不要用 `existsSync`。
3. `Recovered/Reconciled ... markedKilled` 只统计实际成功的状态更新，避免 HTTP
   500/409 后仍打印已恢复。
4. `stopped_from_app` 应区分用户主动停止和 reconcile 自动回收，避免诊断误导。

## 临时恢复方式

在对应 worktree 中删除上述两条悬空 symlink 后，再发起 restart。删除链接本身不会
删除源目录。

## 本次恢复结果

2026-07-31 16:03～16:04（Asia/Shanghai）已执行短期恢复：

1. 从 Conductor worktree 删除悬空的 `web/.env` symlink。
2. 从 Operator worktree 枚举并删除配置内全部悬空 symlink：
   - `xr/.gradle`
   - `examples/mujuco-arm-so101/.venv`
   - `web/node_modules`
3. 对两个任务调用 `strategy=inplace` restart。

最终验证：

| task | status | execution host | Fire |
|---|---|---|---|
| `6c4df1c9...` | `running` | `conductor-fire-unknown-host-3777` | connected |
| `2fc582e1...` | `running` | `conductor-fire-unknown-host-3135` | connected |

两个任务日志均出现：

- 新 tmux session created
- Attached to 原 task
- Codex app-server initialized
- 原 session thread ready

补充发现：restart 成功后 `task.latest_status_summary` 仍保留上一次
`restart failed: EEXIST ...`，容易让运行中的任务看起来仍然失败。成功 restart
应清空或追加新的成功 status event。

## 为什么 7 月 23 日的修复没有在本次生效

### Symlink 修复已发布，但线上 daemon 没有加载

修复提交为：

```text
ec68a33 fix worktree symlink prep for dangling links and missing sources
```

该提交已经进入 `v0.7.7` 和 `v0.8.0`。当前磁盘上的全局 CLI package 也是
`0.8.0`，源码已经包含：

- 对 source missing 的跳过逻辑；
- 对 destination 使用 `lstat`；
- 对已有 symlink 使用 `readlink` 比对。

但生产 macmini daemon 进程 PID 76699 从
`2026-07-30 23:44:15` 一直运行至本次事故。它启动日志明确显示：

```text
[auto-update] New version available: 0.7.6 -> 0.8.0
```

这说明进程启动时加载的是 `0.7.6`。即使后来全局 package 被升级为 `0.8.0`，
已运行的 Node 进程仍持有启动时加载进内存的旧模块，不会热加载磁盘新代码。
`0.7.6` 的 `ensureTaskWorktreeSymlinks` 正是旧实现：

```text
if (existsSync(linkPath)) { ... }
symlinkSync(source, linkPath)
```

因此本次 restart 仍稳定复现已修复的 EEXIST。

auto-update 机制又有两个激活门槛：

1. `tryAutoUpdate` 在 `hasActiveTasks()` 时直接返回；macmini 长期有任务，难以获得
   安全空窗。
2. 即使安装完成，默认 `CONDUCTOR_AUTO_UPDATE_RESPAWN` 关闭，新版本也要等下一次
   手动 daemon restart 才生效。

所以“package 已发布/已安装”和“daemon 已运行新代码”被错误地当成了同一件事。

### tmux adopt/reconcile 只被记录，没有实现

7 月 23 日事故文档已经把“daemon 重启后不 adopt 旧 tmux Fire”列为背景问题/P2，
但随后进入 release 的提交没有实现启动时 tmux adopt。当前代码仍然只用
`activeTaskProcesses`/`activePtySessions` 作为本地存活集合。

结果是：

1. 旧 daemon 退出时有意保留 tmux Fire；
2. 新 daemon 的内存 map 为空；
3. reconnect reconcile 把不在 map 中的线上 running task 当成 stale；
4. PATCH killed 后 App 再发 `stop_task(stopped_from_app)`，真正杀掉仍活着的 Fire。

这里不是“修复回归”，而是上次只修了 restart 的 symlink 根因，kill 根因没有进入
实现范围。

### 流程层面的根因

1. 发布验收只验证了 package/tag，没有验证长驻 daemon 的 runtime version。
2. 没有“修复发布后必须滚动重启 daemon 并回报 loaded version”的闭环。
3. 自动更新为了避免打断活跃任务默认不 respawn，但没有维护窗口或强制升级告警，
   导致旧进程可以无限期运行。
4. 同一事故中的 P0/P1 symlink 问题被修复，P2 tmux ownership 问题只记录未建成
   可追踪的 release gate。
5. 缺少跨版本 E2E：旧 daemon 保留 tmux Fire → 新 daemon 启动/reconnect →
   task 不应被 kill → 原 worktree 能 restart。
