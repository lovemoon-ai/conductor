import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { AGY_CLI_VARIANT } from "../built-in-backends.js";
import { appendContextFilesToPrompt } from "../context-files.js";
import { PROVIDER_MEDIA_CAPABILITIES } from "../media-adapters.js";
import {
  assertMediaCapabilities,
  defaultPromptForMedia,
  resolveTurnMedia,
} from "../media-input.js";
import { resolveAgyAppDataDir } from "../resume/agy.js";
import {
  emitLog,
  extractLongFlagFromCommandLine,
  getBoundedEnvInt,
  loadEnvConfig,
  normalizeLogger,
  noteToolFinished,
  noteToolStarted,
  parseCommandParts,
  proxyToEnv,
  sanitizeForLog,
  withActiveTool,
} from "../shared.js";

const DEFAULT_TURN_DEADLINE_MS = 12 * 60 * 1000;
const MIN_TURN_DEADLINE_MS = 30 * 1000;
const MAX_TURN_DEADLINE_MS = 30 * 60 * 1000;
const SILENT_TURN_PROBE_MS = 30 * 1000;
const DEFAULT_AGY_COMMAND = "agy";
const IDLE_STDIN_GRACE_MS = 400;
const SIGTERM_GRACE_MS = 800;
const SIGKILL_GRACE_MS = 400;
const ACTIVE_STATUS_THROTTLE_MS = 350;
const INLINE_SCHEMA_MAX_CHARS = 16 * 1024;
const MAX_HISTORY_ENTRIES = 100;

const OTHER_BUILT_IN_EXECUTABLES = new Set([
  "codex",
  "claude",
  "kimi",
  "opencode",
  "copilot",
  "dsh",
  "chat-web",
]);

const SCRUBBED_CONTROL_PLANE_ENV_KEYS = [
  "CONDUCTOR_AGENT_TOKEN",
  "CONDUCTOR_WS_URL",
  "CONDUCTOR_BACKEND_WS_URL",
  "CONDUCTOR_REMOTE_WORKTREE",
];

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isValidAgySessionId(value) {
  return typeof value === "string" && SAFE_SESSION_ID_RE.test(value);
}

function createTurnError(message, extras = {}) {
  const error = new Error(message);
  for (const [key, value] of Object.entries(extras)) {
    error[key] = value;
  }
  return error;
}

function buildEmptyTurnResult() {
  return {
    text: "",
    usage: null,
    items: [],
    events: [],
  };
}

function normalizeAgyBackend(backend) {
  const normalized = String(backend || "").trim().toLowerCase();
  if (normalized === "antigravity" || normalized === "antigravity-cli") {
    return "agy";
  }
  return normalized || "agy";
}

function buildHistoryPrompt(history, promptText) {
  const effectivePrompt = String(promptText || "").trim();
  if (!effectivePrompt) {
    return "";
  }
  const historyText = Array.isArray(history)
    ? history
        .map((item) => {
          const role = String(item?.role || "").toLowerCase() === "assistant" ? "Assistant" : "User";
          const content = String(item?.content || "").trim();
          return content ? `${role}: ${content}` : "";
        })
        .filter(Boolean)
        .join("\n\n")
    : "";
  if (!historyText) {
    return effectivePrompt;
  }
  return [
    "Continue the existing conversation with this history.",
    "",
    historyText,
    "",
    `User: ${effectivePrompt}`,
  ].join("\n");
}

function toolPhaseForName(toolName) {
  const normalized = String(toolName || "").trim().toLowerCase();
  if (!normalized) {
    return "tool_call";
  }
  if (
    normalized.includes("command") ||
    normalized.includes("bash") ||
    normalized.includes("shell") ||
    normalized.includes("terminal")
  ) {
    return "command_execution";
  }
  if (
    normalized.includes("edit") ||
    normalized.includes("write") ||
    normalized.includes("replace") ||
    normalized.includes("sed") ||
    normalized.includes("patch")
  ) {
    return "file_update";
  }
  if (
    normalized.includes("read") ||
    normalized.includes("grep") ||
    normalized.includes("find") ||
    normalized.includes("list") ||
    normalized.includes("glob")
  ) {
    return "workspace_inspection";
  }
  if (
    normalized.includes("web") ||
    normalized.includes("browser") ||
    normalized.includes("url") ||
    normalized.includes("fetch")
  ) {
    return "web_lookup";
  }
  if (
    normalized.includes("subagent") ||
    normalized.includes("workflow") ||
    normalized.includes("task") ||
    normalized.includes("schedule")
  ) {
    return "task_progress";
  }
  return "tool_call";
}

function statusLineForPhase(phase, toolName = "") {
  switch (phase) {
    case "turn_started":
      return "Antigravity is working on it";
    case "context_compaction":
      return "Antigravity compacting context";
    case "command_execution":
      return "Antigravity running command";
    case "file_update":
      return "Antigravity editing files";
    case "workspace_inspection":
      return "Antigravity reading workspace";
    case "web_lookup":
      return "Antigravity browsing";
    case "message_aggregation":
      return "Antigravity composing reply";
    case "task_progress":
      return toolName ? `Antigravity running ${toolName}` : "Antigravity running task";
    case "tool_call":
      return toolName ? `Antigravity calling ${toolName}` : "Antigravity calling tool";
    case "turn_completed":
      return "Antigravity finished";
    case "turn_interrupted":
      return "Antigravity interrupted";
    case "turn_failed":
      return "Antigravity failed";
    default:
      return "Antigravity is working";
  }
}

const AGY_TOOL_PARAM_KEYS = [
  "CommandLine",
  "command",
  "cmd",
  "Path",
  "TargetFile",
  "file_path",
  "filePath",
  "path",
  "Query",
  "query",
  "Pattern",
  "pattern",
  "Url",
  "url",
  "Prompt",
  "prompt",
  "Description",
  "description",
];

function extractToolInputForStatus(toolInfo) {
  const params = toolInfo?.parameters;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return params;
  }
  for (const key of AGY_TOOL_PARAM_KEYS) {
    if (params[key] !== undefined && params[key] !== null && String(params[key]).trim()) {
      return String(params[key]);
    }
  }
  return params;
}

const TERMINAL_TOOL_STATES = new Set(["DONE", "ERROR", "FAILED", "CANCELED", "CANCELLED"]);

export function filterAgyBaseArgs(args, { overrideModel = false } = {}) {
  const filtered = [];
  let skipNext = false;
  let skipNextFlag = "";
  for (const rawArg of Array.isArray(args) ? args : []) {
    const arg = String(rawArg || "");
    if (!arg) {
      continue;
    }
    if (skipNext) {
      skipNext = false;
      // Users migrating from claude/kimi sometimes write `--print --dangerously-skip-permissions`.
      // Don't swallow a subsequent `--flag` if `--print`/`-p` was used as a boolean switch.
      if ((skipNextFlag === "--print" || skipNextFlag === "-p") && arg.startsWith("--")) {
        skipNextFlag = "";
        // Fall through to evaluate `arg` normally.
      } else {
        skipNextFlag = "";
        continue;
      }
    }
    if (arg === "--continue" || arg === "-c") {
      continue;
    }
    if (
      arg === "--print" ||
      arg === "-p" ||
      arg === "--prompt" ||
      arg === "--prompt-interactive" ||
      arg === "-i" ||
      arg === "--input-format" ||
      arg === "--output-format" ||
      arg === "--conversation" ||
      arg === "-r" ||
      arg === "--resume" ||
      arg === "--json-schema" ||
      (overrideModel && arg === "--model")
    ) {
      skipNext = true;
      skipNextFlag = arg;
      continue;
    }
    if (
      arg.startsWith("--print=") ||
      arg.startsWith("-p=") ||
      arg.startsWith("--prompt=") ||
      arg.startsWith("--prompt-interactive=") ||
      arg.startsWith("-i=") ||
      arg.startsWith("--input-format=") ||
      arg.startsWith("--output-format=") ||
      arg.startsWith("--conversation=") ||
      arg.startsWith("-r=") ||
      arg.startsWith("--resume=") ||
      arg.startsWith("--json-schema=") ||
      (overrideModel && arg.startsWith("--model="))
    ) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}

function quoteShellArg(value) {
  const normalized = String(value ?? "").replace(/[\x00-\x1f\x7f]/g, "");
  if (!normalized) {
    return "''";
  }
  if (/^[A-Za-z0-9_./:@%+,-]+$/.test(normalized)) {
    return normalized;
  }
  return `'${normalized.replace(/'/g, `'\\''`)}'`;
}

function toFiniteNonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : 0;
}

function createEmptyStepUsage() {
  return {
    hasData: false,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
  };
}

function accumulateStepUsage(bucket, rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") {
    return;
  }
  const input = toFiniteNonNegativeInt(rawUsage.input_tokens);
  const output = toFiniteNonNegativeInt(rawUsage.output_tokens);
  const thinking = toFiniteNonNegativeInt(rawUsage.thinking_tokens);
  const cacheRead = toFiniteNonNegativeInt(rawUsage.cache_read_tokens);
  if (input === 0 && output === 0 && thinking === 0 && cacheRead === 0) {
    return;
  }
  bucket.hasData = true;
  bucket.inputTokens += input;
  bucket.outputTokens += output;
  bucket.thinkingTokens += thinking;
  bucket.cacheReadTokens += cacheRead;
}

function buildNormalizedTurnUsage(
  stepUsage,
  resultUsage,
  previousCumulativeUsage,
  numTurns,
  { isResumedWithoutBaseline = false } = {},
) {
  let uncachedInput = 0;
  let output = 0;
  let thinking = 0;
  let cacheRead = 0;
  let hasData = false;

  if (stepUsage?.hasData) {
    uncachedInput = stepUsage.inputTokens;
    output = stepUsage.outputTokens;
    thinking = stepUsage.thinkingTokens;
    cacheRead = stepUsage.cacheReadTokens;
    hasData = true;
  } else if (resultUsage && typeof resultUsage === "object") {
    const curInput = toFiniteNonNegativeInt(resultUsage.input_tokens);
    const curOutput = toFiniteNonNegativeInt(resultUsage.output_tokens);
    const curThinking = toFiniteNonNegativeInt(resultUsage.thinking_tokens);
    const curCacheRead = toFiniteNonNegativeInt(resultUsage.cache_read_tokens);
    if (previousCumulativeUsage) {
      // Detect counter reset across process restarts.
      const counterReset =
        curInput < previousCumulativeUsage.inputTokens ||
        curOutput < previousCumulativeUsage.outputTokens ||
        curCacheRead < previousCumulativeUsage.cacheReadTokens;
      if (counterReset) {
        uncachedInput = curInput;
        output = curOutput;
        thinking = curThinking;
        cacheRead = curCacheRead;
      } else {
        uncachedInput = curInput - previousCumulativeUsage.inputTokens;
        output = curOutput - previousCumulativeUsage.outputTokens;
        thinking = Math.max(0, curThinking - previousCumulativeUsage.thinkingTokens);
        cacheRead = curCacheRead - previousCumulativeUsage.cacheReadTokens;
      }
      hasData = uncachedInput > 0 || output > 0 || thinking > 0 || cacheRead > 0;
    } else if (
      !isResumedWithoutBaseline &&
      numTurns <= 1 &&
      (curInput > 0 || curOutput > 0 || curThinking > 0 || curCacheRead > 0)
    ) {
      uncachedInput = curInput;
      output = curOutput;
      thinking = curThinking;
      cacheRead = curCacheRead;
      hasData = true;
    }
  }

  if (!hasData) {
    return null;
  }

  // agy reports `input_tokens` excluding `cache_read_tokens` (same convention
  // as Claude), so total input read by the model is uncachedInput + cacheRead.
  // In agy, `output_tokens` already includes `thinking_tokens` (verified from
  // real agy usage payloads where total_tokens === input_tokens + output_tokens).
  const turnInputTokens = uncachedInput + cacheRead;
  const turnCachedInputTokens = cacheRead;
  const turnTotalTokens = turnInputTokens + output;

  return {
    input_tokens: uncachedInput,
    cache_read_input_tokens: cacheRead,
    output_tokens: output,
    thinking_tokens: thinking,
    turnInputTokens,
    turnCachedInputTokens,
    turnTotalTokens,
  };
}

function snapshotCumulativeUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") {
    return null;
  }
  return {
    inputTokens: toFiniteNonNegativeInt(rawUsage.input_tokens),
    outputTokens: toFiniteNonNegativeInt(rawUsage.output_tokens),
    thinkingTokens: toFiniteNonNegativeInt(rawUsage.thinking_tokens),
    cacheReadTokens: toFiniteNonNegativeInt(rawUsage.cache_read_tokens),
  };
}

function serializeJsonSchemaArg(jsonSchema) {
  if (typeof jsonSchema === "string") {
    return jsonSchema.trim();
  }
  if (jsonSchema && typeof jsonSchema === "object") {
    return JSON.stringify(jsonSchema);
  }
  return "";
}

function isStaleOtherBackendCommand(commandLine) {
  const { command } = parseCommandParts(commandLine);
  if (!command) {
    return false;
  }
  const base = path.basename(command).toLowerCase().replace(/\.(cmd|bat|exe)$/i, "");
  return OTHER_BUILT_IN_EXECUTABLES.has(base);
}

function redactArgsForLog(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] || "");
    if (arg.startsWith("--json-schema=")) {
      out.push(`--json-schema=<redacted:${arg.length - "--json-schema=".length} chars>`);
      continue;
    }
    if (arg === "--json-schema" && i + 1 < args.length) {
      out.push("--json-schema", `<redacted:${String(args[i + 1]).length} chars>`);
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function waitWithClearableTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    promise.then(() => "exited"),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), ms);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
    }),
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

function isAuthErrorText(text) {
  const normalized = String(text || "").toLowerCase();
  return (
    normalized.includes("authentication required") ||
    normalized.includes("not authenticated") ||
    normalized.includes("unauthenticated") ||
    normalized.includes("unauthorized") ||
    normalized.includes("agy login") ||
    normalized.includes("please login") ||
    normalized.includes("not logged in") ||
    normalized.includes("sign in") ||
    normalized.includes("invalid credential") ||
    normalized.includes("expired credential") ||
    normalized.includes("missing credential")
  );
}

export class AgyCliSession extends EventEmitter {
  static capabilities = Object.freeze({
    goal: false,
    compact: true,
    clear: true,
    media: PROVIDER_MEDIA_CAPABILITIES[AGY_CLI_VARIANT],
  });

  constructor(backend, options = {}) {
    super();
    this.backend = normalizeAgyBackend(backend);
    this.options = options;
    this.logger = normalizeLogger(options.logger);
    this.cwd =
      typeof options.cwd === "string" && options.cwd.trim()
        ? options.cwd.trim()
        : process.cwd();
    const rawResumeSessionId =
      typeof options.resumeSessionId === "string" ? options.resumeSessionId.trim() : "";
    if (rawResumeSessionId && !isValidAgySessionId(rawResumeSessionId)) {
      throw new Error(`Invalid Antigravity resume session id: ${sanitizeForLog(rawResumeSessionId, 80)}`);
    }
    this.resumeSessionId = rawResumeSessionId;
    this.sessionId = this.resumeSessionId || "";

    const envConfig = loadEnvConfig(options.configFile);
    const proxyEnv = proxyToEnv(envConfig);
    this.env = {
      ...(envConfig && typeof envConfig === "object" ? envConfig : {}),
      ...proxyEnv,
      ...(options.env && typeof options.env === "object" ? options.env : {}),
    };

    const rawCliFallback = process.env.CONDUCTOR_CLI_COMMAND;
    const usableCliFallback =
      rawCliFallback && !isStaleOtherBackendCommand(rawCliFallback) ? rawCliFallback : "";
    const commandLine =
      process.env.CONDUCTOR_AGY_COMMAND ||
      options.commandLine ||
      usableCliFallback ||
      DEFAULT_AGY_COMMAND;
    const { command, args } = parseCommandParts(commandLine);
    if (!command) {
      throw new Error("Invalid agy command");
    }
    this.command = command;
    const explicitModel =
      typeof options.model === "string" && options.model.trim() ? options.model.trim() : "";
    const commandLineModel = extractLongFlagFromCommandLine(commandLine, "model") || "";
    this.explicitModel = explicitModel;
    this.configuredModel = explicitModel || commandLineModel || "";
    this.baseArgs = filterAgyBaseArgs(args, { overrideModel: Boolean(explicitModel) });

    this.sessionInfo = {
      backend: this.backend,
      sessionId: this.sessionId || undefined,
      sessionIdDeferred: !this.sessionId,
      model: this.configuredModel || this.backend,
    };

    this.history = Array.isArray(options.initialHistory)
      ? options.initialHistory.slice(-MAX_HISTORY_ENTRIES)
      : [];
    this.pendingHistorySeed = this.history.length > 0;
    this.closeRequested = false;
    this.closed = false;
    this.clearing = false;
    this.proc = null;
    this.liveProcs = new Set();
    this.currentTurn = null;
    this.currentTurnStatus = null;
    this.sessionAnnounced = false;
    this.manualResumeReady = Boolean(this.sessionId);
    this.sessionMessageHandler = null;
    this.workingStatusHandler = null;
    this.activeReplyTarget = "";
    this.lastReplyTarget = "";
    this.lastCumulativeUsage = null;
    this.lastTurnUsage = null;
    this.silentTurnProbeMs = SILENT_TURN_PROBE_MS;
    this.turnDeadlineMs = getBoundedEnvInt(
      "CONDUCTOR_TURN_DEADLINE_MS",
      DEFAULT_TURN_DEADLINE_MS,
      MIN_TURN_DEADLINE_MS,
      MAX_TURN_DEADLINE_MS,
    );
  }

  writeLog(message) {
    emitLog(this.logger, message);
  }

  trace(message) {
    this.writeLog(`[${this.backend}] [agy-cli] ${message}`);
  }

  get threadId() {
    return this.sessionId;
  }

  get threadOptions() {
    return {
      model: this.sessionInfo?.model || this.configuredModel || this.backend,
    };
  }

  getCapabilities() {
    return {
      goal: false,
      compact: true,
      clear: true,
      media: PROVIDER_MEDIA_CAPABILITIES[AGY_CLI_VARIANT],
    };
  }

  buildManualResumeCommand() {
    if (!this.sessionId || !isValidAgySessionId(this.sessionId)) {
      return "";
    }
    const parts = [...this.baseArgs];
    if (this.explicitModel) {
      parts.push(`--model=${this.explicitModel}`);
    }
    parts.push(`--conversation=${this.sessionId}`);
    const command = [this.command, ...parts].map(quoteShellArg).join(" ");
    return `cd -- ${quoteShellArg(this.cwd)} && ${command}`;
  }

  getSnapshot() {
    return {
      backend: this.backend,
      provider: AGY_CLI_VARIANT,
      cwd: this.cwd,
      sessionId: this.sessionId || undefined,
      sessionInfo: this.getSessionInfo(),
      useSessionFileReplyStream: this.usesSessionFileReplyStream(),
      resumeReady: Boolean(this.sessionId),
      manualResume: this.sessionId
        ? {
            ready: this.manualResumeReady,
            command: this.buildManualResumeCommand(),
          }
        : null,
      currentTurnStatus: this.getCurrentTurnStatus(),
      capabilities: this.getCapabilities(),
      pid: this.currentTurn?.child?.pid || this.proc?.child?.pid || undefined,
    };
  }

  getSessionInfo() {
    return this.sessionInfo ? { ...this.sessionInfo } : null;
  }

  getCurrentTurnStatus() {
    return withActiveTool(this.currentTurnStatus, this.currentTurn);
  }

  async ensureSessionInfo() {
    if (!this.sessionInfo?.sessionIdDeferred) {
      this.announceSession();
    }
    return this.getSessionInfo();
  }

  async getSessionUsageSummary() {
    return {
      sessionId: this.sessionId || undefined,
      sessionFilePath: undefined,
      tokenUsagePercent: undefined,
      contextUsagePercent: undefined,
      tokenUsage: this.lastTurnUsage ? { ...this.lastTurnUsage } : null,
      rateLimits: null,
      manualResume: this.sessionId
        ? {
            ready: this.manualResumeReady,
            command: this.buildManualResumeCommand(),
          }
        : null,
    };
  }

  usesSessionFileReplyStream() {
    return true;
  }

  setSessionMessageHandler(handler) {
    this.sessionMessageHandler = typeof handler === "function" ? handler : null;
  }

  setWorkingStatusHandler(handler) {
    this.workingStatusHandler = typeof handler === "function" ? handler : null;
  }

  setSessionReplyTarget(replyTo) {
    const normalizedReplyTo = typeof replyTo === "string" ? replyTo.trim() : "";
    this.activeReplyTarget = normalizedReplyTo;
    if (normalizedReplyTo) {
      this.lastReplyTarget = normalizedReplyTo;
    }
  }

  getCurrentReplyTarget() {
    return this.activeReplyTarget || this.lastReplyTarget || undefined;
  }

  announceSession({ force = false } = {}) {
    if (!this.sessionId) {
      return;
    }
    if (this.sessionAnnounced && !force) {
      return;
    }
    this.sessionAnnounced = true;
    this.emit("session", this.getSessionInfo());
  }

  adoptSessionId(sessionId) {
    const normalizedSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!normalizedSessionId || !isValidAgySessionId(normalizedSessionId)) {
      return;
    }
    const changed = normalizedSessionId !== this.sessionId;
    this.sessionId = normalizedSessionId;
    this.manualResumeReady = true;
    this.sessionInfo = {
      ...this.sessionInfo,
      sessionId: normalizedSessionId,
      sessionIdDeferred: false,
    };
    if (changed) {
      this.trace(`session ready id=${sanitizeForLog(normalizedSessionId, 120)}`);
    }
    this.announceSession({ force: changed });
  }

  createSessionClosedError() {
    return createTurnError("Antigravity session closed", {
      reason: "session_closed",
    });
  }

  updateCurrentTurnStatus(payload) {
    const updatedAtMs = Date.now();
    this.currentTurnStatus = {
      source: AGY_CLI_VARIANT,
      replyTo: this.getCurrentReplyTarget(),
      thread_id: this.sessionId || undefined,
      session_id: this.sessionId || undefined,
      ...payload,
      updated_at: new Date(updatedAtMs).toISOString(),
    };
  }

  async emitWorkingStatus(payload, onProgress = null) {
    this.updateCurrentTurnStatus(payload);
    const normalized = this.getCurrentTurnStatus();
    if (typeof onProgress === "function") {
      await onProgress(normalized);
    }
    if (typeof this.workingStatusHandler === "function") {
      await this.workingStatusHandler(normalized);
    }
    this.emit("working_status", normalized);
    return normalized;
  }

  async emitAssistantMessage(text) {
    const normalizedText = typeof text === "string" ? text : "";
    if (!normalizedText) {
      return;
    }
    const payload = {
      text: normalizedText,
      preserveWhitespace: true,
      replyTo: this.getCurrentReplyTarget(),
      sessionId: this.sessionId || undefined,
      backend: this.backend,
      provider: AGY_CLI_VARIANT,
      source: AGY_CLI_VARIANT,
      timestamp: new Date().toISOString(),
    };
    if (typeof this.sessionMessageHandler === "function") {
      await this.sessionMessageHandler(payload);
    }
    this.emit("assistant_message", payload);
  }

  buildPrompt(promptText) {
    const normalizedPrompt = String(promptText || "").trim();
    if (!normalizedPrompt) {
      return "";
    }
    if (!this.pendingHistorySeed) {
      return normalizedPrompt;
    }
    return buildHistoryPrompt(this.history, normalizedPrompt);
  }

  buildStreamArgs({ jsonSchemaFlagValue = "" } = {}) {
    const args = [...this.baseArgs];
    args.push("--input-format", "stream-json", "--output-format", "stream-json");
    if (this.sessionId) {
      args.push(`--conversation=${this.sessionId}`);
    }
    if (this.explicitModel) {
      args.push(`--model=${this.explicitModel}`);
    }
    if (jsonSchemaFlagValue) {
      args.push(`--json-schema=${jsonSchemaFlagValue}`);
    }
    return args;
  }

  maybeEmitAuthRequired(candidates) {
    const list = Array.isArray(candidates) ? candidates : [candidates];
    const matched = list
      .map((item) => String(item || "").trim())
      .find((item) => item && isAuthErrorText(item));
    if (!matched) {
      return;
    }
    this.emit("auth_required", {
      reason: "login_required",
      message: sanitizeForLog(matched, 240) || "Antigravity authentication required; run `agy login`",
    });
  }

  buildChildEnv() {
    const childEnv = {
      ...process.env,
      PWD: this.cwd,
      ...this.env,
    };
    for (const key of SCRUBBED_CONTROL_PLANE_ENV_KEYS) {
      if (!(this.options.env && Object.prototype.hasOwnProperty.call(this.options.env, key))) {
        delete childEnv[key];
      }
    }
    return childEnv;
  }

  spawnChild(args, logArgs = redactArgsForLog(args)) {
    this.trace(`spawn ${[this.command, ...logArgs].join(" ")}`);
    const child = spawn(this.command, args, {
      cwd: this.cwd,
      env: this.buildChildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE when child exits mid-write; child close handler reports the failure.
    });
    return child;
  }

  createProcState(args, { isPersistent = true } = {}) {
    const child = this.spawnChild(args);
    const stdoutReader = readline.createInterface({ input: child.stdout });
    const stderrReader = readline.createInterface({ input: child.stderr });

    const procState = {
      child,
      pid: child.pid || null,
      stdoutReader,
      stderrReader,
      stderrTail: [],
      exited: false,
      exitPromise: null,
      stopPromise: null,
      isPersistent,
    };
    this.liveProcs.add(procState);
    // Counter baseline belongs to one process instance.
    this.lastCumulativeUsage = null;

    stdoutReader.on("line", (line) => {
      this.handleStreamLine(line, procState);
    });

    stderrReader.on("line", (line) => {
      const normalizedLine = String(line || "");
      if (!normalizedLine.trim()) {
        return;
      }
      this.touchTurnActivity();
      procState.stderrTail.push(normalizedLine);
      if (procState.stderrTail.length > 20) {
        procState.stderrTail.shift();
      }
      this.writeLog(`[agy-cli] stderr ${sanitizeForLog(normalizedLine, 300)}`);
    });

    procState.exitPromise = new Promise((resolve) => {
      child.on("error", (error) => {
        procState.exited = true;
        this.liveProcs.delete(procState);
        stdoutReader.close();
        stderrReader.close();
        if (this.proc === procState) {
          this.proc = null;
        }
        this.trace(
          `error: child spawn/process error pid=${procState.pid ?? "none"}: ${sanitizeForLog(error?.message || error, 200)}`,
        );
        const turn = this.currentTurn;
        if (turn && turn.procState === procState && !turn.settled) {
          turn.settle(error);
        }
        resolve({ code: null, signal: null, error });
      });

      child.on("close", (code, signal) => {
        procState.exited = true;
        this.liveProcs.delete(procState);
        stdoutReader.close();
        stderrReader.close();
        if (this.proc === procState) {
          this.proc = null;
        }
        const turn = this.currentTurn;
        if (code !== 0 && !this.closeRequested && !turn?.interruptRequested) {
          this.trace(
            `error: child exited pid=${procState.pid ?? "none"} code=${code ?? "null"} signal=${signal ?? "null"}`,
          );
        }
        this.emit("process.exited", {
          pid: procState.pid,
          code,
          signal,
          stderr: [...procState.stderrTail],
        });
        if (turn && turn.procState === procState) {
          void turn.notificationQueue.finally(() => {
            if (!turn.settled) {
              this.handleUnexpectedChildExit(turn, code, signal, procState.stderrTail);
            }
          });
        }
        resolve({ code, signal });
      });
    });

    return procState;
  }

  ensurePersistentProcess() {
    if (this.closeRequested || this.closed) {
      throw this.createSessionClosedError();
    }
    if (this.proc && !this.proc.exited) {
      return this.proc;
    }
    const args = this.buildStreamArgs();
    const procState = this.createProcState(args, { isPersistent: true });
    this.proc = procState;
    return procState;
  }

  terminateProc(
    procState,
    { stdinGraceMs = IDLE_STDIN_GRACE_MS, sigtermGraceMs = SIGTERM_GRACE_MS } = {},
  ) {
    if (!procState || procState.exited) {
      return Promise.resolve();
    }
    if (procState.stopPromise) {
      return procState.stopPromise;
    }
    if (this.proc === procState) {
      this.proc = null;
    }
    procState.stopPromise = (async () => {
      try {
        procState.child.stdin.end();
      } catch {
        // ignore
      }
      if (stdinGraceMs > 0 && !procState.exited) {
        const res = await waitWithClearableTimeout(procState.exitPromise, stdinGraceMs);
        if (res === "exited" || procState.exited) {
          return;
        }
      }
      if (!procState.exited) {
        this.trace(`terminating child pid=${procState.pid ?? "none"} with SIGTERM`);
        try {
          procState.child.kill("SIGTERM");
        } catch {
          // ignore
        }
        const termRes = await waitWithClearableTimeout(procState.exitPromise, sigtermGraceMs);
        if (termRes === "exited" || procState.exited) {
          return;
        }
      }
      if (!procState.exited) {
        this.trace(`error: child pid=${procState.pid ?? "none"} did not exit after SIGTERM; escalating to SIGKILL`);
        try {
          procState.child.kill("SIGKILL");
        } catch {
          // ignore
        }
        await waitWithClearableTimeout(procState.exitPromise, SIGKILL_GRACE_MS);
      }
    })();
    return procState.stopPromise;
  }

  async stopPersistentProcess(opts = {}) {
    const procState = this.proc;
    if (!procState) {
      return;
    }
    this.proc = null;
    await this.terminateProc(procState, opts);
  }

  touchTurnActivity() {
    if (this.currentTurn) {
      this.currentTurn.lastActivityAt = Date.now();
    }
  }

  /**
   * While a background task (timer, long command) is pending, agy keeps the
   * turn open and holds back stdout, but still appends every step to its
   * on-disk transcript. Read it to see what a silent turn is doing and to
   * deliver replies that stdout has not released yet.
   */
  async syncTurnFromTranscript(turn) {
    if (turn.settled || !this.sessionId || turn.firstStepIndex === undefined) {
      return;
    }
    const transcriptPath = path.join(
      resolveAgyAppDataDir({ env: this.buildChildEnv() }),
      "brain",
      this.sessionId,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    let raw;
    try {
      const { mtimeMs } = await fs.promises.stat(transcriptPath);
      if (mtimeMs === turn.transcriptMtimeMs) {
        return;
      }
      raw = await fs.promises.readFile(transcriptPath, "utf8");
      turn.transcriptMtimeMs = mtimeMs;
      turn.lastActivityAt = Math.max(turn.lastActivityAt, mtimeMs);
    } catch {
      return;
    }
    for (const line of raw.split("\n")) {
      let step;
      try {
        step = JSON.parse(line);
      } catch {
        continue; // blank or partially written line
      }
      const stepKey = `idx:${step?.step_index}`;
      if (
        step?.type !== "PLANNER_RESPONSE" ||
        step.status !== "DONE" ||
        typeof step.content !== "string" ||
        !(step.step_index > turn.firstStepIndex) ||
        turn.emittedStepKeys.has(stepKey) ||
        turn.stepTextByIndex.has(stepKey)
      ) {
        continue;
      }
      await this.handleStepUpdateEvent(
        {
          step_index: step.step_index,
          state: "DONE",
          step_type: "agent_response",
          text_delta: step.content,
        },
        turn,
      );
    }
  }

  handleUnexpectedChildExit(turn, code, signal, stderrTail) {
    if (turn.settled) {
      return;
    }
    const partialUsage = buildNormalizedTurnUsage(turn.stepUsage, null, null, 0);
    if (partialUsage) {
      this.lastTurnUsage = partialUsage;
    }
    if (this.closeRequested) {
      turn.settle(this.createSessionClosedError());
      return;
    }
    if (turn.interruptRequested) {
      turn.settle(
        createTurnError("Antigravity turn interrupted", {
          reason: "turn_interrupted",
          code,
          signal,
          usage: partialUsage,
        }),
      );
      return;
    }
    this.maybeEmitAuthRequired(stderrTail);
    const stderrSummary = sanitizeForLog(stderrTail.filter(Boolean).at(-1), 200);
    const fallbackMsg =
      code === 0
        ? "Antigravity process exited before returning a turn result"
        : `Antigravity exited with code ${code ?? signal ?? "unknown"}`;
    const message = stderrSummary ? `Antigravity failed: ${stderrSummary}` : fallbackMsg;
    this.trace(`error: ${message}`);
    turn.settle(
      createTurnError(message, {
        reason: "turn_failed",
        code,
        signal,
        stderr: [...stderrTail],
        usage: partialUsage,
      }),
    );
  }

  handleStreamLine(line, procState) {
    const normalizedLine = String(line || "").trim();
    if (!normalizedLine) {
      return;
    }
    this.touchTurnActivity();

    let payload = null;
    try {
      payload = JSON.parse(normalizedLine);
    } catch {
      this.writeLog(`[agy-cli] non-json stdout ${sanitizeForLog(normalizedLine, 200)}`);
      return;
    }

    const turn = this.currentTurn;
    if (turn && turn.procState === procState && !turn.settled) {
      const isStreamingDelta =
        payload?.event === "step_update" &&
        String(payload?.step_update?.step_type || "").toLowerCase() === "agent_response" &&
        String(payload?.step_update?.state || "").toUpperCase() === "ACTIVE";
      if (!isStreamingDelta) {
        turn.items.push(payload);
      }
      turn.notificationQueue = turn.notificationQueue
        .then(() => this.handleStreamEvent(payload, turn, procState))
        .catch((error) => {
          this.writeLog(`[agy-cli] error: event handling failed: ${sanitizeForLog(error?.message || error, 200)}`);
        });
      return;
    }

    // Even outside an active turn, adopt init metadata if it arrives early.
    if (payload?.event === "init") {
      this.handleInitEvent(payload);
    }
  }

  handleInitEvent(payload) {
    let modelChanged = false;
    if (typeof payload?.init?.model === "string" && payload.init.model.trim()) {
      const nextModel = payload.init.model.trim();
      if (nextModel !== this.sessionInfo?.model) {
        this.sessionInfo = {
          ...this.sessionInfo,
          model: nextModel,
        };
        modelChanged = true;
      }
    }
    const conversationId =
      payload?.conversation_id || payload?.init?.conversation_id || "";
    if (conversationId) {
      this.adoptSessionId(conversationId);
    }
    if (modelChanged && this.sessionId) {
      this.announceSession({ force: true });
    }
  }

  async handleStreamEvent(payload, turn, procState) {
    if (!payload || typeof payload !== "object" || turn.settled || this.closeRequested || this.closed) {
      return;
    }
    const eventType = String(payload.event || "").trim();
    if (eventType === "init") {
      this.handleInitEvent(payload);
      return;
    }

    if (eventType === "step_update") {
      await this.handleStepUpdateEvent(payload.step_update, turn);
      return;
    }

    if (eventType === "result") {
      await this.handleResultEvent(payload.result, turn, procState);
    }
  }

  async handleStepUpdateEvent(step, turn) {
    if (!step || typeof step !== "object" || turn.settled || this.closeRequested || this.closed) {
      return;
    }
    if (typeof step.conversation_id === "string" && step.conversation_id.trim()) {
      this.adoptSessionId(step.conversation_id);
    }

    const hasExplicitIndex = Number.isInteger(step.step_index) && step.step_index >= 0;
    if (hasExplicitIndex) {
      turn.firstStepIndex ??= step.step_index;
    }
    const state = String(step.state || "").trim().toUpperCase();
    const stepType = String(step.step_type || "").trim().toLowerCase();

    if (state === "DONE" && step.usage) {
      if (!hasExplicitIndex || !turn.countedUsageSteps.has(step.step_index)) {
        if (hasExplicitIndex) {
          turn.countedUsageSteps.add(step.step_index);
        }
        accumulateStepUsage(turn.stepUsage, step.usage);
      }
    }

    if (stepType === "agent_response") {
      const stepKey = hasExplicitIndex
        ? `idx:${step.step_index}`
        : (turn.activeUnindexedAgentKey ||= `unindexed:${++turn.syntheticStepSeq}`);
      const delta = typeof step.text_delta === "string" ? step.text_delta : "";
      const prev = turn.stepTextByIndex.get(stepKey) || "";
      const combined = prev + delta;
      turn.stepTextByIndex.set(stepKey, combined);

      if (state === "ACTIVE") {
        if (!turn.suppressReply) {
          let preview = turn.stepPreviewByIndex.get(stepKey);
          if (preview === undefined || prev.length < 240) {
            preview = sanitizeForLog(combined.slice(0, 240), 120) || undefined;
            turn.stepPreviewByIndex.set(stepKey, preview);
          }
          const now = Date.now();
          const previewChanged = preview !== turn.lastEmittedPreview;
          const shouldEmit =
            turn.lastActiveStatusAt === 0 ||
            (previewChanged && now - turn.lastActiveStatusAt >= ACTIVE_STATUS_THROTTLE_MS);
          if (shouldEmit) {
            turn.lastActiveStatusAt = now;
            turn.lastEmittedPreview = preview;
            await this.emitWorkingStatus(
              {
                phase: "message_aggregation",
                reply_in_progress: true,
                status_line: statusLineForPhase("message_aggregation"),
                reply_preview: preview,
              },
              turn.onProgress,
            );
          }
        }
        return;
      }

      if (state === "DONE") {
        turn.stepTextByIndex.delete(stepKey);
        turn.stepPreviewByIndex.delete(stepKey);
        if (!hasExplicitIndex) {
          turn.activeUnindexedAgentKey = "";
        }
        if (combined.trim()) {
          turn.fullText = combined;
          if (!turn.suppressReply && !turn.emittedStepKeys.has(stepKey)) {
            turn.emittedStepKeys.add(stepKey);
            turn.emittedAssistantMessage = true;
            turn.lastEmittedText = combined;
            turn.allEmittedText += combined;
            const preview = sanitizeForLog(combined.slice(0, 240), 120) || undefined;
            await this.emitWorkingStatus(
              {
                phase: "message_aggregation",
                reply_in_progress: true,
                status_line: statusLineForPhase("message_aggregation"),
                reply_preview: preview,
              },
              turn.onProgress,
            );
            await this.emitAssistantMessage(combined);
          }
        }
      }
      return;
    }

    if (stepType === "tool") {
      const toolName = String(step.tool_name || step.tool_info?.name || "tool").trim();
      const toolId = hasExplicitIndex
        ? `step-${step.step_index}`
        : state === "ACTIVE"
          ? (turn.activeUnindexedToolId ||= `tool-${++turn.syntheticStepSeq}`)
          : turn.activeUnindexedToolId || `tool-${toolName}`;
      const phase = toolPhaseForName(toolName);
      if (state === "ACTIVE") {
        const alreadyActive = Boolean(turn.activeTools?.has(toolId));
        if (!alreadyActive) {
          const toolInput = extractToolInputForStatus(step.tool_info);
          noteToolStarted(turn, toolId, toolName, toolInput);
          await this.emitWorkingStatus(
            {
              phase,
              reply_in_progress: true,
              status_line: statusLineForPhase(phase, toolName),
            },
            turn.onProgress,
          );
        }
      } else if (TERMINAL_TOOL_STATES.has(state)) {
        noteToolFinished(turn, toolId);
        if (!hasExplicitIndex && turn.activeUnindexedToolId === toolId) {
          turn.activeUnindexedToolId = "";
        }
        await this.emitWorkingStatus(
          {
            phase,
            reply_in_progress: true,
            status_line: statusLineForPhase(phase, toolName),
          },
          turn.onProgress,
        );
      }
      return;
    }

    if (stepType === "checkpoint") {
      if (state === "DONE" || (!state && !TERMINAL_TOOL_STATES.has(state))) {
        turn.sawCheckpoint = true;
      }
      await this.emitWorkingStatus(
        {
          phase: "context_compaction",
          reply_in_progress: true,
          status_line: statusLineForPhase("context_compaction"),
        },
        turn.onProgress,
      );
    }
  }

  async handleResultEvent(resultPayload, turn, procState) {
    if (turn.settled || this.closeRequested || this.closed) {
      return;
    }
    const res = resultPayload && typeof resultPayload === "object" ? resultPayload : {};
    if (typeof res.conversation_id === "string" && res.conversation_id.trim()) {
      this.adoptSessionId(res.conversation_id);
    }

    const numTurns = Number.isFinite(Number(res.num_turns)) ? Number(res.num_turns) : 0;
    const usage = buildNormalizedTurnUsage(
      turn.stepUsage,
      res.usage,
      this.lastCumulativeUsage,
      numTurns,
      { isResumedWithoutBaseline: Boolean(this.resumeSessionId && !this.lastCumulativeUsage) },
    );
    const cumulativeSnapshot = snapshotCumulativeUsage(res.usage);
    if (cumulativeSnapshot) {
      this.lastCumulativeUsage = cumulativeSnapshot;
    }
    this.lastTurnUsage = usage;

    const status = String(res.status || "").trim().toUpperCase();
    if (status === "INTERRUPTED" || status === "CANCELED" || turn.interruptRequested) {
      if (this.proc === procState) {
        this.proc = null;
      }
      void this.terminateProc(procState, { stdinGraceMs: 250 });
      this.trace(`turn interrupted status=${status || "INTERRUPTED"}`);
      turn.settle(
        createTurnError("Antigravity turn interrupted", {
          reason: "turn_interrupted",
          status,
          usage,
        }),
      );
      return;
    }

    if (status && status !== "SUCCESS") {
      if (this.proc === procState) {
        this.proc = null;
      }
      void this.terminateProc(procState, { stdinGraceMs: 250 });
      const rawErrorMessage =
        (typeof res.error === "string" && res.error.trim()) ||
        sanitizeForLog(procState.stderrTail.filter(Boolean).at(-1), 200) ||
        `Antigravity turn ended with status ${status}`;
      const errorMessage = sanitizeForLog(rawErrorMessage, 300) || `Antigravity turn failed (${status})`;
      this.trace(`error: turn failed status=${status}: ${errorMessage}`);
      this.maybeEmitAuthRequired([rawErrorMessage, ...procState.stderrTail]);
      turn.settle(
        createTurnError(errorMessage, {
          reason: "turn_failed",
          status,
          stderr: [...procState.stderrTail],
          usage,
        }),
      );
      return;
    }

    const structuredOutput =
      turn.hasJsonSchema && res.structured_output !== undefined ? res.structured_output : undefined;
    const responseText =
      structuredOutput !== undefined
        ? JSON.stringify(structuredOutput)
        : typeof res.response === "string" && res.response.length > 0
          ? res.response
          : turn.fullText;

    if (
      !turn.suppressReply &&
      responseText &&
      (!turn.emittedAssistantMessage ||
        (responseText.trim() !== turn.lastEmittedText.trim() &&
          // A turn with several replies reports all of them joined together.
          responseText.replace(/\s+/g, "") !== turn.allEmittedText.replace(/\s+/g, "")))
    ) {
      turn.emittedAssistantMessage = true;
      turn.lastEmittedText = responseText;
      await this.emitAssistantMessage(responseText);
    }

    turn.settle(null, {
      text: responseText || "",
      structuredOutput,
      usage,
      items: [...turn.items],
      sawCheckpoint: turn.sawCheckpoint,
    });
  }

  async interruptCurrentTurn() {
    const turn = this.currentTurn;
    if (!turn || turn.settled) {
      return false;
    }
    turn.interruptRequested = true;
    this.trace(`interrupt requested pid=${turn.child?.pid ?? "pre-spawn"}`);
    if (!turn.child) {
      turn.settle(
        createTurnError("Antigravity turn interrupted", {
          reason: "turn_interrupted",
        }),
      );
      return true;
    }
    try {
      turn.child.kill("SIGINT");
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Native `/compact` via Antigravity CLI's built-in `/compact [message]`
   * slash command. Emits a `checkpoint` step when prior conversation history
   * exists, or a short message when there is nothing to compact yet.
   *
   * @param {import("../shared.js").CompactRequest} [request]
   * @param {{ onProgress?: Function }} [options]
   * @returns {Promise<import("../shared.js").CompactResult>}
   */
  async runCompact(request = {}, { onProgress = null } = {}) {
    if (this.closeRequested || this.closed) {
      throw this.createSessionClosedError();
    }
    if (this.clearing) {
      throw createTurnError("Antigravity session is clearing", {
        reason: "turn_already_running",
      });
    }
    if (!this.sessionId || this.pendingHistorySeed) {
      return {
        compact: { status: "noop", instructionsApplied: false },
        usage: null,
        metadata: {},
      };
    }
    const instructions =
      typeof request?.instructions === "string" ? request.instructions.trim() : "";
    const prompt = instructions ? `/compact ${instructions}` : "/compact";
    const turnResult = await this.runTurn(prompt, {
      onProgress,
      suppressReply: true,
      jsonSchema: null,
    });
    const sawCheckpoint = turnResult?.metadata?.sawCheckpoint === true;
    const reply = String(turnResult?.text || "").trim();
    if (sawCheckpoint) {
      return {
        compact: {
          status: "compacted",
          instructionsApplied: Boolean(instructions),
        },
        usage: turnResult.usage,
        metadata: turnResult.metadata,
      };
    }
    if (/no prior conversation history|nothing to compact|conversation is empty/i.test(reply)) {
      return {
        compact: { status: "noop", instructionsApplied: false },
        usage: turnResult.usage,
        metadata: turnResult.metadata,
      };
    }
    throw createTurnError(
      `Antigravity compaction failed${reply ? `: ${sanitizeForLog(reply, 200)}` : ""}`,
      { reason: "compact_failed" },
    );
  }

  /**
   * Native `/clear`: tear down the active `agy` process and clear the bound
   * conversation ID so the next turn starts a fresh Antigravity conversation.
   *
   * @param {Record<string, unknown>} [request]
   * @param {{ onProgress?: Function }} [options]
   * @returns {Promise<import("../shared.js").ClearResult>}
   */
  async runClear(_request = {}, { onProgress = null } = {}) {
    if (this.closeRequested || this.closed) {
      throw this.createSessionClosedError();
    }
    if (this.currentTurn || this.clearing) {
      throw createTurnError("Antigravity turn already running", {
        reason: "turn_already_running",
      });
    }
    if (!this.sessionId && !this.proc && this.history.length === 0) {
      return { clear: { status: "noop" }, usage: null, metadata: {} };
    }
    this.clearing = true;
    try {
      await this.stopPersistentProcess();
      if (this.closeRequested || this.closed) {
        throw this.createSessionClosedError();
      }
      this.sessionId = "";
      this.resumeSessionId = "";
      this.history = [];
      this.pendingHistorySeed = false;
      this.sessionAnnounced = false;
      this.manualResumeReady = false;
      this.lastCumulativeUsage = null;
      this.lastTurnUsage = null;
      this.sessionInfo = {
        ...this.sessionInfo,
        sessionId: undefined,
        sessionIdDeferred: true,
      };
      this.emit("session", this.getSessionInfo());
      await this.emitWorkingStatus(
        {
          phase: "turn_completed",
          reply_in_progress: false,
          status_line: "Antigravity cleared context",
        },
        onProgress,
      );
      return {
        clear: { status: "cleared", sessionId: undefined },
        usage: null,
        metadata: { source: AGY_CLI_VARIANT },
      };
    } finally {
      this.clearing = false;
    }
  }

  async runOneShotSchemaTurn(effectivePrompt, jsonSchemaArg, turn) {
    // Close any live persistent process first so it isn't holding the same conversation.
    await this.stopPersistentProcess();
    if (this.closeRequested || this.closed) {
      throw this.createSessionClosedError();
    }
    if (turn.settled || turn.interruptRequested) {
      return;
    }

    let schemaFlagValue = jsonSchemaArg;
    let tempSchemaPath = "";
    if (jsonSchemaArg.length > INLINE_SCHEMA_MAX_CHARS) {
      tempSchemaPath = path.join(
        os.tmpdir(),
        `conductor-agy-schema-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
      );
      fs.writeFileSync(tempSchemaPath, jsonSchemaArg, { mode: 0o600 });
      schemaFlagValue = tempSchemaPath;
      turn.cleanupTempFiles.push(tempSchemaPath);
    }

    const args = this.buildStreamArgs({ jsonSchemaFlagValue: schemaFlagValue });
    const procState = this.createProcState(args, { isPersistent: false });
    turn.child = procState.child;
    turn.procState = procState;

    const userEvent = {
      event: "user",
      message: { content: effectivePrompt },
    };
    procState.child.stdin.write(`${JSON.stringify(userEvent)}\n`);
    procState.child.stdin.end();
  }

  async runTurn(
    promptText,
    {
      useInitialImages = false,
      media: mediaInput,
      contextFiles,
      onProgress = null,
      jsonSchema = undefined,
      suppressReply = false,
    } = {},
  ) {
    if (this.closeRequested || this.closed) {
      throw this.createSessionClosedError();
    }
    if (this.currentTurn || this.clearing) {
      throw createTurnError("Antigravity turn already running", {
        reason: "turn_already_running",
      });
    }

    const media = resolveTurnMedia(this.options, { useInitialImages, media: mediaInput });
    assertMediaCapabilities(media, this.backend, PROVIDER_MEDIA_CAPABILITIES[AGY_CLI_VARIANT]);

    const usedHistorySeed = this.pendingHistorySeed;
    let effectivePrompt =
      this.buildPrompt(promptText) ||
      (media.length ? this.buildPrompt(defaultPromptForMedia(media)) : "");
    effectivePrompt = appendContextFilesToPrompt(effectivePrompt, contextFiles).prompt;
    // agy stream-json input only accepts text blocks; its read_file tool loads images by path.
    effectivePrompt = appendContextFilesToPrompt(effectivePrompt, media).prompt;
    if (!effectivePrompt) {
      return buildEmptyTurnResult();
    }

    const effectiveSchema =
      jsonSchema !== undefined ? jsonSchema : (this.options.jsonSchema ?? null);
    const jsonSchemaArg = serializeJsonSchemaArg(effectiveSchema);

    this.announceSession();

    let timeoutId = null;
    let resolveTurn;
    let rejectTurn;
    const turnPromise = new Promise((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    // Prevent unhandledRejection if close()/interrupt settles before `await turnPromise`.
    turnPromise.catch(() => {});

    const currentTurn = {
      child: null,
      procState: null,
      fullText: "",
      lastEmittedText: "",
      allEmittedText: "",
      stepTextByIndex: new Map(),
      stepPreviewByIndex: new Map(),
      emittedStepKeys: new Set(),
      countedUsageSteps: new Set(),
      syntheticStepSeq: 0,
      activeUnindexedAgentKey: "",
      activeUnindexedToolId: "",
      lastActiveStatusAt: 0,
      lastEmittedPreview: undefined,
      stepUsage: createEmptyStepUsage(),
      emittedAssistantMessage: false,
      sawCheckpoint: false,
      hasJsonSchema: Boolean(jsonSchemaArg),
      suppressReply: Boolean(suppressReply),
      onProgress,
      items: [],
      cleanupTempFiles: [],
      settled: false,
      interruptRequested: false,
      lastActivityAt: Date.now(),
      notificationQueue: Promise.resolve(),
      settle(error, value = null) {
        if (currentTurn.settled) {
          return;
        }
        currentTurn.settled = true;
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (error) {
          rejectTurn(error);
          return;
        }
        resolveTurn(value);
      },
    };
    this.currentTurn = currentTurn;

    const scheduleTurnDeadline = () => {
      if (currentTurn.settled) {
        return;
      }
      const idleMs = Math.max(0, Date.now() - currentTurn.lastActivityAt);
      const remainingMs = this.turnDeadlineMs - idleMs;
      const waitMs =
        remainingMs > 0 ? Math.min(remainingMs, this.silentTurnProbeMs) : this.silentTurnProbeMs;
      timeoutId = setTimeout(() => {
        if (currentTurn.settled) {
          return;
        }
        const silentMs = Date.now() - currentTurn.lastActivityAt;
        if (silentMs >= this.silentTurnProbeMs) {
          currentTurn.notificationQueue = currentTurn.notificationQueue
            .then(() => this.syncTurnFromTranscript(currentTurn))
            .catch((error) => this.trace(`transcript sync failed: ${sanitizeForLog(error?.message, 200)}`));
        }
        // A pending tool means agy is waiting, not dead; a dead child settles the turn on exit.
        if (silentMs < this.turnDeadlineMs || currentTurn.activeTools?.size) {
          scheduleTurnDeadline();
          return;
        }
        const timedOutProc = currentTurn.procState;
        if (timedOutProc && this.proc === timedOutProc) {
          this.proc = null;
        }
        this.trace(
          `error: turn timed out after ${this.turnDeadlineMs}ms pid=${currentTurn.child?.pid ?? "none"}`,
        );
        if (timedOutProc) {
          void this.terminateProc(timedOutProc, { stdinGraceMs: 0 });
        } else {
          try {
            currentTurn.child?.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        const partialUsage = buildNormalizedTurnUsage(currentTurn.stepUsage, null, null, 0);
        if (partialUsage) {
          this.lastTurnUsage = partialUsage;
        }
        currentTurn.settle(
          createTurnError("Antigravity turn timed out", {
            reason: "turn_timeout",
            usage: partialUsage,
          }),
        );
      }, waitMs);
      if (typeof timeoutId.unref === "function") {
        timeoutId.unref();
      }
    };

    try {
      await this.emitWorkingStatus(
        {
          phase: "turn_started",
          reply_in_progress: true,
          status_line: statusLineForPhase("turn_started"),
        },
        onProgress,
      );

      if (this.closeRequested || this.closed) {
        throw this.createSessionClosedError();
      }
      if (currentTurn.settled || currentTurn.interruptRequested) {
        return await turnPromise;
      }

      scheduleTurnDeadline();

      if (jsonSchemaArg) {
        await this.runOneShotSchemaTurn(effectivePrompt, jsonSchemaArg, currentTurn);
      } else {
        const procState = this.ensurePersistentProcess();
        // Reset per-turn stderr buffer so earlier turn warnings cannot trigger false auth errors.
        procState.stderrTail.length = 0;
        currentTurn.child = procState.child;
        currentTurn.procState = procState;
        const userEvent = {
          event: "user",
          message: { content: effectivePrompt },
        };
        procState.child.stdin.write(`${JSON.stringify(userEvent)}\n`);
      }

      const result = await turnPromise;

      if (usedHistorySeed) {
        this.pendingHistorySeed = false;
      }
      if (!suppressReply) {
        this.history.push({ role: "user", content: String(promptText || "") });
        if (result?.text) {
          this.history.push({ role: "assistant", content: result.text });
        }
        if (this.history.length > MAX_HISTORY_ENTRIES) {
          this.history.splice(0, this.history.length - MAX_HISTORY_ENTRIES);
        }
      }

      currentTurn.activeTools?.clear();
      await this.emitWorkingStatus(
        {
          phase: "turn_completed",
          reply_in_progress: false,
          status_line: statusLineForPhase("turn_completed"),
        },
        onProgress,
      );

      return {
        text: result?.text || "",
        usage: result?.usage || null,
        ...(result?.structuredOutput !== undefined
          ? { structuredOutput: result.structuredOutput }
          : {}),
        items: result?.items || [],
        events: [],
        provider: this.backend,
        metadata: {
          source: AGY_CLI_VARIANT,
          sessionId: this.sessionId || undefined,
          ...(result?.structuredOutput !== undefined
            ? { structuredOutput: result.structuredOutput }
            : {}),
          ...(result?.sawCheckpoint ? { sawCheckpoint: true } : {}),
        },
      };
    } catch (error) {
      currentTurn.activeTools?.clear();
      if (!this.closeRequested && error?.reason !== "session_closed") {
        const isInterrupted =
          error?.reason === "turn_interrupted" || currentTurn.interruptRequested;
        const terminalPhase = isInterrupted ? "turn_interrupted" : "turn_failed";
        await this.emitWorkingStatus(
          {
            phase: terminalPhase,
            reply_in_progress: false,
            status_line: statusLineForPhase(terminalPhase),
            status_done_line: error?.message || statusLineForPhase(terminalPhase),
          },
          onProgress,
        );
      }
      throw error;
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      for (const tempFile of currentTurn.cleanupTempFiles) {
        try {
          fs.unlinkSync(tempFile);
        } catch {
          // best effort
        }
      }
      this.activeReplyTarget = "";
      if (this.currentTurn === currentTurn) {
        this.currentTurn = null;
      }
    }
  }

  async close() {
    if (this.closed) {
      return;
    }
    this.closeRequested = true;
    this.closed = true;
    const activeTurn = this.currentTurn;
    if (activeTurn && !activeTurn.settled) {
      activeTurn.settle(this.createSessionClosedError());
    }
    const procsToStop = new Set(this.liveProcs);
    if (this.proc) {
      procsToStop.add(this.proc);
      this.proc = null;
    }
    if (activeTurn?.procState) {
      procsToStop.add(activeTurn.procState);
    }
    await Promise.all(
      [...procsToStop].map((procState) =>
        this.terminateProc(procState, { stdinGraceMs: 0, sigtermGraceMs: SIGTERM_GRACE_MS }),
      ),
    );
  }
}
