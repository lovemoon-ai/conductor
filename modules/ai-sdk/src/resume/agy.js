import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildResumeContext,
  isExistingDirectory,
  normalizeProjectPathCandidate,
  normalizeSessionId,
  normalizeSessionTitle,
  pathExists,
  resolveHomeDir,
} from "./shared.js";

export const BACKEND = "agy";

const SQLITE_CLI_TIMEOUT_MS = 3000;
const SQLITE_BUSY_TIMEOUT_MS = 3000;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CONVERSATION_EXTENSIONS = [".db", ".pb"];
const STAT_BATCH_SIZE = 16;

export function isValidAgySessionId(value) {
  return typeof value === "string" && SAFE_SESSION_ID_RE.test(value);
}

export function buildCliArgs(sessionId) {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId || !isValidAgySessionId(normalizedSessionId)) {
    return [];
  }
  return ["--conversation", normalizedSessionId];
}

export function resolveAgyAppDataDir(options = {}) {
  const explicit =
    options.agyAppDataDir ||
    options.env?.AGY_APP_DATA_DIR ||
    (!options.homeDir ? process.env.AGY_APP_DATA_DIR : "");
  if (typeof explicit === "string" && explicit.trim()) {
    return explicit.trim();
  }
  const homeDir = resolveHomeDir(options);
  return path.join(homeDir, ".gemini", "antigravity-cli");
}

function resolveContainedConversationFile(conversationsDir, sessionId, ext) {
  if (!isValidAgySessionId(sessionId)) {
    return null;
  }
  const root = path.resolve(conversationsDir);
  const expectedName = `${sessionId}${ext}`;
  const resolved = path.resolve(root, expectedName);
  const rel = path.relative(root, resolved);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel) ||
    path.basename(resolved) !== expectedName
  ) {
    return null;
  }
  return resolved;
}

function parseWorkspaceUris(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map((uri) => {
        if (typeof uri !== "string" || !uri.trim()) {
          return "";
        }
        const trimmed = uri.trim();
        if (trimmed.startsWith("file://")) {
          try {
            return fileURLToPath(trimmed);
          } catch {
            return "";
          }
        }
        return trimmed;
      })
      .filter((candidate) => candidate && path.isAbsolute(candidate));
  } catch {
    return [];
  }
}

function clipPreviewText(text, maxLength = 2000) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
}

export function parseSqliteTimestampMs(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      return null;
    }
    // Unix epoch seconds vs milliseconds.
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  let raw = typeof value === "string" ? value.trim() : "";
  if (!raw) {
    return null;
  }
  // Strip Go monotonic clock suffix, e.g. "2026-12-30 14:59:41.69 +0000 UTC m=+0.123"
  raw = raw.replace(/\s+m=[+-]?[\d.]+$/, "");
  // Normalize Go " +0000 UTC" style offsets into ISO-8601.
  raw = raw.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+([+-]\d{2})(\d{2})(?:\s+\S+)?$/, "$1T$2$3:$4");
  if (!raw.includes("T") && /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/.test(raw)) {
    raw = raw.replace(" ", "T");
  }
  // Append Z to timezone-less SQLite UTC timestamps so Date.parse doesn't treat them as local time.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)) {
    raw = `${raw}Z`;
  }
  const parsed = Date.parse(raw);
  // Reject NaN and Go zero-time ("0001-01-01T00:00:00Z" => negative epoch ms).
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function isWalReadOnlyOpenError(error) {
  const errcode = Number(error?.errcode ?? error?.code);
  if (errcode === 14 || errcode === 8 || errcode === 264) {
    return true;
  }
  const msg = String(error?.message || error || "").toLowerCase();
  return (
    msg.includes("unable to open database file") ||
    msg.includes("readonly") ||
    msg.includes("cannot open")
  );
}

async function openNodeSqliteReadOnly(DatabaseSync, dbPath) {
  const openWith = (readOnly) => {
    const db = new DatabaseSync(dbPath, {
      readOnly,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    try {
      db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
      if (!readOnly) {
        db.exec("PRAGMA query_only = ON;");
      }
      return db;
    } catch (error) {
      try {
        db.close();
      } catch {
        // ignore
      }
      throw error;
    }
  };

  try {
    const db = openWith(true);
    // Probe with a cheap read to catch WAL -shm SQLITE_CANTOPEN/SQLITE_READONLY_RECOVERY early.
    db.prepare("PRAGMA table_info(conversation_summaries)").all();
    return db;
  } catch (error) {
    if (!isWalReadOnlyOpenError(error)) {
      throw error;
    }
    return openWith(false);
  }
}

function runSqliteCli(dbPath, sql, { useReadOnly = true } = {}) {
  const resolvedDbPath = path.resolve(dbPath);
  const args = useReadOnly
    ? ["-readonly", "-cmd", `.timeout ${SQLITE_BUSY_TIMEOUT_MS}`, "-json", resolvedDbPath, sql]
    : [
        "-cmd",
        `.timeout ${SQLITE_BUSY_TIMEOUT_MS}`,
        "-cmd",
        "PRAGMA query_only = ON;",
        "-json",
        resolvedDbPath,
        sql,
      ];
  return new Promise((resolve) => {
    try {
      execFile(
        "sqlite3",
        args,
        { timeout: SQLITE_CLI_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            resolve({ ok: false, error, stderr: String(stderr || "") });
            return;
          }
          const trimmed = String(stdout || "").trim();
          if (!trimmed) {
            resolve({ ok: true, rows: [] });
            return;
          }
          try {
            const parsed = JSON.parse(trimmed);
            resolve(
              Array.isArray(parsed)
                ? { ok: true, rows: parsed }
                : { ok: false, error: new Error("invalid sqlite3 json") },
            );
          } catch (parseErr) {
            resolve({ ok: false, error: parseErr });
          }
        },
      );
    } catch (syncError) {
      resolve({ ok: false, error: syncError });
    }
  });
}

async function querySummaryDbWithCli(dbPath, sql) {
  const first = await runSqliteCli(dbPath, sql, { useReadOnly: true });
  if (first.ok) {
    return first.rows;
  }
  if (isWalReadOnlyOpenError(first.error) || isWalReadOnlyOpenError(first.stderr)) {
    const second = await runSqliteCli(dbPath, sql, { useReadOnly: false });
    if (second.ok) {
      return second.rows;
    }
  }
  return null;
}

function buildSelectExpr(columns, name) {
  return columns.has(name) ? name : `NULL AS ${name}`;
}

function hexSqlText(value) {
  const hex = Buffer.from(String(value), "utf8").toString("hex");
  return `CAST(X'${hex}' AS TEXT)`;
}

async function loadNodeSqlite(options = {}) {
  if (options._forceSqliteCliFallback) {
    return null;
  }
  try {
    const mod = await import("node:sqlite");
    return typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
}

async function discoverTableColumnsWithCli(dbPath) {
  const infoRows = await querySummaryDbWithCli(dbPath, "PRAGMA table_info(conversation_summaries);");
  if (!Array.isArray(infoRows) || infoRows.length === 0) {
    return null;
  }
  return new Set(infoRows.map((row) => String(row?.name || "").trim()).filter(Boolean));
}

async function readConversationSummaryRow(dbPath, sessionId, options = {}) {
  if (!isValidAgySessionId(sessionId) || !(await pathExists(dbPath, "file"))) {
    return null;
  }

  const DatabaseSync = await loadNodeSqlite(options);
  if (DatabaseSync) {
    let db = null;
    try {
      db = await openNodeSqliteReadOnly(DatabaseSync, dbPath);
      const infoRows = db.prepare("PRAGMA table_info(conversation_summaries)").all();
      const columns = new Set(infoRows.map((row) => String(row?.name || "").trim()).filter(Boolean));
      if (!columns.has("conversation_id")) {
        return null;
      }
      const sql =
        `SELECT conversation_id, ${buildSelectExpr(columns, "workspace_uris")} ` +
        "FROM conversation_summaries WHERE conversation_id = ? LIMIT 1";
      const rows = db.prepare(sql).all(sessionId);
      return Array.isArray(rows) ? rows[0] || null : null;
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  const columns = await discoverTableColumnsWithCli(dbPath);
  if (!columns || !columns.has("conversation_id")) {
    return null;
  }
  const cliSql =
    `SELECT conversation_id, ${buildSelectExpr(columns, "workspace_uris")} ` +
    `FROM conversation_summaries WHERE conversation_id = ${hexSqlText(sessionId)} LIMIT 1;`;
  const cliRows = await querySummaryDbWithCli(dbPath, cliSql);
  return Array.isArray(cliRows) ? cliRows[0] || null : null;
}

function buildListQuery(columns, limitClause) {
  const selectParts = [
    "conversation_id",
    buildSelectExpr(columns, "title"),
    buildSelectExpr(columns, "preview"),
    buildSelectExpr(columns, "last_modified_time"),
    buildSelectExpr(columns, "workspace_uris"),
  ];
  const whereParts = [];
  // Keep bare `non_top_level = 0` predicate so SQLite uses idx_conversation_summaries_top_level_recency.
  if (columns.has("non_top_level")) {
    whereParts.push("non_top_level = 0");
  }
  if (columns.has("killed")) {
    whereParts.push("killed = 0");
  }
  const whereSql = whereParts.length > 0 ? ` WHERE ${whereParts.join(" AND ")}` : "";
  const orderSql = columns.has("last_modified_time")
    ? " ORDER BY last_modified_time DESC, conversation_id ASC"
    : " ORDER BY conversation_id ASC";
  return `SELECT ${selectParts.join(", ")} FROM conversation_summaries${whereSql}${orderSql} LIMIT ${limitClause}`;
}

async function listConversationSummaryRows(dbPath, limit, options = {}) {
  if (!(await pathExists(dbPath, "file"))) {
    return null;
  }
  const numericLimit = Number(limit);
  const safeLimit = Number.isFinite(numericLimit)
    ? Math.max(0, Math.min(Math.floor(numericLimit), 200))
    : 20;
  if (safeLimit === 0) {
    return [];
  }

  const DatabaseSync = await loadNodeSqlite(options);
  if (DatabaseSync) {
    let db = null;
    try {
      db = await openNodeSqliteReadOnly(DatabaseSync, dbPath);
      const infoRows = db.prepare("PRAGMA table_info(conversation_summaries)").all();
      const columns = new Set(infoRows.map((row) => String(row?.name || "").trim()).filter(Boolean));
      if (!columns.has("conversation_id")) {
        return null;
      }
      const sql = buildListQuery(columns, "?");
      return db.prepare(sql).all(safeLimit);
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  const columns = await discoverTableColumnsWithCli(dbPath);
  if (!columns || !columns.has("conversation_id")) {
    return null;
  }
  const cliSql = `${buildListQuery(columns, String(safeLimit))};`;
  return await querySummaryDbWithCli(dbPath, cliSql);
}

export async function findSessionPath(sessionId, options = {}) {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId || !isValidAgySessionId(normalizedSessionId)) {
    return null;
  }
  const appDataDir = resolveAgyAppDataDir(options);
  const conversationsDir = path.join(appDataDir, "conversations");
  for (const ext of CONVERSATION_EXTENSIONS) {
    const candidate = resolveContainedConversationFile(conversationsDir, normalizedSessionId, ext);
    if (candidate && (await pathExists(candidate, "file"))) {
      return candidate;
    }
  }
  return null;
}

export async function resolveResumeContext(sessionId, options = {}) {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId) {
    throw new Error("--resume requires a session id");
  }
  if (!isValidAgySessionId(normalizedSessionId)) {
    throw new Error(`Invalid --resume session id for agy: ${normalizedSessionId}`);
  }

  const appDataDir = resolveAgyAppDataDir(options);
  const sessionPath = await findSessionPath(normalizedSessionId, options);
  const summaryDbPath = path.join(appDataDir, "conversation_summaries.db");
  const summaryRow = await readConversationSummaryRow(summaryDbPath, normalizedSessionId, options);

  if (!sessionPath && !summaryRow) {
    throw new Error(`Invalid --resume session id for agy: ${normalizedSessionId}`);
  }

  const workspacePaths = parseWorkspaceUris(summaryRow?.workspace_uris);
  const cwdFromSession = workspacePaths[0] || "";
  const explicitCwd = normalizeProjectPathCandidate(options?.cwd);
  const cwd = cwdFromSession || explicitCwd;

  if (!cwd) {
    throw new Error(
      `Could not resolve workspace for Antigravity session ${normalizedSessionId}. Re-run from the original workspace.`,
    );
  }
  if (!(await isExistingDirectory(cwd))) {
    throw new Error(`Resume workspace path does not exist: ${cwd}`);
  }

  return buildResumeContext({
    provider: "agy",
    sessionId: normalizedSessionId,
    sessionPath: sessionPath || null,
    cwd,
    cwdSource: cwdFromSession ? "session" : "options_cwd",
  });
}

async function listConversationFilesSet(conversationsDir) {
  try {
    const entries = await fsp.readdir(conversationsDir, { withFileTypes: true });
    return new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  } catch {
    return new Set();
  }
}

function findSessionFileInSet(conversationsDir, fileSet, sessionId) {
  for (const ext of CONVERSATION_EXTENSIONS) {
    const fileName = `${sessionId}${ext}`;
    if (fileSet.has(fileName)) {
      return resolveContainedConversationFile(conversationsDir, sessionId, ext);
    }
  }
  return null;
}

/**
 * Lists local Antigravity CLI conversations, newest first.
 * Prefers `conversation_summaries.db` and falls back to scanning `conversations/*.{db,pb}`
 * only when the summary DB is absent or unreadable.
 */
export async function listSessions(options = {}) {
  const numericLimit = Number(options.limit ?? 20);
  const effectiveLimit = Number.isFinite(numericLimit) ? Math.max(0, Math.floor(numericLimit)) : 20;
  if (effectiveLimit === 0) {
    return [];
  }

  const appDataDir = resolveAgyAppDataDir(options);
  const conversationsDir = path.join(appDataDir, "conversations");
  const summaryDbPath = path.join(appDataDir, "conversation_summaries.db");

  const rows = await listConversationSummaryRows(summaryDbPath, effectiveLimit, options);
  if (Array.isArray(rows)) {
    if (rows.length === 0) {
      return [];
    }
    const fileSet = await listConversationFilesSet(conversationsDir);
    const sessions = [];
    for (const row of rows) {
      const sessionId = normalizeSessionId(row?.conversation_id);
      if (!sessionId || !isValidAgySessionId(sessionId)) {
        continue;
      }
      const sessionFilePath = findSessionFileInSet(conversationsDir, fileSet, sessionId);
      const workspaces = parseWorkspaceUris(row?.workspace_uris);
      const cwd = workspaces[0] || null;
      const title =
        normalizeSessionTitle(row?.title) || normalizeSessionTitle(row?.preview) || null;
      const previewText = clipPreviewText(row?.preview);
      const updatedAt = parseSqliteTimestampMs(row?.last_modified_time);
      sessions.push({
        sessionId,
        sessionFilePath,
        cwd,
        title,
        updatedAt,
        ...(previewText
          ? {
              preview: {
                firstUserMessage: previewText,
                firstReply: null,
                lastMessage: null,
              },
            }
          : {}),
      });
    }
    return sessions;
  }

  // Fallback: scan conversations/*.{db,pb} by mtime only when summary DB is absent/unreadable.
  let entries = [];
  try {
    entries = await fsp.readdir(conversationsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const fileNames = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
  const seenIds = new Set();
  const rawFiles = [];
  for (const ext of CONVERSATION_EXTENSIONS) {
    for (const name of fileNames) {
      if (!name.endsWith(ext)) {
        continue;
      }
      const sessionId = name.slice(0, -ext.length);
      if (!isValidAgySessionId(sessionId) || seenIds.has(sessionId)) {
        continue;
      }
      const resolved = resolveContainedConversationFile(conversationsDir, sessionId, ext);
      if (!resolved) {
        continue;
      }
      seenIds.add(sessionId);
      rawFiles.push({
        sessionId,
        filePath: resolved,
        walPath: ext === ".db" && fileNames.has(`${name}-wal`) ? `${resolved}-wal` : null,
      });
    }
  }

  const candidates = [];
  for (let i = 0; i < rawFiles.length; i += STAT_BATCH_SIZE) {
    const batch = rawFiles.slice(i, i + STAT_BATCH_SIZE);
    const settled = await Promise.all(
      batch.map(async ({ sessionId, filePath, walPath }) => {
        try {
          const stats = await fsp.stat(filePath);
          let mtimeMs = stats.mtimeMs;
          if (walPath) {
            try {
              const walStats = await fsp.stat(walPath);
              if (walStats.mtimeMs > mtimeMs) {
                mtimeMs = walStats.mtimeMs;
              }
            } catch {
              // ignore wal stat failure
            }
          }
          return {
            sessionId,
            sessionFilePath: filePath,
            cwd: null,
            title: null,
            updatedAt: Math.round(mtimeMs),
          };
        } catch {
          return null;
        }
      }),
    );
    for (const item of settled) {
      if (item) {
        candidates.push(item);
      }
    }
  }
  candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return candidates.slice(0, effectiveLimit);
}
