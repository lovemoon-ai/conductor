# Mobile Edge shows "无法访问此页面 / ERR_FAILED" for conductor.conductor-ai.top

## Symptom
On Android Edge, opening https://conductor.conductor-ai.top/ showed the browser
error page "嗯… 无法访问此页面 … ERR_FAILED". The nginx access log had **no** request
for that navigation; the same phone/IP reached the server for other hosts at the same minute.

## Root cause
`web/public/sw.js` intercepted every GET with `event.respondWith(fetch(event.request))`.
When the underlying network fetch fails for any reason (mobile network hiccup, DNS,
TLS reset), the rejected promise makes Chromium fail the navigation with a generic
`ERR_FAILED`. It hides the real error and skips the browser's own retry/error handling.
Reproduced in Playwright: with the SW in control, going offline gives `ERR_FAILED`.

## Fix
Keep the SW (registration/installability) but never call `respondWith`; the fetch
handler is a no-op, so the browser does all networking itself. Offline now reports
`ERR_INTERNET_DISCONNECTED` and normal navigations are no longer served via the SW.

## How to avoid next time
- A "passthrough" `respondWith(fetch(req))` is not neutral: it changes error semantics.
  If a SW does not add caching/offline value, don't intercept.
- When a page fails but the server never saw the request, suspect the service worker first
  (`fromServiceWorker()`, DevTools → Application → Service workers → "Bypass for network").
