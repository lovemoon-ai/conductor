#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("1.6.6\n");
  process.exit(0);
}

if (args[0] === "usage") {
  process.stdout.write(
    `${JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      response: "",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.85,
                  reset_time: "2027-01-06T14:59:37Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.72,
                  reset_time: "2026-12-30T19:59:37Z",
                },
              ],
            },
          ],
        },
      },
    })}\n`,
  );
  process.exit(0);
}

function getFlagValue(flag) {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === flag) {
      return args[i + 1] ?? "";
    }
    if (token.startsWith(`${flag}=`)) {
      return token.slice(flag.length + 1);
    }
  }
  return "";
}

const conversationId = getFlagValue("--conversation") || `agy-conv-${randomUUID().slice(0, 8)}`;
const model = getFlagValue("--model") || "gemini-helium-low";
const jsonSchemaRaw = getFlagValue("--json-schema");
const printPrompt = getFlagValue("--print") || getFlagValue("-p") || getFlagValue("--prompt");
const inputFormat = getFlagValue("--input-format") || "text";

let stepIndex = 0;
let numTurns = 0;
let cumulativeInput = 0;
let cumulativeOutput = 0;
let cumulativeThinking = 0;
let cumulativeCacheRead = 0;
let interrupted = false;
let activeTimer = null;

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function emitInit() {
  emit({
    event: "init",
    conversation_id: conversationId,
    init: {
      model,
      cwd: process.cwd(),
      tools: ["run_command", "read_file", "edit_file"],
      permission_mode: args.includes("--dangerously-skip-permissions")
        ? "always-proceed"
        : "request-review",
    },
  });
}

async function handlePrompt(promptText) {
  numTurns += 1;
  emit({
    event: "step_update",
    step_update: {
      conversation_id: conversationId,
      step_index: stepIndex++,
      state: "DONE",
      step_type: "user_input",
    },
  });

  if (promptText.includes("[crash-nonzero]")) {
    process.stderr.write("fatal: authentication required; run `agy login`\n");
    process.exit(1);
  }

  if (promptText.includes("[crash-exit0]")) {
    process.exit(0);
  }

  if (promptText.includes("[hang]")) {
    await new Promise((resolve) => {
      activeTimer = setTimeout(resolve, 60_000);
    });
    return;
  }

  if (promptText.includes("[auth-error]")) {
    process.stderr.write("error: authentication required; run `agy login`\n");
    emit({
      event: "result",
      result: {
        conversation_id: conversationId,
        status: "ERROR",
        response: "",
        error: "authentication required; run `agy login`",
        duration_seconds: 0.01,
        num_turns: numTurns,
        usage: {
          input_tokens: cumulativeInput,
          output_tokens: cumulativeOutput,
          thinking_tokens: cumulativeThinking,
          cache_read_tokens: cumulativeCacheRead,
          total_tokens: cumulativeInput + cumulativeOutput,
        },
      },
    });
    process.exit(1);
  }

  if (promptText.includes("[wait-for-interrupt]")) {
    const toolStep = stepIndex++;
    emit({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: toolStep,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "sleep 600" },
        },
      },
    });
    await new Promise((resolve) => {
      activeTimer = setTimeout(resolve, 60_000);
    });
    return;
  }

  if (promptText.startsWith("/compact")) {
    if (promptText.includes("[compact-fail]")) {
      const respStep = stepIndex++;
      const msg = "Compaction unavailable due to server error.\n";
      emit({
        event: "step_update",
        step_update: {
          conversation_id: conversationId,
          step_index: respStep,
          state: "DONE",
          step_type: "agent_response",
          text_delta: msg,
        },
      });
      emit({
        event: "result",
        result: {
          conversation_id: conversationId,
          status: "SUCCESS",
          response: msg,
          duration_seconds: 0.02,
          num_turns: numTurns,
        },
      });
      return;
    }

    if (promptText.includes("[empty]")) {
      const respStep = stepIndex++;
      const msg = "There's no prior conversation history to compact yet.\n";
      emit({
        event: "step_update",
        step_update: {
          conversation_id: conversationId,
          step_index: respStep,
          state: "DONE",
          step_type: "agent_response",
          text_delta: msg,
          usage: {
            input_tokens: 100,
            output_tokens: 15,
            thinking_tokens: 0,
            cache_read_tokens: 0,
            total_tokens: 115,
          },
        },
      });
      cumulativeInput += 100;
      cumulativeOutput += 15;
      emit({
        event: "result",
        result: {
          conversation_id: conversationId,
          status: "SUCCESS",
          response: msg,
          duration_seconds: 0.05,
          num_turns: numTurns,
          usage: {
            input_tokens: cumulativeInput,
            output_tokens: cumulativeOutput,
            thinking_tokens: cumulativeThinking,
            cache_read_tokens: cumulativeCacheRead,
            total_tokens: cumulativeInput + cumulativeOutput,
          },
        },
      });
      return;
    }

    const cpStep = stepIndex++;
    const stepUsage = {
      input_tokens: 300,
      output_tokens: 80,
      thinking_tokens: 10,
      cache_read_tokens: 1200,
      total_tokens: 380,
    };
    cumulativeInput += stepUsage.input_tokens;
    cumulativeOutput += stepUsage.output_tokens;
    cumulativeThinking += stepUsage.thinking_tokens;
    cumulativeCacheRead += stepUsage.cache_read_tokens;
    emit({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: cpStep,
        state: "DONE",
        step_type: "checkpoint",
        duration_seconds: 0.12,
        usage: stepUsage,
      },
    });
    emit({
      event: "result",
      result: {
        conversation_id: conversationId,
        status: "SUCCESS",
        response: "",
        duration_seconds: 0.15,
        num_turns: numTurns,
        usage: {
          input_tokens: cumulativeInput,
          output_tokens: cumulativeOutput,
          thinking_tokens: cumulativeThinking,
          cache_read_tokens: cumulativeCacheRead,
          total_tokens: cumulativeInput + cumulativeOutput,
        },
      },
    });
    return;
  }

  // Like the real CLI: a pending timer holds back stdout while the transcript on disk keeps growing.
  if (promptText.includes("[background-timer]")) {
    const userStep = stepIndex - 1;
    const step = (fields) =>
      emit({ event: "step_update", step_update: { conversation_id: conversationId, ...fields } });
    const logsDir = path.join(
      process.env.AGY_APP_DATA_DIR,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
    );
    fs.mkdirSync(logsDir, { recursive: true });
    const rows = [
      { step_index: userStep - 1, type: "PLANNER_RESPONSE", status: "DONE", content: "OLD TURN" },
      { step_index: userStep, type: "USER_INPUT", status: "DONE", content: promptText },
      { step_index: userStep + 2, type: "PLANNER_RESPONSE", status: "DONE", content: "EARLY ANSWER" },
    ];
    step({ step_index: userStep + 1, state: "ACTIVE", step_type: "tool", tool_name: "schedule" });
    fs.writeFileSync(
      path.join(logsDir, "transcript_full.jsonl"),
      rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    step({ step_index: userStep + 1, state: "DONE", step_type: "tool", tool_name: "schedule" });
    step({ step_index: userStep + 2, state: "DONE", step_type: "agent_response", text_delta: "EARLY ANSWER\n" });
    step({ step_index: userStep + 3, state: "DONE", step_type: "agent_response", text_delta: "TIMER FIRED\n" });
    stepIndex = userStep + 4;
    emit({
      event: "result",
      result: {
        conversation_id: conversationId,
        status: "SUCCESS",
        response: "EARLY ANSWER\nTIMER FIRED\n",
        num_turns: numTurns,
      },
    });
    return;
  }

  if (promptText.includes("[with-tool]")) {
    const toolStep = stepIndex++;
    emit({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: toolStep,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "echo hi" },
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    emit({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: toolStep,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        duration_seconds: 0.02,
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "echo hi" },
          output: "hi\n",
        },
      },
    });
  }

  if (jsonSchemaRaw) {
    let schemaLoadedFromFile = false;
    if (fs.existsSync(jsonSchemaRaw)) {
      schemaLoadedFromFile = true;
    }
    const structured = {
      ok: true,
      prompt: promptText,
      model,
      conversationId,
      ...(schemaLoadedFromFile ? { schemaFromFile: true } : {}),
    };
    const serialized = `${JSON.stringify(structured)}\n`;
    const stepUsage = {
      input_tokens: 400,
      output_tokens: 40,
      thinking_tokens: 5,
      cache_read_tokens: 100,
      total_tokens: 440,
    };
    cumulativeInput += stepUsage.input_tokens;
    cumulativeOutput += stepUsage.output_tokens;
    cumulativeThinking += stepUsage.thinking_tokens;
    cumulativeCacheRead += stepUsage.cache_read_tokens;
    emit({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: stepIndex++,
        state: "DONE",
        step_type: "agent_response",
        text_delta: serialized,
        usage: stepUsage,
      },
    });
    emit({
      event: "result",
      result: {
        conversation_id: conversationId,
        status: "SUCCESS",
        response: serialized,
        structured_output: structured,
        duration_seconds: 0.05,
        num_turns: numTurns,
        usage: {
          input_tokens: cumulativeInput,
          output_tokens: cumulativeOutput,
          thinking_tokens: cumulativeThinking,
          cache_read_tokens: cumulativeCacheRead,
          total_tokens: cumulativeInput + cumulativeOutput,
        },
      },
    });
    return;
  }

  const respStep = stepIndex++;
  const replyText = `[agy:${model}:${conversationId}:turn${numTurns}] ${promptText}`;
  const half = Math.max(1, Math.floor(replyText.length / 2));
  const stepUsage = {
    input_tokens: 200,
    output_tokens: 30,
    thinking_tokens: 10,
    cache_read_tokens: numTurns > 1 ? 1000 : 0,
    total_tokens: 230,
  };
  cumulativeInput += stepUsage.input_tokens;
  cumulativeOutput += stepUsage.output_tokens;
  cumulativeThinking += stepUsage.thinking_tokens;
  cumulativeCacheRead += stepUsage.cache_read_tokens;

  emit({
    event: "step_update",
    step_update: {
      conversation_id: conversationId,
      step_index: respStep,
      state: "ACTIVE",
      step_type: "agent_response",
      text_delta: replyText.slice(0, half),
    },
  });
  emit({
    event: "step_update",
    step_update: {
      conversation_id: conversationId,
      step_index: respStep,
      state: "DONE",
      step_type: "agent_response",
      text_delta: `${replyText.slice(half)}\n`,
      duration_seconds: 0.04,
      ...(promptText.includes("[no-step-usage]") ? {} : { usage: stepUsage }),
    },
  });
  emit({
    event: "result",
    result: {
      conversation_id: conversationId,
      status: "SUCCESS",
      response: `${replyText}\n`,
      duration_seconds: 0.06,
      num_turns: numTurns,
      usage: {
        input_tokens: cumulativeInput,
        output_tokens: cumulativeOutput,
        thinking_tokens: cumulativeThinking,
        cache_read_tokens: cumulativeCacheRead,
        total_tokens: cumulativeInput + cumulativeOutput,
      },
    },
  });
}

process.on("SIGINT", () => {
  interrupted = true;
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  emit({
    event: "result",
    result: {
      conversation_id: conversationId,
      status: "INTERRUPTED",
      response: "",
      duration_seconds: 0.02,
      num_turns: numTurns,
      usage: {
        input_tokens: cumulativeInput,
        output_tokens: cumulativeOutput,
        thinking_tokens: cumulativeThinking,
        cache_read_tokens: cumulativeCacheRead,
        total_tokens: cumulativeInput + cumulativeOutput,
      },
    },
  });
  process.exit(130);
});

emitInit();

if (inputFormat === "stream-json") {
  const rl = readline.createInterface({ input: process.stdin });
  const queue = [];
  let processing = false;
  let closed = false;

  async function drain() {
    if (processing) return;
    processing = true;
    while (queue.length > 0 && !interrupted) {
      const line = queue.shift();
      const trimmed = String(line || "").trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        emit({
          event: "result",
          result: {
            conversation_id: conversationId,
            status: "ERROR",
            response: "",
            error: "invalid JSON line",
          },
        });
        process.exit(1);
      }
      if (msg.event !== "user") {
        continue;
      }
      const content =
        typeof msg.message?.content === "string"
          ? msg.message.content
          : Array.isArray(msg.message?.content)
            ? msg.message.content.map((b) => b?.text || "").join("")
            : "";
      await handlePrompt(content);
    }
    processing = false;
    if (closed && !interrupted) {
      process.exit(0);
    }
  }

  rl.on("line", (line) => {
    queue.push(line);
    void drain();
  });
  rl.on("close", () => {
    closed = true;
    if (!processing && !interrupted) {
      process.exit(0);
    }
  });
} else {
  await handlePrompt(printPrompt);
  process.exit(0);
}
