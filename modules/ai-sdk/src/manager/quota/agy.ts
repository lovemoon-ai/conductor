import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadAllowCliList, loadEnvConfig, parseCommandParts, proxyToEnv, sanitizeForLog } from "../../shared.js";
import { resolveDefaultConductorConfig } from "../paths.js";
import type { AgyQuota, AgyQuotaGroup, QuotaWindow } from "../types.js";
import { cacheFile, fingerprintKey, isFresh, readCache, writeCache } from "./cache.js";

const DEFAULT_TTL = 60;
const DEFAULT_ERROR_COOLDOWN_SECONDS = 60;
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_STDOUT_BYTES = 512 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_AGY_BIN = "agy";

export interface AgyExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type AgyExecImpl = (
  cmd: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
) => Promise<AgyExecResult>;

export interface GetAgyQuotaOptions {
  /** Override the `agy` binary path or command line. */
  command?: string;
  /** Path to Conductor config.yaml (used for proxy `envs` and `allow_cli_list.agy`). */
  configPath?: string;
  /** Cache TTL in seconds (default 60). */
  ttlSeconds?: number;
  /** Cooldown TTL in seconds after an error/timeout (default 60). */
  errorCooldownSeconds?: number;
  /** Bypass cache and force a fresh `agy usage --json` call. */
  forceRefresh?: boolean;
  timeoutMs?: number;
  cacheDir?: string;
  /** Injected for tests. */
  execImpl?: AgyExecImpl;
}

const errorCooldownCache = new Map<string, { expiresAtMs: number; result: AgyQuota }>();
const inFlightRequests = new Map<string, Promise<AgyQuota>>();

/** Exported for tests to reset in-memory cooldowns between cases. */
export function resetAgyQuotaCachesForTests(): void {
  errorCooldownCache.clear();
  inFlightRequests.clear();
}

function defaultExec(
  cmd: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<AgyExecResult> {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(cmd, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: env ?? process.env,
      });
    } catch (err: any) {
      resolve({ code: null, stdout: "", stderr: "", error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const finish = (result: AgyExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({
        code: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error: new Error("timeout"),
      });
    }, timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    proc.stdout?.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish({
          code: null,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          error: new Error("stdout maxBuffer exceeded"),
        });
        return;
      }
      stdoutChunks.push(buf);
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes + buf.length <= MAX_STDERR_BYTES) {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      }
    });
    proc.on("error", (err) => {
      finish({
        code: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error: err,
      });
    });
    proc.on("close", (code) => {
      finish({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function isExecutableFile(targetPath: string): boolean {
  try {
    fs.accessSync(targetPath, fs.constants.X_OK);
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function findExecutableOnPath(bin: string, env: NodeJS.ProcessEnv): string | null {
  if (!bin) return null;
  if (bin.includes("/") || bin.includes("\\")) {
    return isExecutableFile(bin) ? bin : null;
  }
  const pathEnv = typeof env.PATH === "string" ? env.PATH : "";
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.join(trimmed, bin);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  if (bin === DEFAULT_AGY_BIN) {
    const localBin = path.join(os.homedir(), ".local", "bin", DEFAULT_AGY_BIN);
    if (isExecutableFile(localBin)) {
      return localBin;
    }
  }
  return null;
}

/**
 * Parse a command string (e.g. `"/path/with spaces/agy" --model ...` or `node /path/fake-agy.js`)
 * into executable + non-flag prefix args so `usage --json` runs against the real binary or wrapper.
 */
export function resolveAgyCommandSpec(
  options: { command?: string; configPath?: string; envConfig?: Record<string, string> } = {},
): { command: string; prefixArgs: string[] } {
  const configPath = options.configPath ?? resolveDefaultConductorConfig();
  let candidate = typeof options.command === "string" ? options.command.trim() : "";
  if (!candidate && typeof process.env.CONDUCTOR_AGY_COMMAND === "string") {
    candidate = process.env.CONDUCTOR_AGY_COMMAND.trim();
  }
  if (!candidate && typeof options.envConfig?.CONDUCTOR_AGY_COMMAND === "string") {
    candidate = options.envConfig.CONDUCTOR_AGY_COMMAND.trim();
  }
  if (!candidate) {
    const allowCliList = loadAllowCliList(configPath);
    if (allowCliList && typeof allowCliList === "object") {
      const direct = allowCliList.agy ?? allowCliList.antigravity ?? allowCliList["antigravity-cli"];
      if (typeof direct === "string" && direct.trim()) {
        candidate = direct.trim();
      } else {
        for (const cmdLine of Object.values(allowCliList)) {
          if (typeof cmdLine !== "string" || !cmdLine.trim()) continue;
          const parsed = parseCommandParts(cmdLine);
          const base = path.basename(parsed.command).toLowerCase().replace(/\.(cmd|bat|exe)$/i, "");
          if (base === "agy") {
            candidate = cmdLine.trim();
            break;
          }
        }
      }
    }
  }
  if (!candidate) {
    return { command: DEFAULT_AGY_BIN, prefixArgs: [] };
  }

  const { command, args } = parseCommandParts(candidate);
  if (!command) {
    return { command: DEFAULT_AGY_BIN, prefixArgs: [] };
  }
  // Preserve positional wrapper tokens before the first flag (e.g. `node /path/fake-agy.js`).
  const prefixArgs: string[] = [];
  for (const token of args) {
    if (token.startsWith("-")) break;
    prefixArgs.push(token);
  }
  return { command, prefixArgs };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function parseIsoSeconds(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Date.parse(value.trim());
  return Number.isNaN(parsed) ? undefined : Math.floor(parsed / 1000);
}

function bucketToQuotaWindow(bucket: unknown): QuotaWindow | undefined {
  if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return undefined;
  const record = bucket as Record<string, unknown>;
  const raw = record.remaining_fraction;
  const rawFraction =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(rawFraction)) return undefined;
  const remainingPercent = round1(clampPercent(rawFraction * 100));
  const usedPercent = round1(clampPercent(100 - remainingPercent));
  const resetAt = parseIsoSeconds(record.reset_time ?? record.resetTime);
  const windowKind = String(record.window ?? "").trim().toLowerCase();
  const windowMinutes =
    windowKind === "5h" ? 300 : windowKind === "weekly" ? 10080 : undefined;

  return {
    usedPercent,
    remainingPercent,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
  };
}

/** Exported for tests. */
export function parseAgyUsagePayload(payload: unknown): AgyQuota {
  const fetchedAt = Math.floor(Date.now() / 1000);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return emptyQuota("unknown", "invalid agy usage payload", fetchedAt);
  }
  const root = payload as Record<string, unknown>;
  const status = typeof root.status === "string" ? root.status.trim().toUpperCase() : "";
  if (status && status !== "SUCCESS") {
    const errMsg =
      (typeof root.error === "string" && root.error.trim()) ||
      `agy usage returned status ${status}`;
    return emptyQuota("unknown", sanitizeForLog(errMsg, 200), fetchedAt);
  }

  const commandObj = root.command && typeof root.command === "object" ? (root.command as Record<string, unknown>) : null;
  const dataObj = commandObj?.data && typeof commandObj.data === "object" ? (commandObj.data as Record<string, unknown>) : null;
  const rawGroups = Array.isArray(dataObj?.groups)
    ? dataObj.groups
    : Array.isArray(root.groups)
      ? root.groups
      : [];

  const groups: AgyQuotaGroup[] = [];
  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
    const groupRecord = rawGroup as Record<string, unknown>;
    const name = typeof groupRecord.name === "string" ? groupRecord.name.trim() : "";
    const buckets = Array.isArray(groupRecord.buckets) ? groupRecord.buckets : [];
    let fiveHour: QuotaWindow | undefined;
    let weekly: QuotaWindow | undefined;
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== "object") continue;
      const windowKind = String((bucket as Record<string, unknown>).window ?? "").trim().toLowerCase();
      const parsedWindow = bucketToQuotaWindow(bucket);
      if (!parsedWindow) continue;
      if (windowKind === "5h" && !fiveHour) {
        fiveHour = parsedWindow;
      } else if (windowKind === "weekly" && !weekly) {
        weekly = parsedWindow;
      }
    }
    if (fiveHour || weekly) {
      groups.push({
        name: name || "Antigravity",
        ...(fiveHour ? { fiveHour } : {}),
        ...(weekly ? { weekly } : {}),
      });
    }
  }

  const primaryGroup =
    groups.find((group) => /gemini/i.test(group.name)) ?? groups[0];

  return {
    tool: "agy",
    ...(primaryGroup?.fiveHour ? { fiveHour: primaryGroup.fiveHour } : {}),
    ...(primaryGroup?.weekly ? { weekly: primaryGroup.weekly } : {}),
    groups,
    fetchedAt,
    source: "fresh",
  };
}

export async function getAgyQuota(opts: GetAgyQuotaOptions = {}): Promise<AgyQuota> {
  const configPath = opts.configPath ?? resolveDefaultConductorConfig();
  const envConfig = loadEnvConfig(configPath) as Record<string, string>;
  const proxyEnv = proxyToEnv(envConfig) as Record<string, string>;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...envConfig,
    ...proxyEnv,
  };

  const { command: rawCommand, prefixArgs } = resolveAgyCommandSpec({
    command: opts.command,
    configPath,
    envConfig,
  });

  // When running with real defaultExec, pre-check binary presence so machines
  // without `agy` return immediately without spawning a failing subprocess every 30s.
  let execCommand = rawCommand;
  if (!opts.execImpl) {
    const resolvedBin = findExecutableOnPath(rawCommand, childEnv);
    if (!resolvedBin) {
      return emptyQuota("unknown", `${rawCommand} not found in PATH`);
    }
    execCommand = resolvedBin;
  }

  const ttl = opts.ttlSeconds ?? DEFAULT_TTL;
  const errorCooldownSeconds = opts.errorCooldownSeconds ?? DEFAULT_ERROR_COOLDOWN_SECONDS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const execImpl = opts.execImpl ?? defaultExec;
  const identity = childEnv.AGY_APP_DATA_DIR || childEnv.HOME || os.homedir();
  const fp = fingerprintKey(["agy", execCommand, ...prefixArgs, identity]);
  const file = cacheFile("agy", fp, opts.cacheDir);

  if (!opts.forceRefresh && ttl > 0) {
    const cached = await readCache<AgyQuota>(file);
    if (isFresh(cached, ttl) && cached) {
      return { ...cached.value, source: "cached" };
    }
    const cooldown = errorCooldownCache.get(fp);
    if (cooldown && Date.now() < cooldown.expiresAtMs) {
      return cooldown.result;
    }
  }

  const existingInFlight = !opts.forceRefresh ? inFlightRequests.get(fp) : undefined;
  if (existingInFlight) {
    return existingInFlight;
  }

  const run = (async (): Promise<AgyQuota> => {
    const rememberError = async (errMsg: string): Promise<AgyQuota> => {
      const sanitized = sanitizeForLog(errMsg, 200) || "agy usage failed";
      const result = await fallbackFromCache(file, ttl, sanitized);
      if (errorCooldownSeconds > 0) {
        errorCooldownCache.set(fp, {
          expiresAtMs: Date.now() + errorCooldownSeconds * 1000,
          result,
        });
      }
      return result;
    };

    const res = await execImpl(execCommand, [...prefixArgs, "usage", "--json"], timeoutMs, childEnv);
    if (res.error) {
      return rememberError(`agy usage failed: ${res.error.message}`);
    }

    const rawOut = res.stdout.trim();
    let parsedJson: unknown = null;
    if (rawOut) {
      try {
        parsedJson = JSON.parse(rawOut);
      } catch {
        const lines = rawOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          try {
            parsedJson = JSON.parse(lines[i]);
            break;
          } catch {
            // continue
          }
        }
      }
    }

    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      const detail = sanitizeForLog(res.stderr.trim(), 200) || `exit ${res.code}`;
      return rememberError(`agy usage failed: ${detail}`);
    }

    const quota = parseAgyUsagePayload(parsedJson);
    if (quota.error) {
      return rememberError(quota.error);
    }
    const hasWindow = quota.groups.some((group) => Boolean(group.fiveHour || group.weekly));
    if (!hasWindow) {
      const detail =
        res.code !== 0
          ? sanitizeForLog(res.stderr.trim(), 200) || `exit ${res.code}`
          : "agy usage returned no quota windows";
      return rememberError(`agy usage failed: ${detail}`);
    }

    errorCooldownCache.delete(fp);
    try {
      const entry = await writeCache<AgyQuota>(file, quota);
      return { ...quota, fetchedAt: entry.fetchedAt };
    } catch {
      return quota;
    }
  })();

  inFlightRequests.set(fp, run);
  try {
    return await run;
  } finally {
    if (inFlightRequests.get(fp) === run) {
      inFlightRequests.delete(fp);
    }
  }
}

async function fallbackFromCache(
  file: string,
  ttl: number,
  error: string,
): Promise<AgyQuota> {
  const cached = await readCache<AgyQuota>(file);
  if (cached) {
    return {
      ...cached.value,
      source: isFresh(cached, ttl) ? "cached" : "stale",
      error,
    };
  }
  return emptyQuota("unknown", error);
}

function emptyQuota(
  source: AgyQuota["source"],
  error?: string,
  fetchedAt = Math.floor(Date.now() / 1000),
): AgyQuota {
  return {
    tool: "agy",
    groups: [],
    fetchedAt,
    source,
    ...(error ? { error } : {}),
  };
}
