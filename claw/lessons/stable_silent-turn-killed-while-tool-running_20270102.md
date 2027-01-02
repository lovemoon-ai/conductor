# AI 在等工具时被误判超时（agy / claude / codex / kimi）

- Date: 2027-01-02
- Module: `modules/ai-sdk/src/providers/`
- Surfaced by: 任务 `f0130865-3980-409d-a284-87b8e52ff9c6`，四次超时都在最后一次输出后整 12 分钟

## 症状

agy 用 `schedule` 设定时器或跑长命令后，任务反复报 `处理失败: Antigravity turn timed out`。已写好的回答没有发给用户，定时器也随进程被杀而丢失。

## 根因

只要有后台任务未完成，agy 就不结束这一轮，并按步骤顺序压住 stdout。conductor 只看 stdout 是否静默，静默 12 分钟就杀进程，把"在等待"当成了"已死"。

## 修复

- 静默时每 30 秒读一次 agy 磁盘上的 `transcript_full.jsonl`（步骤编号与 stdout 一致）：有新步骤就算活跃，被压住的回答立即发出，并按步骤编号去重。不用 `transcript.jsonl`，它会截断长回答。
- 有工具未完成时继续等待；没有工具在跑、磁盘记录也没有动静，满 12 分钟才判超时。子进程退出仍会立即结束该轮。
- 一轮内有多条回复时，不再把拼接后的全文重复发一遍。

## 其他后端的同类问题

- claude、codex app-server、kimi wire：静默 12 分钟就超时，不管有没有工具在跑。改为有未完成的工具就继续等。claude 和 codex 收到工具完成等事件时原来不重置计时，一并修正。
- codex exec：原来是从启动算起的 12 分钟硬计时，一直有输出也会被杀。改为按静默时间计算。
- kimi print（新版 Kimi Code）：工具跑完才把 tool_calls 输出到 stdout。静默时改读 `~/.kimi-code/sessions/*/*/agents/main/wire.jsonl`，用 `presence/<pid>-*.json` 找到会话。旧版 `kimi --print`（仅结构化输出会用到）也有同样的缓冲，未处理。

## 如何避免

输出静默不等于进程死亡。判超时前先查进程、未完成的工具和后端自己的落盘记录。
单元测试里的假 CLI 会立即输出工具调用，真实 CLI 不一定，这类改动必须用真实 CLI 验证。
