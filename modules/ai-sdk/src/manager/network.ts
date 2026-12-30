import { loadEnvConfig, proxyToEnv } from "../shared.js";
import type { NetworkStatus, Tool } from "./types.js";

const ENDPOINTS: Record<Tool, string> = {
  codex: "https://chatgpt.com/",
  claude: "https://api.anthropic.com/v1/messages",
  kimi: "https://api.kimi.com/coding/v1/usages",
  copilot: "https://api.githubcopilot.com/",
  dsh: "https://api.deepseek.com/",
  agy: "https://daily-cloudcode-pa.googleapis.com/",
};

const DEFAULT_TIMEOUT_MS = 5000;

function resolveProxyUrl(endpoint: string, configPath?: string): string {
  const envConfig = loadEnvConfig(configPath) as Record<string, string>;
  const proxyEnv = proxyToEnv(envConfig) as Record<string, string>;
  const merged: Record<string, string | undefined> = {
    ...process.env,
    ...envConfig,
    ...proxyEnv,
  };
  const isHttps = endpoint.toLowerCase().startsWith("https:");
  const candidate = isHttps
    ? merged.HTTPS_PROXY || merged.https_proxy || merged.ALL_PROXY || merged.all_proxy
    : merged.HTTP_PROXY || merged.http_proxy || merged.ALL_PROXY || merged.all_proxy;
  return typeof candidate === "string" && /^https?:\/\//i.test(candidate.trim())
    ? candidate.trim()
    : "";
}

async function createProxyDispatcher(proxyUrl: string): Promise<unknown> {
  if (!proxyUrl) return undefined;
  try {
    // Use dynamic import string so TypeScript does not require `undici` types at compile time.
    const undiciModuleName = "undici";
    const undici = (await import(undiciModuleName)) as {
      ProxyAgent?: new (uri: string) => unknown;
    };
    return typeof undici?.ProxyAgent === "function" ? new undici.ProxyAgent(proxyUrl) : undefined;
  } catch {
    return undefined;
  }
}

export async function checkNetwork(
  tool: Tool,
  opts: { timeoutMs?: number; endpoint?: string; configPath?: string } = {},
): Promise<NetworkStatus> {
  const endpoint = opts.endpoint ?? ENDPOINTS[tool];
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  const start = Date.now();

  try {
    const proxyUrl = resolveProxyUrl(endpoint, opts.configPath);
    const dispatcher = await createProxyDispatcher(proxyUrl);
    const fetchOpts: RequestInit & { dispatcher?: unknown } = {
      method: "HEAD",
      signal: controller.signal,
      ...(dispatcher ? { dispatcher } : {}),
    };
    // Unauthenticated HEAD; we only care whether the host is reachable.
    // api.anthropic.com returns 401/405 on HEAD, which still counts as reachable.
    const res = await fetch(endpoint, fetchOpts);
    const latencyMs = Date.now() - start;
    return {
      reachable: true,
      latencyMs,
      httpStatus: res.status,
      endpoint,
    };
  } catch (err: any) {
    return {
      reachable: false,
      latencyMs: Date.now() - start,
      endpoint,
      error: err?.name === "AbortError" ? "timeout" : err?.message ?? String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkNetworkAll(opts?: {
  timeoutMs?: number;
  configPath?: string;
}): Promise<Record<Tool, NetworkStatus>> {
  const [codex, claude, kimi, copilot, dsh, agy] = await Promise.all([
    checkNetwork("codex", opts),
    checkNetwork("claude", opts),
    checkNetwork("kimi", opts),
    checkNetwork("copilot", opts),
    checkNetwork("dsh", opts),
    checkNetwork("agy", opts),
  ]);
  return { codex, claude, kimi, copilot, dsh, agy };
}
