# Mobile web: picked image never appears in the composer

## Symptom
On an Android phone (Chrome 138, installed PWA) tapping attach → picking a photo
showed nothing: no file chip, no error, nothing uploaded. The same task accepted
images from desktop. Server logs had no attachment POST; instead, 2–25 s after
the picker returned, the app cold-started (`GET /`, `/api/auth/me`, the 1.9 MB
`GET /api/tasks?recover_stale=1` that only a layout mount sends).

## Root cause
`compressImageIfNeeded` (runs before the chip is added for any image > 1 MB)
decoded the photo at full resolution (`createImageBitmap(file)` → ~48 MB for
12 MP) and drew it into an equally large canvas, then re-encoded it up to ~25
times. On a low-memory phone already holding a heavy page this pushed the tab
renderer over its limit; Chrome reloaded the page and the pick was lost.
Desktop has the memory, so it never reproduced there. Small images (< 1 MB)
skip compression, which is why some phone uploads earlier that day worked.

## Fix
On low-memory devices (`navigator.deviceMemory <= 4`, or a coarse-pointer
device when deviceMemory is unavailable, e.g. iOS), read only the image size
(`<img>` naturalWidth/Height, 3 s timeout, else the old full decode) and decode
to a 2048 px long edge via `createImageBitmap`'s `resizeWidth`. This shrinks
the retained bitmap and canvas (~48 MB + 48 MB → ~12 MB + 12 MB for 12 MP) and
usually needs a single WebP encode instead of up to ~25; Chromium may still
decode full size transiently, so this mitigates rather than guarantees. Desktops
keep full resolution so high-res screenshots stay legible. If a phone still
cold-starts after picking, the OS is killing the tab while the picker is open,
and the remaining lever is the page's own memory (e.g. the 1.9 MB task list).

## Avoid next time
- Browser-side media processing must budget memory for low-end phones: never
  decode a camera image at full size when the output is downscaled anyway.
- "Nothing happened" on mobile + a cold start in the access log right after a
  native picker = the tab died; check what runs between the picker returning
  and the state update.
