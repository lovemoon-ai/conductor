# Bounded navigation to pinned chat messages

## Symptom
Jumping to a pin far back in a conversation fetched every intervening page of 50 messages. A pin 10,000 messages back could trigger about 200 sequential requests and render the entire intervening history.

## Root cause
The pin jump reused the live tail’s prepend paginator. Its tests verified a highlight and a mocked page load without checking scroll geometry or request count.

## Fix
Add bounded `around_id` and forward `after_id` reads to the existing messages endpoint. Keep the history window and its cursors separate from the live conversation, with explicit older/newer paging and a return-to-latest action. Add an index on task ID, creation time and message ID. Keep runtime and composer decisions on live messages.

Review also found that pagination anchors were consumed during the loading render, and that history scroll positions could overwrite the live tail’s saved position or re-enable following the live tail. Consume prepend anchors after loading and avoid saving history offsets as live offsets.

## Prevention and validation
Assert bounded query sizes, authorization, timestamp tie-breaking, cursor isolation, stale-request rejection, actual viewport offsets, anchor retention, and return-to-latest behavior. Deploy the message history index migration with the earlier pin field migration before running the updated application.
