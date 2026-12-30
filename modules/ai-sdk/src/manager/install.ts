import { spawn } from "node:child_process";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { loadEnvConfig } from "../shared.js";
import { resolveAgyCommandSpec } from "./quota/agy.js";
import type { InstallStatus, Tool } from "./types.js";

const DEFAULT_TIMEOUT_MS = 3000;
const MAX_CAPTURE_BYTES = 128 * 1024;
const require = createRequire(import.meta.url);

function execCapture(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string; error?: Error }> {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err: any) {
      resolve({ code: null, stdout: "", stderr: "", error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const finish = (result: { code: number | null; stdout: string; stderr: string; error?: Error }) => {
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

    proc.stdout?.on("data", (b: Buffer) => {
      const buf = Buffer.isBuffer(b) ? b : Buffer.from(b);
      if (stdoutBytes + buf.length <= MAX_CAPTURE_BYTES) {
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      }
    });
    proc.stderr?.on("data", (b: Buffer) => {
      const buf = Buffer.isBuffer(b) ? b : Buffer.from(b);
      if (stderrBytes + buf.length <= MAX_CAPTURE_BYTES) {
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

async function which(bin: string, timeoutMs: number): Promise<string | undefined> {
  if (bin.includes("/") || bin.includes("\\")) {
    return isExecutableFile(bin) ? bin : undefined;
  }
  const finder = process.platform === "win32" ? "where" : "which";
  const res = await execCapture(finder, [bin], timeoutMs);
  if (res.code !== 0) return undefined;
  const p = res.stdout.trim().split(/\r?\n/)[0]?.trim();
  return p || undefined;
}

export async function checkInstall(
  tool: Tool,
  opts: { timeoutMs?: number; configPath?: string } = {},
): Promise<InstallStatus> {
  if (tool === "copilot") {
    return checkCopilotSdkInstall();
  }

  if (tool === "dsh") {
    return checkDshSdkInstall();
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let bin: string = tool;
  let prefixArgs: string[] = [];

  if (tool === "agy") {
    const envConfig = loadEnvConfig(opts.configPath) as Record<string, string>;
    const spec = resolveAgyCommandSpec({ configPath: opts.configPath, envConfig });
    bin = spec.command;
    prefixArgs = spec.prefixArgs;
  }

  let resolvedPath = await which(bin, timeoutMs);
  if (!resolvedPath && tool === "agy" && bin === "agy") {
    const localBin = join(os.homedir(), ".local", "bin", "agy");
    if (isExecutableFile(localBin)) {
      resolvedPath = localBin;
    }
  }
  if (!resolvedPath) {
    return { installed: false, error: `${bin} not found in PATH` };
  }

  const res = await execCapture(resolvedPath, [...prefixArgs, "--version"], timeoutMs);
  if (res.error || res.code !== 0) {
    return {
      installed: true,
      path: resolvedPath,
      error: res.error?.message ?? (res.stderr.trim() || `exit ${res.code}`),
    };
  }
  const rawLine = (res.stdout.trim() || res.stderr.trim()).split("\n")[0] ?? "";
  return { installed: true, path: resolvedPath, version: extractSemver(rawLine) ?? rawLine };
}

/** Pull the first semver-looking token out of an arbitrary `--version` line. */
function extractSemver(line: string): string | undefined {
  const m = /\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/.exec(line);
  return m ? m[0] : undefined;
}

export async function checkInstallAll(opts?: {
  timeoutMs?: number;
  configPath?: string;
}): Promise<Record<Tool, InstallStatus>> {
  const [codex, claude, kimi, copilot, dsh, agy] = await Promise.all([
    checkInstall("codex", opts),
    checkInstall("claude", opts),
    checkInstall("kimi", opts),
    checkInstall("copilot", opts),
    checkInstall("dsh", opts),
    checkInstall("agy", opts),
  ]);
  return { codex, claude, kimi, copilot, dsh, agy };
}

async function checkCopilotSdkInstall(): Promise<InstallStatus> {
  try {
    const entryPath = require.resolve("@github/copilot-sdk");
    const version = await findPackageVersionForEntry(entryPath, "@github/copilot-sdk");
    return {
      installed: true,
      path: "@github/copilot-sdk",
      version: version ?? "installed",
    };
  } catch (err: any) {
    return {
      installed: false,
      error: `@github/copilot-sdk not available: ${err?.message ?? err}`,
    };
  }
}

/**
 * DeepSeek Harness ships as pinned dependencies of this package rather than a
 * CLI on PATH, so the reported version is the runtime package's own npm
 * version — the same shape as the Copilot SDK probe above.
 */
async function checkDshSdkInstall(): Promise<InstallStatus> {
  const RUNTIME_PACKAGE = "@deepseek-ai/dsh-sdk-jsonrpc-demo";
  try {
    const entryPath = require.resolve(`${RUNTIME_PACKAGE}/bin`);
    const version = await findPackageVersionForEntry(entryPath, RUNTIME_PACKAGE);
    return {
      installed: true,
      path: RUNTIME_PACKAGE,
      version: version ?? "installed",
    };
  } catch (err: any) {
    return {
      installed: false,
      error: `${RUNTIME_PACKAGE} not available: ${err?.message ?? err}`,
    };
  }
}

/** Exported for tests. */
export async function findPackageVersionForEntry(
  entryPath: string,
  packageName: string,
): Promise<string | undefined> {
  let dir = dirname(entryPath);
  while (true) {
    const pkgPath = join(dir, "package.json");
    try {
      const payload = JSON.parse(await readFile(pkgPath, "utf8")) as Record<string, unknown>;
      if (payload.name === packageName) {
        const version = typeof payload.version === "string" ? payload.version.trim() : "";
        return version || undefined;
      }
    } catch {
      // Walk upward until we hit the package root or filesystem root.
    }

    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
