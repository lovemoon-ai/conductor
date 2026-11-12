---
"@love-moon/chat-web": patch
---

Fix web-kimi turns hanging until the deadline when Kimi Agent asks a
clarifying question (`ask_user`): the question and its numbered options are
returned as the reply, and the next message answers the card (an option number
picks it, anything else is sent as "Other"). The `ContinueChat` stream that
carries the follow-up answer is now captured too.
