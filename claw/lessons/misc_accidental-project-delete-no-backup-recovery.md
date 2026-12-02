# misc: 线上误删 Project 级联清空 Task/Issue，无备份下的数据恢复

## 症状
2026-07-28 下午（16:20–18:53 CST），用户在 Web UI 连续删除了多个 Project。
`DELETE /api/projects` 是硬删除：事务内 `task.deleteMany` + `project.delete`，
`Task`/`Issue`/`Message` 等对 `Project` 均为 `onDelete: Cascade`，导致 m1/m2/4090
上 7 个项目的 545+ 个任务、若干 Issue 和全部消息记录一并被删。
生产库是单文件 SQLite（`/opt/conductor/conductor.db`，journal_mode=delete），
当时**没有任何备份机制**（无 cron 备份、无 litestream、无云盘快照）。

## 根因
1. 产品层面：删除 Project 无软删除、无回收站、无二次确认摘要（不提示将级联删除多少任务）。
2. 运维层面：生产 SQLite 从未做备份；出事后唯一的恢复来源只剩数据库文件本身的空闲页。

## 修复（本次恢复路径，供下次参考）
1. **立刻冷备现场**：`cp` 生产库到 `/opt/conductor/recovery/`，防止空闲页被后续写入复用。
2. **定位删除范围**：nginx access log 里有精确的 `DELETE /api/projects?projectId=...`
   记录（时间点 + project_id 全集）。
3. **旁证表重建**：`agent_outbox` 对 tasks 无外键、不受级联影响，保留了每个任务的
   `create_task`（标题/launch_config）、`restart_task`/`refresh_session`（session_id、
   session_file_path）、`task_user_message`（用户消息原文）事件；
   `daily_report_runs.payload_json` 保留了被删项目的准确 name/daemonHost。
4. **空闲页 carving**：服务器 sqlite 3.37 的 `.recover` 无产出；拉到本地用 sqlite 3.51
   `.recover` 得到 `lost_and_found` 4363 行，按 nfield 区分出被删的原始
   messages(7 字段)/issues(14 字段)/tasks(17 字段，旧 schema 列数) 行。
5. 生成幂等 `restore.sql`（messages 用 INSERT OR IGNORE），先在库副本上演练
   （`-bail` 零报错 + `PRAGMA foreign_key_check` 干净），再备份线上库后事务内应用。

最终恢复：7 个项目、545 个 AI 任务（2 条为原始行）、6 个 Issue、4902 条消息
（含 743 条 carved 出的 AI 回复）。任务统一置为 `killed`，
`killed_reason=recovered_after_accidental_project_delete_20260728`。
未恢复：191 个 PTY 终端任务（无意义）、更早删除项目的 1830 条 carved 消息、
大部分 AI 回复（完整会话仍在各 daemon 机器本地 session 文件中，任务行已恢复
session_file_path 可再拉取）。

## 如何避免
1. 已加每日备份：`/opt/conductor/backup-db.sh` + `/etc/cron.d/conductor-db-backup`
   （每天 04:17 `sqlite3 .backup` 到 `/opt/conductor/backups/`，保留 14 天）。
2. 建议产品侧：删除 Project 改为软删除（`hidden_at` 已有类似机制）或加回收站/
   延迟清除；删除确认框展示将被级联删除的任务/Issue 数量。
3. 恢复类操作 SOP：先冷备、再只读排查（nginx log → agent_outbox → daily_report_runs
   → 空闲页 carving），任何写操作前先在副本演练。
