import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { CodexAppServerSession } from "../src/providers/codex-app-server-session.js";
import { CodexExecSession } from "../src/providers/codex-exec-session.js";
import { KimiCliSession } from "../src/providers/kimi-cli-session.js";
import { KimiPrintSession } from "../src/providers/kimi-print-session.js";
import { ClaudeAgentSdkSession } from "../src/session-factory.js";
import { noteToolFinished, noteToolStarted } from "../src/shared.js";

const logger = { log: () => {} };

/** Fake CLI that prints each [delayMs, payload] in turn, then exits (or hangs). */
function fakeCli(t, steps, { hang = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turn-liveness-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "cli.mjs");
  fs.writeFileSync(
    file,
    `for (const [ms, payload] of ${JSON.stringify(steps)}) {
      await new Promise((resolve) => setTimeout(resolve, ms));
      console.log(JSON.stringify(payload));
    }
    ${hang ? "setTimeout(() => {}, 60000);" : ""}`,
  );
  return `${process.execPath} ${file}`;
}

describe("turn liveness: a pending tool is waiting, not dead", () => {
  for (const [name, Session] of [
    ["claude", ClaudeAgentSdkSession],
    ["codex app-server", CodexAppServerSession],
    ["kimi wire", KimiCliSession],
  ]) {
    it(`${name}: waits while a tool is pending, then times out once silent`, async () => {
      const session = new Session(name.split(" ")[0], { cwd: process.cwd(), logger });
      session.turnDeadlineMs = 60;
      const turn = {};
      session.currentTurn = turn;
      session.touchTurnActivity();
      noteToolStarted(turn, "t1", "Bash", "sleep 999");
      const guard = session.createTurnTimeoutGuard();
      let reason = "";
      guard.promise.catch((error) => {
        reason = error.reason;
      });

      await sleep(300);
      assert.equal(reason, "");

      noteToolFinished(turn, "t1");
      await sleep(300);
      assert.equal(reason, "turn_timeout");
      guard.cleanup();
      session.currentTurn = null;
    });
  }

  it("claude: waits while a background turn's tool is pending", async () => {
    const session = new ClaudeAgentSdkSession("claude", { cwd: process.cwd(), logger });
    session.turnDeadlineMs = 60;
    session.currentTurn = {};
    const backgroundTurn = {};
    noteToolStarted(backgroundTurn, "t1", "Bash", "sleep 999");
    session.liveQuery = { backgroundTurn };
    session.touchTurnActivity();
    const guard = session.createTurnTimeoutGuard();
    let timedOut = false;
    guard.promise.catch(() => {
      timedOut = true;
    });
    await sleep(300);
    assert.equal(timedOut, false);
    guard.cleanup();
    session.currentTurn = null;
    session.liveQuery = null;
  });

  it("claude: a tool result restarts the idle clock", async () => {
    const session = new ClaudeAgentSdkSession("claude", { cwd: process.cwd(), logger });
    session.currentTurnActivityAt = 1;
    await session.handleSdkMessage(
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } },
      session.createTurnState(),
      {},
    );
    assert.ok(session.currentTurnActivityAt > 1);
  });

  it("codex app-server: a completed command restarts the idle clock", async () => {
    const session = new CodexAppServerSession("codex", { cwd: process.cwd(), logger });
    session.currentTurn = { turnId: "", activeAssistantMessageId: "" };
    session.currentTurnActivityAt = 1;
    await session.handleNotification("item/completed", { item: { type: "commandExecution", id: "i1" } });
    assert.ok(session.currentTurnActivityAt > 1);
    session.currentTurn = null;
  });

  const execItem = (type) => ({ type, item: { type: "command_execution", id: "i1", command: "sleep 1" } });

  it("codex exec: neither a busy turn nor a long command is killed", async (t) => {
    const busy = Array.from({ length: 8 }, () => [200, { type: "turn.progress" }]);
    const commandLine = fakeCli(t, [...busy, [0, execItem("item.started")], [1500, execItem("item.completed")]]);
    const session = new CodexExecSession("codex", { cwd: process.cwd(), logger, commandLine });
    session.turnDeadlineMs = 800;
    const result = await session.runTurn("work");
    assert.equal(result.events.length, 10);
    await session.close();
  });

  it("codex exec: a silent turn still times out", async (t) => {
    const commandLine = fakeCli(t, [[0, { type: "turn.started" }]], { hang: true });
    const session = new CodexExecSession("codex", { cwd: process.cwd(), logger, commandLine });
    session.turnDeadlineMs = 400;
    await assert.rejects(session.runTurn("work"), (error) => error.reason === "turn_timeout");
    await session.close();
  });

  it("kimi print: finds a running tool that stdout has not reported yet", async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kimi-home-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const cli = path.join(home, "cli.mjs");
    // Like kimi 2.10: the call is logged when it starts, printed when it ends.
    fs.writeFileSync(
      cli,
      `import fs from "node:fs";
      const dir = process.env.KIMI_CODE_HOME + "/sessions/wd_x/session_1";
      fs.mkdirSync(dir + "/presence", { recursive: true });
      fs.mkdirSync(dir + "/agents/main", { recursive: true });
      fs.writeFileSync(dir + "/presence/" + process.pid + "-abc.json", "{}");
      // Left behind by a crashed kimi whose pid this process reuses.
      const stale = process.env.KIMI_CODE_HOME + "/sessions/wd_a/session_0";
      fs.mkdirSync(stale + "/presence", { recursive: true });
      fs.mkdirSync(stale + "/agents/main", { recursive: true });
      fs.writeFileSync(stale + "/presence/" + process.pid + "-old.json", "{}");
      fs.utimesSync(stale + "/presence/" + process.pid + "-old.json", 1, 1);
      const event = (event) => ({ type: "context.append_loop_event", event });
      fs.writeFileSync(dir + "/agents/main/wire.jsonl", [
        { type: "turn.prompt" },
        event({ type: "tool.call", toolCallId: "killed-earlier", name: "Bash", args: {} }),
        { type: "turn.prompt" },
        event({ type: "tool.call", toolCallId: "k1", name: "Bash", args: { command: "sleep 99" } }),
      ].map((row) => JSON.stringify(row) + "\\n").join(""));
      fs.writeFileSync(stale + "/agents/main/wire.jsonl",
        JSON.stringify(event({ type: "tool.call", toolCallId: "dead", name: "Bash", args: { command: "dead" } })));
      const print = (row) => console.log(JSON.stringify(row));
      setTimeout(() => {
        print({ role: "assistant", tool_calls: [{ id: "k1", function: { name: "Bash", arguments: "{}" } }] });
        print({ role: "tool", tool_call_id: "k1", content: "ok" });
        print({ role: "assistant", content: "FINISHED" });
      }, 2500);`,
    );
    const session = new KimiPrintSession("kimi", {
      cwd: process.cwd(),
      logger,
      commandLine: `${process.execPath} ${cli}`,
      kimiCliMode: "prompt",
      env: { KIMI_CODE_HOME: home },
    });
    session.turnDeadlineMs = 1000;
    session.silentTurnProbeMs = 300;
    const turn = session.runTurn("work");
    await sleep(1800);
    assert.equal(session.getCurrentTurnStatus().active_tool?.summary, "sleep 99");
    assert.equal(session.currentTurn.activeTools.size, 1);
    assert.match((await turn).text, /FINISHED/);
    await session.close();
  });

  it("kimi print: output that arrives while the session log is read counts as activity", async (t) => {
    const commandLine = fakeCli(t, [
      [0, { role: "assistant", content: "ONE" }],
      [800, { role: "assistant", content: "TWO" }],
      [500, { role: "assistant", content: "FINISHED" }],
    ]);
    const session = new KimiPrintSession("kimi", { cwd: process.cwd(), logger, commandLine, kimiCliMode: "prompt" });
    session.turnDeadlineMs = 600;
    session.silentTurnProbeMs = 500;
    session.syncToolsFromSessionLog = async () => {
      await sleep(400);
      return 0;
    };
    assert.match((await session.runTurn("work")).text, /FINISHED/);
    await session.close();
  });

  it("kimi print: a long tool call is not killed", async (t) => {
    const commandLine = fakeCli(t, [
      [0, { role: "assistant", tool_calls: [{ id: "k1", function: { name: "Shell", arguments: "{}" } }] }],
      [1800, { role: "tool", tool_call_id: "k1", content: "ok" }],
      [0, { role: "assistant", content: "FINISHED" }],
    ]);
    const session = new KimiPrintSession("kimi", { cwd: process.cwd(), logger, commandLine, kimiCliMode: "prompt" });
    session.turnDeadlineMs = 800;
    const result = await session.runTurn("work");
    assert.match(result.text, /FINISHED/);
    await session.close();
  });
});
