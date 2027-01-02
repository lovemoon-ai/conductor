import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createAiSession,
  findSessionPath,
  listSessionsForBackend,
  resolveResumeContext,
  summarizeTurnUsage,
} from "../src/index.js";
import { AgyCliSession, AGY_PROVIDER_VARIANT } from "../src/session-factory.js";
import { filterAgyBaseArgs } from "../src/providers/agy-cli-session.js";
import { parseSqliteTimestampMs } from "../src/resume/agy.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_AGY_CLI = path.resolve(__dirname, "..", "fixtures", "fake-agy-cli.js");
const FAKE_COMMAND = `${process.execPath} ${FAKE_AGY_CLI} --dangerously-skip-permissions`;
const logger = { log: () => {} };

function waitForWorkingStatus(session, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.off("working_status", onStatus);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for working_status`));
    }, timeoutMs);
    const onStatus = (status) => {
      if (predicate(status)) {
        clearTimeout(timer);
        session.off("working_status", onStatus);
        resolve(status);
      }
    };
    session.on("working_status", onStatus);
  });
}

describe("AgyCliSession", () => {
  it("streams multi-turn replies over a single persistent agy process and reports per-turn usage", async () => {
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      model: "gemini-helium-low",
      logger,
    });

    const assistantMessages = [];
    const sessionEvents = [];
    session.setSessionMessageHandler((payload) => {
      assistantMessages.push(payload);
    });
    session.on("session", (info) => {
      sessionEvents.push(info);
    });

    const turn1 = await session.runTurn("hello world");
    const firstPid = session.getSnapshot().pid;
    assert.ok(firstPid, "persistent process should stay alive after turn 1");
    assert.ok(session.threadId.startsWith("agy-conv-"));
    assert.equal(sessionEvents.length, 1);
    assert.equal(assistantMessages.length, 1);
    assert.deepEqual(turn1.events, [], "should not duplicate items into events over IPC");
    assert.match(turn1.text, /\[agy:gemini-helium-low:agy-conv-[^:]+:turn1\] hello world/);
    assert.deepEqual(summarizeTurnUsage(turn1.usage), {
      tokens: 230,
      inputTokens: 200,
      cachedInputTokens: 0,
    });

    const turn2 = await session.runTurn("second turn");
    assert.equal(session.getSnapshot().pid, firstPid, "turn 2 must reuse the persistent process");
    assert.equal(assistantMessages.length, 2);
    assert.match(turn2.text, /:turn2\] second turn/);
    assert.deepEqual(summarizeTurnUsage(turn2.usage), {
      tokens: 1230,
      inputTokens: 1200,
      cachedInputTokens: 1000,
    });

    const manual = session.buildManualResumeCommand();
    assert.match(manual, /^cd -- /);
    assert.match(manual, /--conversation=agy-conv-/);
    assert.equal(session.getSnapshot().provider, AGY_PROVIDER_VARIANT);

    await session.close();
  });

  it("extracts --model from commandLine and filters conflicting base args cleanly", async () => {
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: `${FAKE_COMMAND} --model gemini-4-neon-high`,
      logger,
    });
    assert.equal(session.threadOptions.model, "gemini-4-neon-high");
    assert.equal(session.getSessionInfo().model, "gemini-4-neon-high");

    assert.deepEqual(
      filterAgyBaseArgs(
        [
          "--print",
          "--dangerously-skip-permissions",
          "--prompt-interactive",
          "hi",
          "--conversation",
          "old",
          "--model",
          "m1",
          "--effort",
          "high",
        ],
        { overrideModel: true },
      ),
      ["--dangerously-skip-permissions", "--effort", "high"],
    );
    await session.close();
  });

  it("tracks active tool status during tool steps and clears it when done", async () => {
    const session = new AgyCliSession("antigravity", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });

    const observedActiveTools = [];
    session.setWorkingStatusHandler((status) => {
      if (status?.active_tool) {
        observedActiveTools.push(status.active_tool);
      }
    });

    const turn = await session.runTurn("run [with-tool]");
    assert.equal(session.backend, "agy");
    assert.match(turn.text, /run \[with-tool\]/);
    assert.ok(observedActiveTools.length >= 1);
    assert.equal(observedActiveTools[0].name, "run_command");
    assert.equal(observedActiveTools[0].summary, "echo hi");
    assert.equal(session.getCurrentTurnStatus()?.active_tool, undefined);

    await session.close();
  });

  it("supports structured output via stdin stream-json + --json-schema (inline and temp file) and populates metadata.structuredOutput", async () => {
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });

    await session.runTurn("seed turn");
    const convId = session.threadId;
    assert.ok(convId);

    const schema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    };
    const structuredTurn = await session.runTurn("return json", { jsonSchema: schema });
    assert.equal(session.threadId, convId);
    assert.deepEqual(structuredTurn.structuredOutput, {
      ok: true,
      prompt: "return json",
      model: "gemini-helium-low",
      conversationId: convId,
    });
    assert.deepEqual(structuredTurn.metadata.structuredOutput, structuredTurn.structuredOutput);
    assert.equal(JSON.parse(structuredTurn.text).ok, true);

    // Large schema (>16KB) spills to a temp file and cleans it up.
    const largeSchema = {
      type: "object",
      description: "x".repeat(20 * 1024),
      properties: { ok: { type: "boolean" } },
    };
    const largeTurn = await session.runTurn("large schema", { jsonSchema: largeSchema });
    assert.equal(largeTurn.metadata.structuredOutput?.schemaFromFile, true);

    // Follow-up normal turn transparently respawns persistent process with --conversation
    const followUp = await session.runTurn("after schema");
    assert.equal(session.threadId, convId);
    assert.match(followUp.text, new RegExp(convId));

    await session.close();
  });

  it("supports native /compact (noop, compacted, error, pendingHistorySeed, session jsonSchema) and /clear", async () => {
    const seededSession = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      initialHistory: [{ role: "user", content: "earlier context" }],
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      logger,
    });
    const seededCompact = await seededSession.runCompact();
    assert.equal(seededCompact.compact.status, "noop");
    assert.equal(seededSession.pendingHistorySeed, true, "noop compact must preserve history seed");
    await seededSession.close();

    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });
    const emitted = [];
    session.setSessionMessageHandler((payload) => emitted.push(payload));

    const noopClear = await session.runClear();
    assert.equal(noopClear.clear.status, "noop");

    const emptyCompact = await session.runCompact();
    assert.equal(emptyCompact.compact.status, "noop");

    await session.runTurn("establish context");
    const firstConvId = session.threadId;
    assert.equal(emitted.length, 1);

    const compactedNoInstr = await session.runCompact();
    assert.equal(compactedNoInstr.compact.status, "compacted");
    assert.equal(compactedNoInstr.compact.instructionsApplied, false);

    const compacted = await session.runCompact({ instructions: "focus on tests" });
    assert.equal(compacted.compact.status, "compacted");
    assert.equal(compacted.compact.instructionsApplied, true);
    assert.equal(emitted.length, 1, "/compact must not emit assistant messages");

    const serverNoop = await session.runCompact({ instructions: "[empty]" });
    assert.equal(serverNoop.compact.status, "noop");

    await assert.rejects(
      () => session.runCompact({ instructions: "[compact-fail]" }),
      (err) => err?.reason === "compact_failed",
    );

    const sessionEvents = [];
    session.on("session", (info) => sessionEvents.push(info));
    const cleared = await session.runClear();
    assert.equal(cleared.clear.status, "cleared");
    assert.equal(session.threadId, "");
    assert.equal(sessionEvents.at(-1)?.sessionIdDeferred, true);
    assert.equal(emitted.length, 1, "/clear must not emit assistant messages");

    await session.runTurn("fresh conversation");
    assert.ok(session.threadId);
    assert.notEqual(session.threadId, firstConvId);
    assert.equal(emitted.length, 2);

    await session.close();
  });

  it("interrupts an in-flight turn via SIGINT (event-driven), emits turn_interrupted without stale active_tool, and respawns", async () => {
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });

    assert.equal(await session.interruptCurrentTurn(), false, "idle interrupt returns false");

    await session.runTurn("initial");
    const convId = session.threadId;

    const terminalStatuses = [];
    session.on("working_status", (status) => {
      if (status?.reply_in_progress === false) {
        terminalStatuses.push(status);
      }
    });

    const toolActive = waitForWorkingStatus(
      session,
      (status) => status?.active_tool?.name === "run_command",
    );
    const pending = session.runTurn("[wait-for-interrupt] slow tool");
    await toolActive;

    const interrupted = await session.interruptCurrentTurn();
    assert.equal(interrupted, true);
    await assert.rejects(() => pending, (err) => err?.reason === "turn_interrupted");

    const lastTerminal = terminalStatuses.at(-1);
    assert.equal(lastTerminal?.phase, "turn_interrupted");
    assert.equal(lastTerminal?.active_tool, undefined, "terminal status must not leak active_tool");

    const recovered = await session.runTurn("continue after interrupt");
    assert.equal(session.threadId, convId);
    assert.match(recovered.text, /continue after interrupt/);

    await session.close();
  });

  it("times out hung turns, detaches dying child, and transparently recovers on next turn", async () => {
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });
    session.turnDeadlineMs = 120;

    await session.runTurn("before hang");
    const convId = session.threadId;

    await assert.rejects(
      () => session.runTurn("[hang] forever"),
      (err) => err?.reason === "turn_timeout",
    );

    const afterTimeout = await session.runTurn("after timeout");
    assert.equal(session.threadId, convId);
    assert.match(afterTimeout.text, /after timeout/);

    await session.close();
  });

  it("handles mid-turn crashes, exit-0 without result, ENOENT, and async notificationQueue draining on exit", async () => {
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });
    const authEvents = [];
    session.on("auth_required", (evt) => authEvents.push(evt));

    // Async workingStatusHandler ensures close-vs-notificationQueue ordering is exercised.
    session.setWorkingStatusHandler(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    await assert.rejects(
      () => session.runTurn("[auth-error] hi"),
      (err) => err?.reason === "turn_failed" && /authentication required/i.test(err.message),
    );
    assert.equal(authEvents.length, 1);

    await assert.rejects(
      () => session.runTurn("[crash-nonzero] boom"),
      (err) => err?.reason === "turn_failed" && /authentication required/i.test(err.message),
    );
    assert.equal(authEvents.length, 2);

    await assert.rejects(
      () => session.runTurn("[crash-exit0] silent"),
      (err) => err?.reason === "turn_failed" && /exited before returning/i.test(err.message),
    );

    await session.close();

    const missingBinSession = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: "/nonexistent/path/to/agy-missing-bin",
      logger,
    });
    await assert.rejects(
      () => missingBinSession.runTurn("hello"),
      (err) => err?.code === "ENOENT",
    );
    await missingBinSession.close();
  });

  it("computes per-turn deltas from cumulative result.usage when step_update omits usage", async () => {
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });

    const t1 = await session.runTurn("[no-step-usage] first");
    assert.deepEqual(summarizeTurnUsage(t1.usage), {
      tokens: 230,
      inputTokens: 200,
      cachedInputTokens: 0,
    });

    const t2 = await session.runTurn("[no-step-usage] second");
    assert.deepEqual(summarizeTurnUsage(t2.usage), {
      tokens: 1230,
      inputTokens: 1200,
      cachedInputTokens: 1000,
    });

    await session.close();
  });

  it("keeps waiting on a pending background tool and delivers the held-back reply early", async () => {
    const appDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-data-"));
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      env: { AGY_APP_DATA_DIR: appDataDir },
      logger,
    });
    await session.runTurn("warm up");
    session.turnDeadlineMs = 200;
    session.silentTurnProbeMs = 50;
    const messages = [];
    session.on("assistant_message", ({ text }) => {
      messages.push({ text: text.trim(), tool: session.getCurrentTurnStatus()?.active_tool?.name });
    });

    try {
      await session.runTurn("[background-timer]");
      assert.deepEqual(messages, [
        { text: "EARLY ANSWER", tool: "schedule" },
        { text: "TIMER FIRED", tool: undefined },
      ]);
    } finally {
      await session.close();
      await fsp.rm(appDataDir, { recursive: true, force: true });
    }
  });

  it("times out a silent turn that has no pending tool", async () => {
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });
    try {
      await session.runTurn("warm up");
      session.turnDeadlineMs = 200;
      session.silentTurnProbeMs = 50;
      await assert.rejects(
        () => session.runTurn("[hang]"),
        (err) => err?.reason === "turn_timeout",
      );
    } finally {
      await session.close();
    }
  });

  it("passes image media to agy as readable file paths", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-media-"));
    const pngPath = path.join(tmpDir, "tiny.png");
    fs.writeFileSync(pngPath, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    const session = new AgyCliSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });

    try {
      const media = [{ kind: "image", path: pngPath, mimeType: "image/png" }];
      const result = await session.runTurn("describe", { media });
      assert.match(result.text, /describe/);
      assert.ok(result.text.includes(`Path: ${pngPath}`));

      const imageOnly = await session.runTurn("", { media });
      assert.match(imageOnly.text, /Analyze the attached images\./);
      assert.ok(imageOnly.text.includes(`Path: ${pngPath}`));
    } finally {
      await session.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("works through the RemoteAiSession worker boundary and resets threadId on /clear", async () => {
    const session = createAiSession("agy", {
      cwd: process.cwd(),
      commandLine: FAKE_COMMAND,
      logger,
    });
    await session.readyPromise;

    const result = await session.runTurn("via worker");
    assert.match(result.text, /via worker/);
    assert.ok(session.threadId.startsWith("agy-conv-"));
    assert.equal(session.getSnapshot().capabilities.compact, true);
    assert.equal(session.getSnapshot().capabilities.clear, true);

    const cleared = await session.runClear();
    assert.equal(cleared.clear.status, "cleared");
    assert.equal(session.threadId, "", "RemoteAiSession.threadId must reset after /clear");
    assert.equal(session.getSessionInfo()?.sessionIdDeferred, true);

    await session.close();
  });
});

describe("agy resume module", () => {
  it("parses SQLite/Go timestamps cleanly and rejects Go zero-time", () => {
    assert.equal(parseSqliteTimestampMs("0001-01-01 00:00:00+00:00"), null);
    assert.equal(parseSqliteTimestampMs(""), null);
    assert.equal(parseSqliteTimestampMs(0), null);
    assert.equal(
      parseSqliteTimestampMs("2026-12-30 14:59:41"),
      Date.parse("2026-12-30T14:59:41Z"),
    );
    assert.equal(
      parseSqliteTimestampMs("2026-12-30 14:59:41.5 +0000 UTC m=+1.234"),
      Date.parse("2026-12-30T14:59:41.500Z"),
    );
    assert.equal(parseSqliteTimestampMs(1767106781), 1767106781000);
  });

  it("rejects path traversal session IDs and missing sessions", async () => {
    const tmpHome = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-resume-sec-"));
    const appDataDir = path.join(tmpHome, ".gemini", "antigravity-cli");
    await fsp.mkdir(path.join(appDataDir, "conversations"), { recursive: true });
    await fsp.writeFile(path.join(appDataDir, "conversation_summaries.db"), "", "utf8");

    try {
      assert.equal(
        await findSessionPath("agy", "../conversation_summaries", { homeDir: tmpHome }),
        null,
      );
      await assert.rejects(
        () => resolveResumeContext("agy", "../conversation_summaries", { homeDir: tmpHome }),
        /Invalid --resume session id for agy/,
      );
      await assert.rejects(
        () => resolveResumeContext("agy", "", { homeDir: tmpHome }),
        /--resume requires a session id/,
      );
      await assert.rejects(
        () => resolveResumeContext("agy", "nonexistent-id", { homeDir: tmpHome }),
        /Invalid --resume session id for agy/,
      );
    } finally {
      await fsp.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("finds conversation db, resolves workspace from WAL summary db, filters killed/subagent rows, and supports sqlite3 CLI fallback", async () => {
    const tmpHome = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-resume-home-"));
    const workspaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-resume-ws-"));
    const appDataDir = path.join(tmpHome, ".gemini", "antigravity-cli");
    const convDir = path.join(appDataDir, "conversations");
    await fsp.mkdir(convDir, { recursive: true });

    const sessionId = "11111111-2222-3333-4444-555555555555";
    const subagentId = "22222222-2222-3333-4444-555555555555";
    const convFile = path.join(convDir, `${sessionId}.db`);
    const subagentFile = path.join(convDir, `${subagentId}.db`);
    await fsp.writeFile(convFile, "", "utf8");
    await fsp.writeFile(subagentFile, "", "utf8");

    let hasNodeSqlite = false;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      hasNodeSqlite = true;
      const summaryDb = new DatabaseSync(path.join(appDataDir, "conversation_summaries.db"));
      summaryDb.exec("PRAGMA journal_mode = WAL;");
      summaryDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          title text NOT NULL DEFAULT "",
          preview text NOT NULL DEFAULT "",
          last_modified_time datetime NOT NULL,
          workspace_uris text NOT NULL,
          non_top_level numeric NOT NULL DEFAULT false,
          killed numeric NOT NULL DEFAULT false
        );
      `);
      const insert = summaryDb.prepare(
        "INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, non_top_level, killed) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      insert.run(
        sessionId,
        "Test Antigravity Session",
        "First user message preview",
        "2026-12-30 15:00:00+00:00",
        JSON.stringify([`file://${workspaceDir}`]),
        0,
        0,
      );
      insert.run(
        subagentId,
        "Subagent Task",
        "hidden",
        "2026-12-30 16:00:00+00:00",
        JSON.stringify([`file://${workspaceDir}`]),
        1,
        0,
      );
      summaryDb.close();
    } catch {
      // Older Node without node:sqlite
    }

    try {
      const found = await findSessionPath("agy", sessionId, { homeDir: tmpHome });
      assert.equal(found, convFile);

      const ctx = await resolveResumeContext("agy", sessionId, {
        homeDir: tmpHome,
        cwd: hasNodeSqlite ? undefined : workspaceDir,
      });
      assert.equal(ctx.provider, "agy");
      assert.equal(ctx.sessionId, sessionId);
      assert.equal(ctx.sessionPath, convFile);
      assert.equal(ctx.cwd, workspaceDir);

      const listed = await listSessionsForBackend("agy", { homeDir: tmpHome, limit: 10 });
      if (hasNodeSqlite) {
        assert.equal(listed.length, 1, "must exclude non_top_level subagents");
        assert.equal(listed[0].sessionId, sessionId);
        assert.equal(listed[0].title, "Test Antigravity Session");
        assert.equal(listed[0].cwd, workspaceDir);
        assert.equal(listed[0].preview?.firstUserMessage, "First user message preview");

        // Verify limit: 0 returns [] cleanly.
        assert.deepEqual(
          await listSessionsForBackend("agy", { homeDir: tmpHome, limit: 0 }),
          [],
        );

        // Verify sqlite3 CLI fallback path when node:sqlite is bypassed.
        const cliListed = await listSessionsForBackend("agy", {
          homeDir: tmpHome,
          limit: 10,
          _forceSqliteCliFallback: true,
        });
        assert.equal(cliListed.length, 1);
        assert.equal(cliListed[0].sessionId, sessionId);

        // If all rows are non_top_level/killed, listSessions must return [] (not leak files).
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(path.join(appDataDir, "conversation_summaries.db"));
        db.prepare("UPDATE conversation_summaries SET killed = 1").run();
        db.close();
        const emptyListed = await listSessionsForBackend("agy", { homeDir: tmpHome, limit: 10 });
        assert.deepEqual(emptyListed, []);
      }
    } finally {
      await fsp.rm(tmpHome, { recursive: true, force: true });
      await fsp.rm(workspaceDir, { recursive: true, force: true });
    }
  });
});
