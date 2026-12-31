#!/usr/bin/env node

/**
 * conductor task — entity-oriented task management.
 *
 * Subcommands:
 *   list [--project ...] [--issue <id>] [--status ...] [--include-moved]
 *   list --archived [--search <text>] [--all-projects] [--page N]
 *   create --title <title> [--prompt <prompt>] [--backend <backend>]
 *          [--parent-task-id <id>] [--project ...]
 *   show <id>
 *   group [<id>]
 *   send <id> [<message>] [--stdin] [--from-file FILE] [--metadata-json '{...}']
 *   insert <id> [<message>] [--stdin] [--from-file FILE] [--target-reply-to <msg-id>]
 *   messages <id> [--limit N] [--before <msg-id>]
 *   schedule list <id>
 *   schedule create <id> [<message>] (--delay 10m | --at ISO | --every 1h)
 *   schedule delete <id> <schedule-id>
 *   schedule update <id> <schedule-id> [<message>] [--delay|--at|--every ...]
 *   stop <id> | interrupt <id> [--target-reply-to <msg-id>]
 *   restart <id> [--strategy inplace|new_task] [--backend] [--refresh-session]
 *           [--daemon-host <h>] [--code-host <h>] [--first-message <text> [--new-worktree]]
 *   delete <id> --yes [--permanent] | archive <id> | unarchive <id> [--daemon-host <h>]
 *   rename <id> <title> | pin <id> | unpin <id> | labels <id> [<label-id>...] [--clear]
 *   move <id> [<project>] [--back] | share <id> | unshare <id> | shared <token|link>
 *   preview <id> <path>
 *   transcribe <audio.wav|mp3> [--language <tag>]
 *   speak <text> [-o FILE|-]
 *   persistent <id> [--enable|--disable] [--instructions ...] [--summary ...]
 *   round end <id> | round start <id> [<message>] [--backend] [--daemon-host] [--worktree inherit|new|none]
 *   cleanup-worktree <id> | terminal open|close|show <id>
 *   attachment download <id> <attachment-id> [-o FILE|DIR|-]
 *   resume --daemon-host <h> --backend <b> --session <id> [--session-file <p>] [--title] [--prompt]
 *
 *   create also takes: --daemon-host, --agent <name>[:backend] (repeatable; first
 *   is the worker), --global-backend <backend>@<host>, --worktree, --persistent
 *   send also takes: --attach FILE (repeatable)
 *   messages also takes: --follow [--interval <sec>] [--until-idle]
 *   list also takes (without --archived): --all-projects, --project-ids a,b
 *
 * Global flags supported on every write subcommand:
 *   --json, --dry-run, --project, --config-file
 */

import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import yargs from "yargs/yargs";
import { hideBin } from "yargs/helpers";

import {
  EXIT,
  buildApis,
  buildAuditMetadata,
  emitDryRun,
  exitCodeForError,
  makeDryRunPayload,
  pad,
  printJson,
  printPretty,
  readMessageInput,
  reportError,
  resolveProject,
} from "../src/entity-helpers.js";
import * as extra from "../src/task-commands.js";

const isMainModule = (() => {
  const currentFile = fileURLToPath(import.meta.url);
  const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entryFile === currentFile;
})();

function buildBaseUrl(config) {
  const raw = (config?.backendUrl || "").replace(/\/+$/, "");
  return raw || "http://localhost";
}

function taskAsObject(task) {
  if (!task) return null;
  if (typeof task.asObject === "function") return task.asObject();
  return {
    id: task.id,
    projectId: task.projectId,
    secondProjectId: task.secondProjectId ?? null,
    issueId: task.issueId ?? null,
    title: task.title,
    status: task.status,
    backendType: task.backendType,
    sessionId: task.sessionId,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    grouping: task.grouping ?? undefined,
  };
}

function parseStatusList(value) {
  if (!value) return undefined;
  return String(value)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseMetadataJson(value) {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(String(value));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("must be a JSON object");
    }
    return parsed;
  } catch (err) {
    const e = new Error(`Invalid --metadata-json: ${err instanceof Error ? err.message : String(err)}`);
    e.code = "ARGS";
    throw e;
  }
}

function parseDuration(value, label) {
  const raw = String(value ?? "").trim().toLowerCase();
  const match = raw.match(/^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/);
  if (!match) {
    const err = new Error(`${label} must look like 10m, 2h, 10 minutes, or 2 hours`);
    err.code = "ARGS";
    throw err;
  }
  const amount = Number.parseInt(match[1], 10);
  if (!Number.isInteger(amount) || amount <= 0) {
    const err = new Error(`${label} must be a positive duration`);
    err.code = "ARGS";
    throw err;
  }
  return {
    amount,
    unit: match[2].startsWith("h") ? "hour" : "minute",
  };
}

function parseFutureIso(value, label) {
  const raw = String(value ?? "").trim();
  const date = new Date(raw);
  if (!raw || !Number.isFinite(date.getTime())) {
    const err = new Error(`${label} must be a valid date/time string`);
    err.code = "ARGS";
    throw err;
  }
  return date.toISOString();
}

function parsePositiveIntegerOption(value, label) {
  if (value === undefined || value === null) return undefined;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    const err = new Error(`${label} must be a positive integer`);
    err.code = "ARGS";
    throw err;
  }
  return parsed;
}

function parseScheduleOptions(argv) {
  const modes = [
    argv.delay !== undefined ? "delay" : null,
    argv.at !== undefined ? "at" : null,
    argv.every !== undefined ? "every" : null,
  ].filter(Boolean);
  if (modes.length !== 1) {
    const err = new Error("Provide exactly one schedule mode: --delay, --at, or --every");
    err.code = "ARGS";
    throw err;
  }

  if (argv.delay !== undefined) {
    const parsed = parseDuration(argv.delay, "--delay");
    return {
      mode: "delay",
      amount: parsed.amount,
      unit: parsed.unit,
    };
  }

  if (argv.at !== undefined) {
    return {
      mode: "at",
      sendAt: parseFutureIso(argv.at, "--at"),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }

  const parsed = parseDuration(argv.every, "--every");
  const stop = {
    stopWhenTaskNotRunning: !argv.keepWhenTaskStopped,
  };
  const maxRuns = parsePositiveIntegerOption(argv.maxRuns, "--max-runs");
  const maxSkips = parsePositiveIntegerOption(argv.maxSkips, "--max-skips");
  if (maxRuns !== undefined) {
    stop.maxRuns = maxRuns;
  }
  if (maxSkips !== undefined) {
    stop.maxSkips = maxSkips;
  }
  if (argv.stopAt !== undefined) {
    stop.stopAt = parseFutureIso(argv.stopAt, "--stop-at");
  }

  return {
    mode: "interval",
    every: parsed.amount,
    unit: parsed.unit,
    condition: argv.ifIdle ? "ai_idle" : "none",
    stop,
  };
}

function scheduledMessageAsObject(schedule) {
  if (!schedule) return null;
  if (typeof schedule.asObject === "function") return schedule.asObject();
  return {
    id: schedule.id,
    taskId: schedule.taskId ?? schedule.task_id,
    sourceMessageId: schedule.sourceMessageId ?? schedule.source_message_id ?? null,
    content: schedule.content,
    kind: schedule.kind,
    condition: schedule.condition,
    status: schedule.status,
    nextRunAt: schedule.nextRunAt ?? schedule.next_run_at,
    runCount: schedule.runCount ?? schedule.run_count ?? 0,
    skipCount: schedule.skipCount ?? schedule.skip_count ?? 0,
    failureCount: schedule.failureCount ?? schedule.failure_count ?? 0,
    maxRuns: schedule.maxRuns ?? schedule.max_runs ?? null,
    maxSkips: schedule.maxSkips ?? schedule.max_skips ?? null,
    stopAt: schedule.stopAt ?? schedule.stop_at ?? null,
    lastRunAt: schedule.lastRunAt ?? schedule.last_run_at ?? null,
    lastError: schedule.lastError ?? schedule.last_error ?? null,
    createdAt: schedule.createdAt ?? schedule.created_at ?? null,
    updatedAt: schedule.updatedAt ?? schedule.updated_at ?? null,
  };
}

function formatContentPreview(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= 60) return text;
  return `${text.slice(0, 57)}...`;
}

// "from <project>" for tasks moved into `projectId`, "to <project>" for tasks
// moved out of it, "" otherwise. Project names are only fetched when needed.
async function buildMovedLabels(apis, projectId, tasks) {
  const moved = tasks.map((task) => {
    if (task.secondProjectId === projectId && task.projectId !== projectId) {
      return { dir: "from", id: task.projectId };
    }
    if (task.projectId === projectId && task.secondProjectId && task.secondProjectId !== projectId) {
      return { dir: "to", id: task.secondProjectId };
    }
    return null;
  });
  const names = new Map();
  if (moved.some(Boolean)) {
    for (const p of await apis.projects.listProjects({ includeHidden: true })) {
      names.set(p.id, p.daemonHost ? `${p.name ?? p.id}@${p.daemonHost}` : (p.name ?? p.id));
    }
  }
  return moved.map((m) => (m ? `${m.dir} ${names.get(m.id) ?? m.id}` : ""));
}

// Archived (achieved) tasks come from a separate search endpoint: 10 per page,
// matched against title and transcript, newest-archived first.
async function handleArchivedList(argv, deps, apis) {
  const project = argv.allProjects
    ? null
    : await resolveProject(apis, { env: deps.env, cwd: deps.cwd, project: argv.project });
  const result = await apis.apiClient.listAchievedTasks({
    query: argv.search,
    projectId: project?.id,
    page: argv.page,
  });
  if (argv.json) {
    printJson(deps.stdout, result);
    return EXIT.OK;
  }
  if (result.tasks.length === 0) {
    printPretty(deps.stdout, "(no archived tasks)");
    return EXIT.OK;
  }
  const projectWidth = Math.max(7, ...result.tasks.map((task) => String(task.projectName ?? "").length));
  printPretty(deps.stdout, `${pad("ID", 36)} ${pad("ARCHIVED", 10)} ${pad("PROJECT", projectWidth)} TITLE`);
  for (const task of result.tasks) {
    printPretty(
      deps.stdout,
      `${pad(task.id, 36)} ${pad(String(task.achievedAt ?? "").slice(0, 10), 10)} ${pad(task.projectName ?? "", projectWidth)} ${task.title ?? ""}`,
    );
    if (task.snippet) printPretty(deps.stdout, `    ${task.snippet}`);
  }
  if (result.totalPages > 1) {
    printPretty(deps.stdout, `Page ${result.page}/${result.totalPages} (${result.total} archived tasks); use --page for more.`);
  }
  return EXIT.OK;
}

async function handleList(argv, deps) {
  // Validated here rather than with yargs implies/conflicts: those count the
  // boolean defaults as "set", and the parser's fail() does not stop the handler.
  let argsProblem = null;
  if (!argv.archived && (argv.search !== undefined || argv.page !== undefined)) {
    argsProblem = "--search and --page require --archived";
  } else if (!argv.archived && (argv.allProjects || argv.projectIds) && (argv.project || argv.issue || argv.includeMoved)) {
    argsProblem = "--all-projects / --project-ids cannot be combined with --project, --issue, or --include-moved";
  } else if (argv.allProjects && argv.projectIds) {
    argsProblem = "Pass either --all-projects or --project-ids, not both";
  } else if (argv.archived && argv.projectIds) {
    argsProblem = "--project-ids cannot be combined with --archived (use --all-projects)";
  } else if (argv.archived && (argv.issue || argv.status || argv.includeMoved || (argv.allProjects && argv.project))) {
    argsProblem = "--archived cannot be combined with --issue, --status, --include-moved, or --project with --all-projects";
  }
  if (argsProblem) {
    const err = new Error(argsProblem);
    err.code = "ARGS";
    throw err;
  }
  if (!argv.archived && (argv.allProjects || argv.projectIds)) return extra.handleMultiProjectList(argv, deps);
  const apis = await buildApis(deps);
  if (argv.archived) return handleArchivedList(argv, deps, apis);
  const project = await resolveProject(apis, { env: deps.env, cwd: deps.cwd, project: argv.project });
  const list = await apis.tasks.listTasks({
    projectId: project.id,
    issueId: argv.issue ? String(argv.issue) : undefined,
    status: parseStatusList(argv.status),
    includeMoved: argv.includeMoved,
  });
  const objects = (Array.isArray(list) ? list : []).map(taskAsObject);
  if (argv.json) {
    printJson(deps.stdout, objects);
    return EXIT.OK;
  }
  if (objects.length === 0) {
    printPretty(deps.stdout, "(no tasks)");
    return EXIT.OK;
  }
  const movedLabels = argv.includeMoved ? await buildMovedLabels(apis, project.id, objects) : null;
  const movedWidth = movedLabels ? Math.max(5, ...movedLabels.map((label) => label.length)) : 0;
  const movedCol = (label) => (movedLabels ? `${pad(label, movedWidth)} ` : "");
  printPretty(deps.stdout, `${pad("ID", 24)} ${pad("STATUS", 12)} ${movedCol("MOVED")}TITLE`);
  objects.forEach((task, i) => {
    printPretty(
      deps.stdout,
      `${pad(task.id, 24)} ${pad(task.status, 12)} ${movedCol(movedLabels?.[i] ?? "")}${task.title ?? ""}`,
    );
  });
  return EXIT.OK;
}

async function handleCreate(argv, deps) {
  // Removed flag: an unknown argument only warns, and would start a plain local task.
  if (argv.remoteWorktree !== undefined) {
    const err = new Error(
      "--remote-worktree was removed. Create the task in the project on the daemon that holds the code, "
        + "with --global-backend <backend>@<ai-host> --worktree: the host now names the daemon that runs the AI, "
        + "not the one that holds the code.",
    );
    err.code = "ARGS";
    throw err;
  }
  const apis = await buildApis(deps);
  const project = await resolveProject(apis, {
    env: deps.env,
    cwd: deps.cwd,
    project: argv.project,
  });
  const title = String(argv.title ?? "").trim();
  if (!title) {
    const err = new Error("--title must not be empty");
    err.code = "ARGS";
    throw err;
  }
  if (project.hidden) {
    printPretty(
      deps.stderr,
      `Warning: project ${project.name || project.id} is hidden; the task will not show in the web task list until you unhide it.`,
    );
  }
  if (extra.hasExtendedCreateOptions(argv)) {
    // The SDK's createTask only forwards the basic fields; the extended options
    // (daemon, agent group, global backend, worktree, persistent) go straight to
    // the route with the same payload the web Create Task dialog sends.
    return extra.handleExtendedCreate(argv, deps, project.id, title);
  }

  const body = {
    projectId: project.id,
    title,
    taskType: "ai_task",
    ...(argv.prompt !== undefined ? { initialContent: String(argv.prompt) } : {}),
    ...(argv.backend ? { backendType: String(argv.backend) } : {}),
    ...(argv.parentTaskId ? { parentTaskId: String(argv.parentTaskId) } : {}),
    metadata: buildAuditMetadata(deps.env),
  };
  if (argv.dryRun) {
    emitDryRun(
      deps.stdout,
      argv.json,
      makeDryRunPayload("POST", `${buildBaseUrl(apis.config)}/api/tasks`, body),
    );
    return EXIT.OK;
  }

  const created = await apis.tasks.createTask(body);
  const obj = taskAsObject(created);
  if (argv.json) {
    printJson(deps.stdout, obj);
    return EXIT.OK;
  }
  printPretty(deps.stdout, `Created app task ${obj.id}: ${obj.title}`);
  if (obj.grouping?.grouped === false) {
    printPretty(
      deps.stderr,
      `Warning: ${obj.grouping.warning || `task was not grouped with ${obj.grouping.parentTaskId}`}. The task itself was created successfully.`,
    );
  }
  return EXIT.OK;
}

async function handleShow(argv, deps) {
  const apis = await buildApis(deps);
  const task = await apis.tasks.getTask(argv.id);
  if (!task) {
    const err = new Error(`Task not found: ${argv.id}`);
    err.statusCode = 404;
    throw err;
  }
  const obj = taskAsObject(task);
  if (argv.json) {
    printJson(deps.stdout, obj);
    return EXIT.OK;
  }
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "object") {
      printPretty(deps.stdout, `${key}: ${JSON.stringify(value)}`);
    } else {
      printPretty(deps.stdout, `${key}: ${value}`);
    }
  }
  return EXIT.OK;
}

async function handleGroup(argv, deps) {
  const apis = await buildApis(deps);
  const taskId =
    (argv.id && String(argv.id).trim()) ||
    (deps.env.CONDUCTOR_TASK_ID && String(deps.env.CONDUCTOR_TASK_ID).trim());
  if (!taskId) {
    const err = new Error(
      "No task id: pass <id> or run inside a task (CONDUCTOR_TASK_ID)",
    );
    err.statusCode = 400;
    throw err;
  }
  const group = await apis.tasks.getTaskGroup(taskId);
  if (argv.json) {
    printJson(deps.stdout, group);
    return EXIT.OK;
  }
  if (!group.groupId) {
    printPretty(deps.stdout, "(task is not in a group)");
    return EXIT.OK;
  }
  printPretty(deps.stdout, `group ${group.groupId}`);
  printPretty(
    deps.stdout,
    `${pad("ROLE", 10)} ${pad("TASK ID", 24)} ${pad("AGENT", 20)} STATUS`,
  );
  for (const member of group.members) {
    const selfMark = member.isSelf ? "  (you)" : "";
    printPretty(
      deps.stdout,
      `${pad(member.role || "?", 10)} ${pad(member.taskId, 24)} ${pad(
        member.agent || "-",
        20,
      )} ${member.status || ""}${selfMark}`,
    );
  }
  return EXIT.OK;
}

async function handleSend(argv, deps) {
  const apis = await buildApis(deps);
  const content = readMessageInput({
    positional: argv.message,
    fromFile: argv.fromFile,
    useStdin: Boolean(argv.stdin),
    stdin: deps.stdin,
  });
  const extraMetadata = parseMetadataJson(argv.metadataJson);
  // `buildAuditMetadata(env, extra)` namespaces `audit.*` so that user-supplied
  // `--metadata-json '{"actor":"system"}'` cannot spoof CLI audit fields
  // (review H1). The CLI's `actor: "cli"` always wins inside `audit`.
  const metadata = buildAuditMetadata(deps.env, extraMetadata || {});
  if ([].concat(argv.attach || []).filter(Boolean).length > 0) {
    return extra.handleSendWithAttachments(argv, deps, content, metadata);
  }
  const body = {
    role: "user",
    content,
    metadata,
  };
  if (argv.dryRun) {
    emitDryRun(
      deps.stdout,
      argv.json,
      makeDryRunPayload(
        "POST",
        `${buildBaseUrl(apis.config)}/api/tasks/${encodeURIComponent(argv.id)}/messages`,
        body,
      ),
    );
    return EXIT.OK;
  }
  // SDK signature is `sendTaskMessage(taskId, content, options?)`. Earlier we
  // were passing the body object as the second arg, which caused the SDK's
  // `typeof content === 'string'` guard to throw at runtime (review B1).
  const result = await extra.retryWhileFireOwnerMissing(() => apis.tasks.sendTaskMessage(argv.id, content, {
    role: body.role,
    metadata: body.metadata,
  }), deps);
  if (argv.json) {
    printJson(deps.stdout, result ?? { sent: true });
    return EXIT.OK;
  }
  const id = result?.id ? `${result.id} ` : "";
  printPretty(deps.stdout, `Sent message ${id}to task ${argv.id}`);
  return EXIT.OK;
}

async function handleInsert(argv, deps) {
  const apis = await buildApis(deps);
  const content = readMessageInput({
    positional: argv.message,
    fromFile: argv.fromFile,
    useStdin: Boolean(argv.stdin),
    stdin: deps.stdin,
  });
  const extraMetadata = parseMetadataJson(argv.metadataJson);
  const metadata = buildAuditMetadata(deps.env, extraMetadata || {});
  const body = {
    content,
    metadata,
  };
  if (argv.targetReplyTo) {
    body.target_reply_to = String(argv.targetReplyTo);
  }
  if (argv.dryRun) {
    emitDryRun(
      deps.stdout,
      argv.json,
      makeDryRunPayload(
        "POST",
        `${buildBaseUrl(apis.config)}/api/tasks/${encodeURIComponent(argv.id)}/insert`,
        body,
      ),
    );
    return EXIT.OK;
  }
  const result = await apis.tasks.insertTaskMessage(argv.id, content, {
    metadata: body.metadata,
    targetReplyTo: argv.targetReplyTo ? String(argv.targetReplyTo) : undefined,
  });
  if (argv.json) {
    printJson(deps.stdout, result ?? { inserted: true });
    return EXIT.OK;
  }
  const id = result?.id ? `${result.id} ` : "";
  printPretty(deps.stdout, `Inserted message ${id}into task ${argv.id}`);
  return EXIT.OK;
}

async function handleMessages(argv, deps) {
  if (argv.around || argv.after) return extra.handleMessageContext(argv, deps);
  const apis = await buildApis(deps);
  const list = await apis.tasks.listTaskMessages(argv.id, {
    limit: argv.limit ? Number(argv.limit) : undefined,
    before: argv.before ? String(argv.before) : undefined,
  });
  if (argv.follow) {
    return extra.followMessages(argv, deps, apis, Array.isArray(list) ? list : []);
  }
  if (argv.json) {
    printJson(deps.stdout, Array.isArray(list) ? list : []);
    return EXIT.OK;
  }
  for (const msg of Array.isArray(list) ? list : []) {
    const role = msg.role || "msg";
    const content = (msg.content || "").toString();
    printPretty(deps.stdout, `[${role}] ${content}`);
  }
  return EXIT.OK;
}

async function handleScheduleList(argv, deps) {
  const apis = await buildApis(deps);
  const schedules = await apis.tasks.listScheduledMessages(argv.id);
  const objects = (Array.isArray(schedules) ? schedules : []).map(scheduledMessageAsObject);
  if (argv.json) {
    printJson(deps.stdout, objects);
    return EXIT.OK;
  }
  if (objects.length === 0) {
    printPretty(deps.stdout, "(no scheduled messages)");
    return EXIT.OK;
  }
  printPretty(deps.stdout, `${pad("ID", 24)} ${pad("STATUS", 10)} ${pad("NEXT RUN", 24)} CONTENT`);
  for (const schedule of objects) {
    printPretty(
      deps.stdout,
      `${pad(schedule.id, 24)} ${pad(schedule.status, 10)} ${pad(schedule.nextRunAt, 24)} ${formatContentPreview(schedule.content)}`,
    );
  }
  return EXIT.OK;
}

async function handleScheduleCreate(argv, deps) {
  const apis = await buildApis(deps);
  const content = readMessageInput({
    positional: argv.message,
    fromFile: argv.fromFile,
    useStdin: Boolean(argv.stdin),
    stdin: deps.stdin,
  });
  const schedule = parseScheduleOptions(argv);
  const body = {
    content,
    sourceMessageId: argv.sourceMessageId ? String(argv.sourceMessageId) : null,
    schedule,
  };
  if (argv.dryRun) {
    emitDryRun(
      deps.stdout,
      argv.json,
      makeDryRunPayload(
        "POST",
        `${buildBaseUrl(apis.config)}/api/tasks/${encodeURIComponent(argv.id)}/scheduled-messages`,
        body,
      ),
    );
    return EXIT.OK;
  }
  const result = await apis.tasks.createScheduledMessage(argv.id, body);
  const obj = scheduledMessageAsObject(result);
  if (argv.json) {
    printJson(deps.stdout, obj);
    return EXIT.OK;
  }
  printPretty(deps.stdout, `Created scheduled message ${obj.id} for task ${argv.id}`);
  if (obj.nextRunAt) {
    printPretty(deps.stdout, `Next run: ${obj.nextRunAt}`);
  }
  return EXIT.OK;
}

async function handleScheduleDelete(argv, deps) {
  const apis = await buildApis(deps);
  if (argv.dryRun) {
    emitDryRun(
      deps.stdout,
      argv.json,
      makeDryRunPayload(
        "DELETE",
        `${buildBaseUrl(apis.config)}/api/tasks/${encodeURIComponent(argv.id)}/scheduled-messages/${encodeURIComponent(argv.scheduleId)}`,
        undefined,
      ),
    );
    return EXIT.OK;
  }
  await apis.tasks.deleteScheduledMessage(argv.id, argv.scheduleId);
  if (argv.json) {
    printJson(deps.stdout, { deleted: true, taskId: argv.id, scheduleId: argv.scheduleId });
    return EXIT.OK;
  }
  printPretty(deps.stdout, `Deleted scheduled message ${argv.scheduleId} from task ${argv.id}`);
  return EXIT.OK;
}

async function handleScheduleUpdate(argv, deps) {
  const hasMessage = (argv.message !== undefined && argv.message !== "") || argv.fromFile || argv.stdin;
  const content = hasMessage
    ? readMessageInput({
      positional: argv.message,
      fromFile: argv.fromFile,
      useStdin: Boolean(argv.stdin),
      stdin: deps.stdin,
    })
    : undefined;
  const hasSchedule = argv.delay !== undefined || argv.at !== undefined || argv.every !== undefined;
  const schedule = hasSchedule ? parseScheduleOptions(argv) : undefined;
  return extra.handleScheduleUpdate(argv, deps, content, schedule);
}

function withMessageInput(cmd) {
  return cmd
    .option("stdin", { type: "boolean", default: false })
    .option("from-file", { type: "string" });
}

function scheduleModeOptions(cmd) {
  return cmd
    .option("delay", { type: "string", describe: "Send once after a duration, e.g. 10m or 2h" })
    .option("at", { type: "string", describe: "Send once at an ISO/local date-time string" })
    .option("every", { type: "string", describe: "Repeat every duration, e.g. 30m or 1h" })
    .option("if-idle", { type: "boolean", default: false, describe: "For repeats, only send when the AI is idle" })
    .option("max-runs", { type: "number", describe: "For repeats, stop after N sends" })
    .option("max-skips", { type: "number", describe: "For repeats, stop after N skips" })
    .option("stop-at", { type: "string", describe: "For repeats, stop after this date-time" })
    .option("keep-when-task-stopped", {
      type: "boolean",
      default: false,
      describe: "For repeats, skip instead of completing when the task is not running",
    });
}

export async function main(argvInput = hideBin(process.argv), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const env = deps.env || process.env;
  const cwd = deps.cwd || process.cwd();
  const consoleErr = { error: (msg) => stderr.write(`${msg}\n`) };
  const handlerDeps = { ...deps, stdout, stderr, env, cwd };
  const run = (handler) => async (argv) => {
    exitCode = await handler(argv, { ...handlerDeps, configFile: argv.configFile });
  };

  let exitCode = EXIT.OK;
  try {
    await yargs(argvInput)
      .scriptName("conductor task")
      .strict()
      .help()
      .option("json", { type: "boolean", default: false })
      .option("dry-run", { type: "boolean", default: false })
      .option("project", { type: "string", describe: "Project id or name override" })
      .option("config-file", { type: "string", describe: "Path to Conductor config file" })
      .command(
        "list",
        "List tasks in a project",
        (cmd) => cmd
          .option("issue", { type: "string", describe: "Filter by linked issue id" })
          .option("status", { type: "string", describe: "Comma-separated status filter" })
          .option("include-moved", {
            type: "boolean",
            default: false,
            describe: "Also list tasks moved into this project from other projects (adds a MOVED column)",
          })
          .option("archived", { type: "boolean", describe: "List archived tasks instead of active ones" })
          .option("search", { type: "string", describe: "With --archived: match title or transcript text" })
          .option("all-projects", { type: "boolean", describe: "List tasks across every project (with --archived: search every project)" })
          .option("project-ids", { type: "string", describe: "Comma-separated project ids to list together (merged cross-daemon view)" })
          .option("page", { type: "number", describe: "With --archived: result page (10 per page)" }),
        async (argv) => {
          exitCode = await handleList(argv, { ...handlerDeps, configFile: argv.configFile });
        },
      )
      .command(
        "create",
        "Create a new app task through the frontend task pipeline",
        (cmd) => cmd
          .option("title", {
            type: "string",
            demandOption: true,
            describe: "Task title",
          })
          .option("prompt", {
            type: "string",
            describe: "Initial user prompt",
          })
          .option("backend", {
            type: "string",
            describe: "AI backend type, for example codex or claude",
          })
          .option("parent-task-id", {
            type: "string",
            describe: "Display the new task in the same task-card group as this task",
          })
          .option("daemon-host", { type: "string", describe: "Run the AI on this daemon (defaults to the project's daemon); with --global-backend, the Default project's code daemon" })
          .option("agent", {
            type: "string",
            array: true,
            describe: "Multi-agent group member <name>[:backend]; repeat it. The first is the worker, the rest reviewers",
          })
          .option("global-backend", { type: "string", describe: "Run the AI on a global AI backend from settings, as <backend>@<host>" })
          .option("cwd", { type: "string", describe: "Initial working directory on the daemon (for the unbound Default project)" })
          .option("worktree", { type: "boolean", describe: "Run in a new git worktree on the project's daemon" })
          .option("remote-worktree", { type: "string", hidden: true })
          .option("persistent", { type: "boolean", describe: "Create a persistent task (RFC 0039)" }),
        async (argv) => {
          exitCode = await handleCreate(argv, { ...handlerDeps, configFile: argv.configFile });
        },
      )
      .command(
        "show <id>",
        "Show one task's detail",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }),
        async (argv) => {
          exitCode = await handleShow(argv, { ...handlerDeps, configFile: argv.configFile });
        },
      )
      .command(
        "group [id]",
        "Show the multi-agent group a task belongs to (defaults to $CONDUCTOR_TASK_ID)",
        (cmd) => cmd.positional("id", { type: "string" }),
        async (argv) => {
          exitCode = await handleGroup(argv, { ...handlerDeps, configFile: argv.configFile });
        },
      )
      .command(
        "send <id> [message]",
        "Send a user message into a running task",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .positional("message", { type: "string" })
          .option("stdin", { type: "boolean", default: false })
          .option("from-file", { type: "string" })
          .option("metadata-json", { type: "string", describe: "Extra JSON metadata to merge into the message" })
          .option("attach", { type: "string", array: true, describe: "Attach a local file; repeat for several" }),
        async (argv) => {
          exitCode = await handleSend(argv, { ...handlerDeps, configFile: argv.configFile });
        },
      )
      .command(
        "insert <id> [message]",
        "Insert a mid-turn message into a running task (interrupts the current turn so it runs next)",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .positional("message", { type: "string" })
          .option("stdin", { type: "boolean", default: false })
          .option("from-file", { type: "string" })
          .option("target-reply-to", { type: "string", describe: "Reply target of the in-flight turn to interrupt (defaults to the latest user message)" })
          .option("metadata-json", { type: "string", describe: "Extra JSON metadata to merge into the message" }),
        async (argv) => {
          exitCode = await handleInsert(argv, { ...handlerDeps, configFile: argv.configFile });
        },
      )
      .command(
        "message-pins <id>",
        "List pinned messages in a task",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }),
        run(extra.handleMessagePins),
      )
      .command(
        "message-pin <id> <messageId>",
        "Pin a message (or --unpin to remove it)",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true })
          .positional("messageId", { type: "string", demandOption: true })
          .option("unpin", { type: "boolean", default: false }),
        run(extra.handleMessagePin),
      )
      .command(
        "messages <id>",
        "Pull a slice of task messages (or --follow to stream new ones)",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .option("limit", { type: "number" })
          .option("before", { type: "string", describe: "Cursor: message id to paginate before" })
          .option("around", { type: "string", describe: "Read a bounded page around this message id" })
          .option("after", { type: "string", describe: "Read the page after this message id" })
          .option("follow", { alias: "f", type: "boolean", default: false, describe: "Keep polling and print new messages" })
          .option("interval", { type: "number", default: 2, describe: "With --follow: poll interval in seconds" })
          .option("until-idle", { type: "boolean", default: false, describe: "With --follow: stop once the task is no longer running" }),
        async (argv) => {
          exitCode = await handleMessages(argv, { ...handlerDeps, configFile: argv.configFile });
        },
      )
      .command(
        "stop <id>",
        "Stop (kill) a running task",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }),
        run(extra.handleStop),
      )
      .command(
        "interrupt <id>",
        "Interrupt the current AI turn (the Stop button in the chat)",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .option("target-reply-to", { type: "string", describe: "Reply target of the turn to interrupt (defaults to the latest user message)" }),
        run(extra.handleInterrupt),
      )
      .command(
        "restart <id>",
        "Restart a task's AI session (in place, or as a new task)",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .option("strategy", { choices: ["inplace", "new_task"], describe: "inplace resumes the session; new_task forks a successor" })
          .option("backend", { type: "string", describe: "Switch to this AI backend" })
          .option("refresh-session", { type: "boolean", default: false, describe: "Start a fresh AI session in place" })
          .option("daemon-host", { type: "string", describe: "Run the restarted AI on this daemon; with --strategy new_task it keeps working on the source task's code remotely when it can (add --code-host <same> to move the work there instead)" })
          .option("code-host", { type: "string", describe: "With --strategy new_task: daemon holding the code (default: the source task's); another daemon moves the work there and needs --daemon-host set to it" })
          .option("first-message", { type: "string", describe: "With --strategy new_task: first message instead of the transcript handoff" })
          .option("new-worktree", { type: "boolean", default: false, describe: "With --strategy new_task and --first-message: run the new task in its own fresh git worktree (a parallel branch) instead of the source task's workspace, without loading the source conversation; the source keeps its place in its agent group" }),
        run(extra.handleRestart),
      )
      .command(
        "delete <id>",
        "Delete a task (--permanent deletes an archived task for good)",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .option("permanent", { type: "boolean", default: false, describe: "Permanently delete an archived task" })
          .option("yes", { alias: "y", type: "boolean", default: false, describe: "Confirm the deletion" }),
        run(extra.handleDelete),
      )
      .command(
        "archive <id>",
        "Archive (pack) a task: stop it and keep its transcript searchable",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }),
        run(extra.handleArchive),
      )
      .command(
        "unarchive <id>",
        "Restore an archived task",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .option("daemon-host", { type: "string", describe: "Restore on this daemon (required when the original is offline)" })
          .option("backend", { type: "string", describe: "Restore with this AI backend" }),
        run(extra.handleUnarchive),
      )
      .command(
        "rename <id> <title>",
        "Rename a task",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }).positional("title", { type: "string", demandOption: true }),
        run(extra.handleRename),
      )
      .command(
        "pin <id>",
        "Pin a task to the top of the list",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }),
        run((argv, deps) => extra.handlePin(argv, deps, true)),
      )
      .command(
        "unpin <id>",
        "Unpin a task",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }),
        run((argv, deps) => extra.handlePin(argv, deps, false)),
      )
      .command(
        "move <id> [targetProject]",
        "Show a task under another project (display only; --back files it under its own project)",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .positional("targetProject", { type: "string", describe: "Target project id or name" })
          .option("back", { type: "boolean", default: false }),
        run(extra.handleMove),
      )
      .command(
        "labels <id> [labelIds..]",
        "Replace the labels attached to a task",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .positional("labelIds", { type: "string", array: true })
          .option("clear", { type: "boolean", default: false, describe: "Remove all labels" }),
        run(extra.handleLabels),
      )
      .command(
        "share <id>",
        "Create (or print) the read-only share link of a task",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }),
        run(extra.handleShare),
      )
      .command(
        "preview <id> <path>",
        "Open a temporary link to a file on the task's daemon (HTML, Markdown, images…)",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .positional("path", { type: "string", demandOption: true, describe: "Absolute, ~/ or relative to the task's working directory" }),
        run(extra.handlePreview),
      )
      .command(
        "unshare <id>",
        "Revoke a task's share link",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }),
        run(extra.handleUnshare),
      )
      .command(
        "shared <token>",
        "Read a shared task (token or share link, as opened by the /share page)",
        (cmd) => cmd.positional("token", { type: "string", demandOption: true, describe: "Share token or https://…/share/<token> link" }),
        run(extra.handleShared),
      )
      .command(
        "transcribe <file>",
        "Speech to text for a .wav/.mp3 file (the web composer's voice input)",
        (cmd) => cmd
          .positional("file", { type: "string", demandOption: true })
          .option("language", { type: "string", describe: "Language hint, e.g. zh or en" }),
        run(extra.handleTranscribe),
      )
      .command(
        "speak <text>",
        "Text to speech as .mp3 (the web voice mode's reply voice)",
        (cmd) => cmd
          .positional("text", { type: "string", demandOption: true })
          .option("output", { alias: "o", type: "string", describe: "Output file (default speech.mp3), or - for stdout" }),
        run(extra.handleSpeak),
      )
      .command(
        "persistent <id>",
        "Change persistent-task settings (RFC 0039)",
        (cmd) => cmd
          .positional("id", { type: "string", demandOption: true })
          .option("enable", { type: "boolean" })
          .option("disable", { type: "boolean" })
          .option("auto-end-round", { type: "boolean", describe: "End the round after 1h without a reply (default on; --no-auto-end-round to turn off)" })
          .option("instructions", { type: "string", describe: "Standing instructions carried into every round" })
          .option("summary", { type: "string", describe: "Carried-over summary" }),
        run(extra.handlePersistent),
      )
      .command(
        "round",
        "End the current round or start a new one on a persistent task",
        (cmd) => cmd
          .command(
            "end <id>",
            "End the current round",
            (sub) => sub.positional("id", { type: "string", demandOption: true }),
            run(extra.handleRoundEnd),
          )
          .command(
            "start <id> [message]",
            "Start a new round (fresh AI session) with a first message",
            (sub) => withMessageInput(sub
              .positional("id", { type: "string", demandOption: true })
              .positional("message", { type: "string" }))
              .option("backend", { type: "string" })
              .option("daemon-host", { type: "string" })
              .option("worktree", { choices: ["inherit", "new", "none"] })
              .option("expected-round", { type: "number", describe: "Refuse if another client already moved past this round" }),
            run((argv, deps) => extra.handleRoundStart(argv, deps, () => readMessageInput({
              positional: argv.message,
              fromFile: argv.fromFile,
              useStdin: Boolean(argv.stdin),
              stdin: deps.stdin,
            }))),
          )
          .demandCommand(1),
      )
      .command(
        "cleanup-worktree <id>",
        "Remove a stopped task's isolated git worktree",
        (cmd) => cmd.positional("id", { type: "string", demandOption: true }),
        run(extra.handleCleanupWorktree),
      )
      .command(
        "terminal",
        "Open, show, or close the PTY terminal attached to a task",
        (cmd) => cmd
          .command("open <id>", "Attach a PTY terminal to the task", (sub) => sub.positional("id", { type: "string", demandOption: true }), run((argv, deps) => extra.handleTerminal(argv, deps, "open")))
          .command("show <id>", "Show the attached terminal", (sub) => sub.positional("id", { type: "string", demandOption: true }), run((argv, deps) => extra.handleTerminal(argv, deps, "show")))
          .command("close <id>", "Close and delete the attached terminal", (sub) => sub.positional("id", { type: "string", demandOption: true }), run((argv, deps) => extra.handleTerminal(argv, deps, "close")))
          .demandCommand(1),
      )
      .command(
        "attachment",
        "Download a message attachment",
        (cmd) => cmd
          .command(
            "download <id> <attachmentId>",
            "Save an attachment (ids are in `task messages --json`)",
            (sub) => sub
              .positional("id", { type: "string", demandOption: true })
              .positional("attachmentId", { type: "string", demandOption: true })
              .option("output", { alias: "o", type: "string", describe: "File or directory to write to; - for stdout" }),
            run(extra.handleAttachmentDownload),
          )
          .demandCommand(1),
      )
      .command(
        "resume",
        "Resume an existing AI CLI session as a new app task (see `conductor daemon sessions <host>`)",
        (cmd) => cmd
          .option("daemon-host", { type: "string", demandOption: true })
          .option("backend", { type: "string", demandOption: true })
          .option("session", { type: "string", demandOption: true, describe: "Session id" })
          .option("session-file", { type: "string", describe: "Session file path on the daemon" })
          .option("title", { type: "string" })
          .option("prompt", { type: "string", describe: "First instruction after resuming" }),
        run(extra.handleResume),
      )
      .command(
        "schedule",
        "Create, list, and delete scheduled messages for a task",
        (cmd) => cmd
          .command(
            "list <id>",
            "List scheduled messages for a task",
            (sub) => sub.positional("id", { type: "string", demandOption: true }),
            async (argv) => {
              exitCode = await handleScheduleList(argv, { ...handlerDeps, configFile: argv.configFile });
            },
          )
          .command(
            "create <id> [message]",
            "Create a scheduled message for a task",
            (sub) => sub
              .positional("id", { type: "string", demandOption: true })
              .positional("message", { type: "string" })
              .option("stdin", { type: "boolean", default: false })
              .option("from-file", { type: "string" })
              .option("source-message-id", { type: "string", describe: "Original message id, when scheduling a copy" })
              .option("delay", { type: "string", describe: "Send once after a duration, e.g. 10m or 2h" })
              .option("at", { type: "string", describe: "Send once at an ISO/local date-time string" })
              .option("every", { type: "string", describe: "Repeat every duration, e.g. 30m or 1h" })
              .option("if-idle", { type: "boolean", default: false, describe: "For repeats, only send when the AI is idle" })
              .option("max-runs", { type: "number", describe: "For repeats, stop after N sends" })
              .option("max-skips", { type: "number", describe: "For repeats, stop after N skips" })
              .option("stop-at", { type: "string", describe: "For repeats, stop after this date-time" })
              .option("keep-when-task-stopped", {
                type: "boolean",
                default: false,
                describe: "For repeats, skip instead of completing when the task is not running",
              }),
            async (argv) => {
              exitCode = await handleScheduleCreate(argv, { ...handlerDeps, configFile: argv.configFile });
            },
          )
          .command(
            "update <id> <scheduleId> [message]",
            "Edit an active scheduled message's text and/or schedule",
            (sub) => scheduleModeOptions(withMessageInput(sub
              .positional("id", { type: "string", demandOption: true })
              .positional("scheduleId", { type: "string", demandOption: true })
              .positional("message", { type: "string" }))),
            async (argv) => {
              exitCode = await handleScheduleUpdate(argv, { ...handlerDeps, configFile: argv.configFile });
            },
          )
          .command(
            "delete <id> <scheduleId>",
            "Delete an active scheduled message",
            (sub) => sub
              .positional("id", { type: "string", demandOption: true })
              .positional("scheduleId", { type: "string", demandOption: true }),
            async (argv) => {
              exitCode = await handleScheduleDelete(argv, { ...handlerDeps, configFile: argv.configFile });
            },
          )
          .demandCommand(1),
      )
      .demandCommand(1)
      .fail((msg, err) => {
        if (err) {
          throw err;
        }
        stderr.write(`${msg}\n`);
        exitCode = EXIT.ARGS;
      })
      .parseAsync();
  } catch (err) {
    exitCode = reportError(consoleErr, err);
  }
  return exitCode;
}

if (isMainModule) {
  main().then((code) => {
    if (code !== 0) process.exit(code);
  }).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(exitCodeForError(err));
  });
}
