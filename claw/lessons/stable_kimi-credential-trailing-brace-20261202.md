# Kimi quota: "credential not readable: Unexpected non-whitespace character after JSON"

## Symptom
On macmini, Kimi quota showed
`kimi credential not readable: Unexpected non-whitespace character after JSON at position 1502`.

## Root cause
`~/.kimi/credentials/kimi-code.json` was 1503 bytes: a valid 1502-byte JSON
object followed by one extra `}`. The file used Python `json.dumps` spacing and
a float `expires_at`, so kimi-cli (1.12.0) wrote it, not conductor (conductor
writes compact JSON via tmp + rename). kimi-cli saves tokens with
`path.write_text(...)`, which is not atomic. When two kimi processes refresh at
the same time, both truncate the file and then both write from offset 0. If the
second write is one byte shorter (for example `expires_at` has one fewer
fractional digit), the last `}` of the first write stays at the end.
`JSON.parse` rejects that, and so does kimi-cli's own `json.loads`.

## Fix
`getKimiQuota` (`modules/ai-sdk/src/manager/quota/kimi.ts`): if `JSON.parse`
fails, parse the longest leading `{...}` prefix. If that object has an
`access_token`, rewrite the file atomically (`persistCredential`) so kimi-cli
works again too. Test: `test/manager/quota-kimi-refresh.test.ts`.
The macmini file was backed up (`kimi-code.json.bak-20261202`, now stale
because the refresh rotated the token) and repaired by running the fixed code.

## How to avoid next time
- Credential files shared with third-party CLIs can be corrupted by their
  writers. Parse them leniently and repair them atomically. Do not treat
  trailing garbage as "not logged in".
- When a JSON error gives a byte position, compare it with the file size first.
  A position of file size − 1 means a stray tail from a racing writer.
