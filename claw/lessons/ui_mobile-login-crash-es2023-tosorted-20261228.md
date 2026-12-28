# Mobile login page crashes on older browsers (ES2023 `toSorted`)

## Symptom
On some phones, `https://conductor.conductor-ai.top/login` showed only
"Application error: a client-side exception has occurred". No phone input
appeared, so the user couldn't sign in. Desktop and new phone browsers were fine.

## Root cause
`LoginForm.tsx` called `COUNTRY_CODES_RAW.toSorted(...)` at module top level
(added in 785f86c2, the react-doctor cleanup). `Array.prototype.toSorted` is
ES2023 (Chrome/WebView 110+, iOS Safari 16+). Next.js neither transpiles it nor
polyfills it, so on older WebViews (WeChat/QQ/UC in-app browsers, iOS < 16) the
login chunk throws `toSorted is not a function` and the page fails to load.

## Fix
Use `[...arr].sort(...)` / `.sort()` on fresh arrays in client code
(LoginForm, issues store, ProjectDetailsDialog). Server routes keep `toSorted` (Node 22).

## How to avoid next time
- In client bundles, don't use ES2023+ array methods (`toSorted`, `toReversed`,
  `toSpliced`, `with`, `findLast`, `Object.groupBy`) unless they are polyfilled.
- When a lint autofix rewrites `.sort()` to `.toSorted()`, check whether the code ships to browsers.
- Repro: run Playwright with an init script that does `delete Array.prototype.toSorted`.
