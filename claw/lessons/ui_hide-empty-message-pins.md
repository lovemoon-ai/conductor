# Hide the message pin menu when a chat has no pins

## Symptom
The chat title bar displayed a pin icon even when the current conversation had no pinned messages.

## Root cause
The pin menu always rendered its trigger and offered an empty-state dropdown.

## Fix
Render the menu only when the pin list is nonempty. Unmount its open state when the last pin disappears, so adding a new pin starts with a closed dropdown. Keep loading the pin list in the parent hook and keep the message toolbar’s Pin action available.

## Prevention
Check initial loading, an empty loaded list, the first pin, the last unpin, and re-pinning. Keep existing preview, jump, and Escape tests.
