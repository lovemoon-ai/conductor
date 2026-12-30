// Built-in backends (quota-capable and non-quota built-ins, plus aliases) that
// must not be routed through the external-provider quota path.
const BUILT_IN_BACKENDS = new Set([
  'codex',
  'code',
  'claude',
  'claude-code',
  'kimi',
  'kimi-cli',
  'kimi-code',
  'copilot',
  'dsh',
  'deepseek-harness',
  'agy',
  'antigravity',
  'antigravity-cli',
  'opencode',
  'open-code',
  'open_code',
  'chat-web',
  'chatweb',
  'chat_web',
  'web-chat',
]);

/** The daemon's non-built-in backends, whose quota must be requested explicitly. */
export function externalQuotaBackends(
  backends: string[] | undefined,
  runtimeBackendMap?: Record<string, string>,
): string[] {
  const out = new Set<string>();
  for (const backend of backends ?? []) {
    const normalized = backend.trim().toLowerCase();
    if (!normalized) continue;
    const runtimeBackend = runtimeBackendMap?.[backend] ?? runtimeBackendMap?.[normalized];
    const normalizedRuntime = String(runtimeBackend || '').trim().toLowerCase();
    if (BUILT_IN_BACKENDS.has(normalized) || (normalizedRuntime && BUILT_IN_BACKENDS.has(normalizedRuntime))) {
      continue;
    }
    out.add(normalized);
  }
  return [...out];
}
