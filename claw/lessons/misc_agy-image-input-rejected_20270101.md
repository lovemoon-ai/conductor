# agy 后端发图片直接报错：agy does not support image input

- Date: 2027-01-01
- Module: `modules/ai-sdk/src/providers/agy-cli-session.js`, `modules/ai-sdk/src/media-adapters.js`

## 症状

在 agy 后端（如 `gemini-4-neon`）的任务里发送图片，整个 turn 失败：`gemini-4-neon 处理失败: agy does not support image input`。

## 根因

报错来自 ai-sdk 而不是 agy：接入 agy 时 `PROVIDER_MEDIA_CAPABILITIES["agy-cli"]` 写死为 `unsupported`，消息没有发给模型就被拒绝。
agy 1.6.7 的 stream-json 输入确实只接受 `text` block（发 `image` block 会报 `only "text"`），但它的 `read_file` 工具可以按路径读取图片。

## 修复

agy 声明支持图片，并复用 `appendContextFilesToPrompt` 把图片的本地路径写进 prompt，由 agy 自己读取。只发图片、不带文字时使用默认提示语。
已用真实 agy（`gemini-4-neon-high`）验证带文字和纯图片两种情况，均能正确识别图片内容。

## 如何避免

接入新后端时，协议不支持 image block 不等于后端不能看图；先用真实 CLI 验证按路径读取是否可行，再决定是否标记 `unsupported`。
