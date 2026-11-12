# web-kimi task stuck at "init" when Kimi asks a question (2026-11-12)

## Symptom
Task `f59f0fc1` (web-kimi, "hi, 今天什么天气？") showed session ready, then no reply. After 5 min it failed with
`Response deadline exceeded; provider completion was not confirmed` and the conversation was flagged for review.

## Root cause
Kimi's default mode is now Agent (`ok-computer`, model `k3-agent`). Its requests enable `TOOL_TYPE_ASK_USER`, and for
underspecified prompts the model sometimes (about 1 in 3 for this prompt) calls `ask_user`. The page shows a choice card in place of the
composer. On the wire, `ChatService/Chat` sends the `ask_user` tool block followed by `interaction: INTERACTION_TYPE_INTERRUPT`,
then **holds the stream open** until it is answered or auto-skipped at `expireTime` (~2 min). It then ends with
`MESSAGE_STATUS_TRUNCATED` + `done` and no text. The answer goes out through `ReplyInteraction`/`ProcessAskUserResult`, and the
real reply streams on **`ChatService/ContinueChat`**.
The runtime only treated `done`+text as completion, and its Kimi `streamPath` matched only `ChatService/Chat`. So the turn
could never complete, not even after the auto-skip.

## Fix (modules/chat-web)
- `stream-decoder.ts`: track Kimi tool blocks. On an `ask_user` interrupt, complete the turn with the question and numbered options.
- `sites.ts`: Kimi `streamPath` also matches `ContinueChat`. A new `askUser` selector set covers the card, options, Other input and Send.
- `worker.ts`: an open ask card counts as ready. The next message answers it: a bare option number clicks that option,
  anything else fills "Other", then Send.
- Verified against real kimi.com (headed): question returned in ~30s; answering "上海浦东" or "2" returned the weather.

## Avoid next time
- Web chat products add agentic/interactive features without notice. When a turn stalls at `submitting` with no deltas,
  screenshot the real window first (`screencapture -l <windowid>`); here the window title alone showed the chat existed.
- Capture every stream the page opens after submit, not just the first endpoint. Continuations can move to a sibling RPC.
- Known open issue: under heavy concurrent use of one Kimi account (`PROVIDER_CONCURRENCY_LIMIT`), Kimi sometimes renders
  the home page with the sidebar collapsed. The `authenticated` marker (sidebar user menu) is then hidden and new chats
  fail `PAGE_NOT_READY`. Not reproduced standalone yet.
