# stable: conductor claude 后端 401(过期 .credentials.json 回退)而直连 claude 正常

日期:2026-08-22 23:08–23:11(macmini)

## 症状

`conductor fire --backend claude -- "1+1="` 返回的"回复"是:

> Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.

同一台机器直接运行 `claude`(homebrew 原生二进制)完全正常。用户视角等同于"claude 后端无 AI 回复",且报错以普通聊天回复形式出现,无任何登录引导。

## 根因

机器上存在两份 Claude 凭据:

- macOS Keychain `Claude Code-credentials`:有效(直连 claude 使用它,自动续期)。
- `~/.claude/.credentials.json`:2026-08-08 就已过期的残留副本,refresh token 也已被 Keychain 线路轮换作废。

conductor 的 claude 后端经 `@anthropic-ai/claude-agent-sdk` 拉起 SDK 自带的
`claude-agent-sdk-darwin-arm64/claude` 二进制。故障时段用户 shell 位于一个**旧 tmux server**
(其安全会话/登录上下文已失效)中,该上下文里 Keychain 密文读取失败,claude 静默回退到过期的
`.credentials.json` → API 返回 401,且 refresh 必然失败。tmux server 在 23:12–23:15 被重建后,
Keychain 恢复可读,同命令即恢复正常(无法再复现)。

判据链:fire 本地日志(cwd 下 `conductor.log`)记录了原始 401;过期文件 mtime 恰好被更新为首次
失败时刻 23:08;Keychain 条目 mdat 在故障前后均未变化且 token 全程有效;现存 tmux 会话全部创建于
23:15 之后。

## 修复

- 将过期残留改名移除:`~/.claude/.credentials.json` → `~/.claude/.credentials.json.stale-expired-20260808`。
  移除后即使 Keychain 再度不可读,claude 会明确要求登录,而非拿死 token 换来迷惑性 401。
- 复验:`conductor fire --backend claude -- "1+1="` 正常回复。

## 如何避免再次发生

1. **凭据源确定化(根治)**:`claude setup-token` 生成长效 token,写入 `~/.conductor/config.yaml`
   的 `envs.CLAUDE_CODE_OAUTH_TOKEN`。环境变量优先级最高,conductor 拉起的 claude 从此不依赖
   Keychain/tmux 安全会话,整类故障消失。
2. **运维判据**:conductor claude 401 但直连 claude 正常 ⇒ 先查 `~/.claude/.credentials.json`
   是否重新出现且 `expiresAt` 已过期;再在同一 shell 里跑
   `security find-generic-password -a $USER -s "Claude Code-credentials" -w | wc -c` 验证 Keychain
   可读;tmux server 早于当前登录会话时 `tmux kill-server` 后重启 daemon。
3. **产品加固(待实现)**:
   - fire 启动 claude 会话前做凭据预检(复用 `modules/ai-sdk/src/manager/quota/claude.ts` 的
     `resolveClaudeCredential`):若解析结果来自 fallback 文件且已过期,直接快速失败并给出可操作
     提示,而不是把 401 当回复转发。
   - 打通 `auth_required` 链路:`ClaudeAgentSdkSession` 已会 emit `auth_required`
     (claude-agent-sdk-session.js:943),但 BridgeRunner/conductor-sdk/web 均无消费方;应让任务进入
     明确的"需要重新登录"状态并在 UI 呈现。
