# Car / Bluetooth media key only sometimes paused or resumed read-aloud

## Symptom
On an Android phone (Edge) connected to a car, the head unit's play/pause
button paused and resumed a message being read aloud only some of the time.
After the message finished, the button did nothing for Conductor.

## Root cause
- Pausing speech also paused the silent `<audio>` element that holds the media
  session. A page with no playing media loses the media focus, so the next
  press could go to another app or nowhere.
- The `play` and `pause` actions were mapped to "resume" and "pause". A head
  unit sends PLAY, PAUSE or PLAY_PAUSE depending on what it believes the state
  is, and the OS maps PLAY_PAUSE from its own view of the session. When either
  view was stale, the press asked for the state we were already in and was a
  no-op.
- Media controls were released when the message ended, so the key had no owner.

## Fix
- `media-controls.ts`: the silent element keeps playing for as long as anyone
  owns the keys. `play` and `pause` both mean "the button was pressed". The
  owner (read-aloud or voice mode) decides what to do from its own state.
- Owners form a stack. A message read aloud during voice mode borrows the key
  and gives it back when it ends.
- Voice mode owns the key while it is on: talk / send / pause / continue, and
  "思考中" while the AI works.

## How to avoid it next time
- With one physical button, never trust which media action arrives; toggle
  from app state.
- Never pause the element that holds the media session while the feature still
  expects key presses.
- Media-key behaviour cannot be exercised headless; test on the target phone
  and head unit before calling it fixed.
