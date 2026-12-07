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
Read only the image header (`<img>` naturalWidth/Height, 3 s timeout) and
decode straight to a long edge of 2048 px via `createImageBitmap`'s
`resizeWidth`. Peak memory drops ~4×, and the first WebP encode is usually
already under the 1 MB target.

## Avoid next time
- Browser-side media processing must budget memory for low-end phones: never
  decode a camera image at full size when the output is downscaled anyway.
- "Nothing happened" on mobile + a cold start in the access log right after a
  native picker = the tab died; check what runs between the picker returning
  and the state update.
