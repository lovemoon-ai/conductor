# Car / Bluetooth key starts voice recording but the next press never sends

## Symptom
In voice mode on the car (Android phone, Bluetooth head unit), the play/pause
button started a recording ("listening"), but pressing it again did nothing, so
the message was never sent. Pausing and continuing a spoken reply with the same
button worked.

## Root cause (suspected — not yet confirmed on the car)
The only difference between the working case (reply playing) and the broken
one (recording) is that the mic is open. When a page opens the mic on Android,
Chromium switches audio to communication mode and by default picks the
Bluetooth headset input, i.e. the car's hands-free (HFP / SCO) link. The head
unit then treats the session as a call: its button becomes a call key and no
longer arrives as an AVRCP media key, so the page never sees the press.

## Fix
- `mic-capture.ts`: `avoidBluetooth` picks a non-Bluetooth input (the phone's
  own mic) when a Bluetooth one is listed, so the car stays in media mode.
- `useVoiceConversation.ts`: recordings started by the media key ask for it.
  Recordings started by tapping the screen keep the default mic (a headset
  user tapping the screen still gets the headset mic).
- Same change: a double press while a reply is spoken (second press within
  500 ms of the key pausing it) stops the reply and starts recording.

## How to avoid it next time
- Opening the mic changes Bluetooth routing; anything that relies on media
  keys must be tested with the mic open, not only during playback.
- Media-key behaviour cannot be exercised headless; test on the target phone
  and head unit before calling it fixed. If the press is still lost, the next
  thing to check is whether the silent `<audio>` element gets paused when the
  mic opens (`onpause` fires while recording).
