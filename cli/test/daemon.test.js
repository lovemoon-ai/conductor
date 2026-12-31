import { after, before, describe, it } from "node:test";
import assert from "node:assert";
import { spawn as realSpawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import {
  ensureNodePtySpawnHelperExecutable,
  isSafeTaskWorktreeRoot,
  probePtyTaskCapability,
  resolveDaemonLogPaths,
  buildPtyLaunchSpec,
  resolveDefaultPtyShell,
  resolvePtyToolPresetCommand,
  startDaemon as startDaemonReal,
} from "../src/daemon.js";

// The real AI manager probes installed CLIs (which/--version) with real child
// processes during daemon startup, which both escapes the per-test spawn mocks
// and delays the async startup path past the tight timing windows the
// watchdog/auto-update tests rely on. Default every test to an instant stub;
// individual tests can still override via their own deps.
const startDaemon = (config, deps = {}) =>
  startDaemonReal(config, {
    createAiManagerHandlers: () => ({ manager: { checkInstallAll: async () => ({}) } }),
    ...deps,
  });
import { resetRuntimeBackendCacheForTests } from "../src/runtime-backends.js";
import {
  buildDaemonInstanceIdentity,
  parseDaemonLockState,
  serializeDaemonLock,
} from "../src/daemon-lock.js";
import { resolveConductorConfigPath, resolveConductorHome } from "../src/conductor-paths.js";

// Builds the identity-bearing daemon.pid contents that the current process
// would write for `workspaceRoot`, so lock-ownership stubs stay in sync with
// the fingerprint startDaemon computes for itself.
function selfOwnedLockFile(pid, workspaceRoot, handoff) {
  const identity = buildDaemonInstanceIdentity({
    conductorHome: resolveConductorHome(),
    configPath: resolveConductorConfigPath(),
    workspaceRoot,
  });
  return serializeDaemonLock({ pid, identity, handoff });
}

function lockFilePid(contents) {
  return parseDaemonLockState(contents)?.pid ?? null;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_EXTERNAL_PROVIDER = path.resolve(__dirname, "..", "..", "modules", "ai-sdk", "fixtures", "fake-external-provider.js");
const INVALID_EXTERNAL_PROVIDER = path.resolve(__dirname, "..", "..", "modules", "ai-sdk", "fixtures", "invalid-external-provider.js");

// fs.lstatSync throws ENOENT (not `false`) when the path is absent; stubs must
// model that so the worktree-symlink probe is exercised the way the real fs
// behaves.
function enoent() {
  const error = new Error("ENOENT: no such file or directory");
  error.code = "ENOENT";
  return error;
}

function restoreEnv(key, value) {
  if (typeof value === "undefined") {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}

function expectEvent(events, type, assertPayload) {
  const event = events.find((entry) => entry.type === type);
  assert.ok(event, `expected event ${type}`);
  assertPayload(event.payload);
}

async function waitUntil(predicate, { timeoutMs = 500, intervalMs = 10, message = "condition" } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`Timed out waiting for ${message}`);
}

// Isolating HOME alone is not enough: `resolveConductorConfigPath` reads
// CONDUCTOR_CONFIG (and CONDUCTOR_HOME) *before* falling back to HOME, so a
// developer running these tests from inside a Conductor session — which exports
// both — would load their real ~/.conductor/config.yaml. That leaked
// `fire_tmux_mode: true` into the daemon under test, flipping spawn into tmux
// mode; the resulting assertion threw inside a spawn callback, became an
// uncaught exception, and killed the whole file after 12 of 117 tests.
const ISOLATED_ENV_KEYS = [
  "HOME",
  "CONDUCTOR_CONFIG",
  "CONDUCTOR_HOME",
  "CONDUCTOR_FIRE_TMUX_MODE",
  "CONDUCTOR_AGENT_TOKEN",
  "CONDUCTOR_BACKEND_URL",
  "CONDUCTOR_WS_URL",
];

describe("Daemon", () => {
  let wss;
  let daemon;
  let port;
  let previousEnv;
  let testHomeDir;

  before(async () => {
    previousEnv = new Map(ISOLATED_ENV_KEYS.map((key) => [key, process.env[key]]));
    testHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-daemon-home-"));
    for (const key of ISOLATED_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.HOME = testHomeDir;
    wss = new WebSocketServer({ port: 0 });
    await new Promise((resolve) => wss.on("listening", resolve));
    port = wss.address().port;
  });

  after(() => {
    if (daemon) daemon.close();
    if (wss) wss.close();
    for (const [key, value] of previousEnv ?? []) {
      restoreEnv(key, value);
    }
    if (testHomeDir) {
      fs.rmSync(testHomeDir, { recursive: true, force: true });
    }
  });

  it("stores daemon logs under CONDUCTOR_HOME", () => {
    const conductorHome = path.resolve("/tmp/custom-conductor-home");
    assert.deepStrictEqual(
      resolveDaemonLogPaths({ CONDUCTOR_HOME: conductorHome }),
      {
        logDir: path.join(conductorHome, "logs"),
        logPath: path.join(conductorHome, "logs", "conductor-daemon.log"),
      },
    );
  });

  it("marks node-pty spawn-helper executable before PTY spawn", () => {
    const packageJsonPath = "/tmp/node_modules/node-pty/package.json";
    const helperPath = path.join(
      "/tmp/node_modules/node-pty",
      "prebuilds",
      "darwin-arm64",
      "spawn-helper",
    );
    const chmodCalls = [];

    const result = ensureNodePtySpawnHelperExecutable({
      platform: "darwin",
      arch: "arm64",
      packageJsonPath,
      existsSync: (candidate) => candidate === helperPath,
      statSync: (candidate) => {
        assert.strictEqual(candidate, helperPath);
        return { mode: 0o100644 };
      },
      chmodSync: (candidate, mode) => {
        chmodCalls.push([candidate, mode]);
      },
    });

    assert.deepStrictEqual(result, { helperPath, updated: true });
    assert.deepStrictEqual(chmodCalls, [[helperPath, 0o755]]);
  });

  it("falls back to /bin/bash for PTY tasks on linux when SHELL is unset", () => {
    const previousShell = process.env.SHELL;
    try {
      delete process.env.SHELL;
      assert.strictEqual(
        resolveDefaultPtyShell({
          platform: "linux",
          existsSync: (candidate) => candidate === "/bin/bash",
        }),
        "/bin/bash",
      );
    } finally {
      restoreEnv("SHELL", previousShell);
    }
  });

  it("falls back to /bin/sh for PTY tasks on linux when bash is unavailable", () => {
    const previousShell = process.env.SHELL;
    try {
      delete process.env.SHELL;
      assert.strictEqual(
        resolveDefaultPtyShell({
          platform: "linux",
          existsSync: (candidate) => candidate === "/bin/sh",
        }),
        "/bin/sh",
      );
    } finally {
      restoreEnv("SHELL", previousShell);
    }
  });

  it("disables PTY capability when node-pty cannot be loaded at startup", () => {
    const capability = probePtyTaskCapability({
      ensureSpawnHelperExecutableFn: () => null,
      requireFn: () => {
        throw new Error("Failed to load native module: pty.node");
      },
    });

    assert.deepStrictEqual(capability, {
      enabled: false,
      reason: "Failed to load native module: pty.node",
      spawnHelperInfo: null,
      spawnPty: null,
    });
  });

  it("reports PTY capability when node-pty exposes spawn at startup", () => {
    const spawnPty = () => {};
    const capability = probePtyTaskCapability({
      ensureSpawnHelperExecutableFn: () => ({ helperPath: "/tmp/spawn-helper", updated: false }),
      requireFn: () => ({ spawn: spawnPty }),
    });

    assert.strictEqual(capability.enabled, true);
    assert.strictEqual(capability.reason, null);
    assert.deepStrictEqual(capability.spawnHelperInfo, {
      helperPath: "/tmp/spawn-helper",
      updated: false,
    });
    assert.strictEqual(capability.spawnPty, spawnPty);
  });

  it("treats only nested .conductor worktree paths as safe cleanup targets", () => {
    assert.strictEqual(
      isSafeTaskWorktreeRoot(
        "/tmp/repo/packages/app",
        "/tmp/repo/packages/app/.conductor/worktrees/task-1",
      ),
      true,
    );
    assert.strictEqual(
      isSafeTaskWorktreeRoot(
        "/tmp/repo/packages/app",
        "/tmp/repo/packages/app",
      ),
      false,
    );
    assert.strictEqual(
      isSafeTaskWorktreeRoot(
        "/tmp/repo/packages/app",
        "/tmp/repo/packages/app/.conductor/worktrees",
      ),
      false,
    );
    assert.strictEqual(
      isSafeTaskWorktreeRoot(
        "/tmp/repo/packages/app",
        "/tmp/repo/packages/app/.conductor/other/task-1",
      ),
      false,
    );
  });

  it("skips auto-update for local installs by default", async () => {
    const previousWatchdogInterval = process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS;
    process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS = "10";

    let versionChecks = 0;
    let installAttempts = 0;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        CONFIG_FILE: "/tmp/test-auto-update-local-missing.yaml",
        WORKSPACE_ROOT: "/tmp/test-auto-update-local",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-auto-update-local",
      },
      {
        spawn: () => {
          installAttempts += 1;
          return {
            pid: 1,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => {
          throw new Error("unexpected read");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: true, json: async () => [] }),
        fetchLatestVersion: async () => {
          versionChecks += 1;
          return "0.2.21";
        },
        isNewerVersion: () => true,
        isManagedInstallPath: () => false,
        createWebSocketClient: () => ({
          registerHandler: () => {},
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 35));
    daemonInstance.close();
    await new Promise((resolve) => setTimeout(resolve, 10));

    restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS", previousWatchdogInterval);
    assert.strictEqual(versionChecks, 0);
    assert.strictEqual(installAttempts, 0);
  });

  it("verifies and restarts auto-update through the same launcher script", async () => {
    const previousWatchdogInterval = process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS;
    process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS = "10";

    let installAttempts = 0;
    let rebuildAttempts = 0;
    let rootLookups = 0;
    let nodePtyVerificationAttempts = 0;
    let versionChecks = 0;
    let restartAttempts = 0;
    let exitCode = null;
    let packageManagerOptions = null;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        CONFIG_FILE: "/tmp/test-auto-update-install-missing.yaml",
        WORKSPACE_ROOT: "/tmp/test-auto-update-install",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-auto-update-install",
        RESTART_LAUNCHER_SCRIPT: "/mock/bin/conductor",
        RESTART_LAUNCHER_ARGS: ["daemon", "--config-file", "/tmp/config.yaml"],
        VERSION_CHECK_SCRIPT: "/mock/bin/conductor",
        VERSION_CHECK_ARGS: ["--version"],
        AUTO_UPDATE_RESPAWN: true,
      },
      {
        spawn: (cmd, args, opts) => {
          if (cmd === "npm") {
            if (args[0] === "install") {
              installAttempts += 1;
              assert.deepStrictEqual(args, [
                "install",
                "-g",
                "@love-moon/conductor-cli@0.2.21",
              ]);
            } else if (args[0] === "rebuild") {
              rebuildAttempts += 1;
              assert.deepStrictEqual(args, [
                "rebuild",
                "-g",
                "@love-moon/conductor-cli",
              ]);
            } else if (args[0] === "root") {
              rootLookups += 1;
            } else {
              throw new Error(`unexpected npm command: ${args.join(" ")}`);
            }
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            if (args[0] === "root") {
              setImmediate(() => {
                child.stdout.emit("data", "/mock/global/node_modules\n");
                child.emit("close", 0);
              });
            } else {
              setImmediate(() => child.emit("close", 0));
            }
            return child;
          }
          if (cmd === process.execPath && args[0] === "/mock/bin/conductor" && args[1] === "--version") {
            versionChecks += 1;
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => {
              child.stdout.emit("data", "conductor version 0.2.21 (test)\n");
              child.emit("close", 0);
            });
            return child;
          }
          if (cmd === process.execPath && args[0] === "-e") {
            nodePtyVerificationAttempts += 1;
            assert.match(args[1], /node-pty/);
            assert.strictEqual(args[2], "/mock/global/node_modules/@love-moon/conductor-cli");
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          if (
            cmd === process.execPath &&
            args[0] === "/mock/bin/conductor" &&
            args[1] === "daemon"
          ) {
            restartAttempts += 1;
            assert.deepStrictEqual(args, [
              "/mock/bin/conductor",
              "daemon",
              "--config-file",
              "/tmp/config.yaml",
            ]);
            assert.ok(opts?.env?.CONDUCTOR_LOCK_HANDOFF_TOKEN);
            assert.strictEqual(opts?.env?.CONDUCTOR_LOCK_HANDOFF_FROM_PID, String(process.pid));
            assert.ok(Number(opts?.env?.CONDUCTOR_LOCK_HANDOFF_EXPIRES_AT) > Date.now());
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            child.unref = () => {};
            child.pid = 43210;
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          throw new Error(`unexpected spawn: ${cmd} ${args.join(" ")}`);
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => {
          throw new Error("unexpected read");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: true, json: async () => [] }),
        fetchLatestVersion: async () => "0.2.21",
        isNewerVersion: () => true,
        detectPackageManager: (options) => {
          packageManagerOptions = options;
          return "npm";
        },
        isInUpdateWindow: () => true,
        isManagedInstallPath: () => true,
        isBackgroundProcess: true,
        cliVersion: "0.2.20",
        exit: (code) => {
          exitCode = code;
        },
        createWebSocketClient: () => ({
          registerHandler: () => {},
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    daemonInstance.close();
    await new Promise((resolve) => setTimeout(resolve, 10));

    restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS", previousWatchdogInterval);
    assert.strictEqual(installAttempts, 1);
    assert.strictEqual(rebuildAttempts, 1);
    assert.strictEqual(rootLookups, 1);
    assert.strictEqual(nodePtyVerificationAttempts, 1);
    assert.strictEqual(versionChecks, 1);
    assert.strictEqual(restartAttempts, 1);
    assert.strictEqual(packageManagerOptions?.launcherPath, "/mock/bin/conductor");
    assert.match(packageManagerOptions?.packageRoot || "", /\/cli$/);
    assert.strictEqual(exitCode, 0);
  });

  it("forces process exit when auto-update restart fails after shutdown", async () => {
    const previousWatchdogInterval = process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS;
    process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS = "10";

    let exitCode = null;
    let restartAttempts = 0;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        CONFIG_FILE: "/tmp/test-auto-update-restart-fail-missing.yaml",
        WORKSPACE_ROOT: "/tmp/test-auto-update-restart-fail",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-auto-update-restart-fail",
        RESTART_LAUNCHER_SCRIPT: "/mock/bin/conductor",
        RESTART_LAUNCHER_ARGS: ["daemon"],
        VERSION_CHECK_SCRIPT: "/mock/bin/conductor",
        VERSION_CHECK_ARGS: ["--version"],
        AUTO_UPDATE_RESPAWN: true,
      },
      {
        spawn: (cmd, args) => {
          if (cmd === "npm") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            if (args[0] === "root") {
              setImmediate(() => {
                child.stdout.emit("data", "/mock/global/node_modules\n");
                child.emit("close", 0);
              });
            } else {
              setImmediate(() => child.emit("close", 0));
            }
            return child;
          }
          if (cmd === process.execPath && args[0] === "/mock/bin/conductor" && args[1] === "--version") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => {
              child.stdout.emit("data", "conductor version 0.2.21 (test)\n");
              child.emit("close", 0);
            });
            return child;
          }
          if (cmd === process.execPath && args[0] === "-e") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          if (cmd === process.execPath && args[0] === "/mock/bin/conductor" && args[1] === "daemon") {
            restartAttempts += 1;
            throw new Error("spawn failed");
          }
          throw new Error(`unexpected spawn: ${cmd} ${args.join(" ")}`);
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => {
          throw new Error("unexpected read");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: true, json: async () => [] }),
        fetchLatestVersion: async () => "0.2.21",
        isNewerVersion: () => true,
        detectPackageManager: () => "npm",
        isInUpdateWindow: () => true,
        isManagedInstallPath: () => true,
        isBackgroundProcess: true,
        cliVersion: "0.2.20",
        exit: (code) => {
          exitCode = code;
        },
        createWebSocketClient: () => ({
          registerHandler: () => {},
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    daemonInstance.close();
    await new Promise((resolve) => setTimeout(resolve, 10));

    restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS", previousWatchdogInterval);
    assert.strictEqual(restartAttempts, 1);
    assert.strictEqual(exitCode, 1);
  });

  it("prepares pnpm build approval before auto-update installs node-pty", async () => {
    const previousWatchdogInterval = process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS;
    process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS = "10";

    const calls = [];
    let builtDependenciesJson = '"foo"';
    let exitCode = null;
    let restartAttempts = 0;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        CONFIG_FILE: "/tmp/test-auto-update-pnpm-missing.yaml",
        WORKSPACE_ROOT: "/tmp/test-auto-update-pnpm",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-auto-update-pnpm",
        RESTART_LAUNCHER_SCRIPT: "/mock/bin/conductor",
        RESTART_LAUNCHER_ARGS: ["daemon"],
        VERSION_CHECK_SCRIPT: "/mock/bin/conductor",
        VERSION_CHECK_ARGS: ["--version"],
        AUTO_UPDATE_RESPAWN: true,
      },
      {
        spawn: (cmd, args, options = {}) => {
          calls.push([cmd, args, options]);
          if (cmd === "pnpm" && args[0] === "config" && args[1] === "get") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => {
              child.stdout.emit("data", builtDependenciesJson);
              child.emit("close", 0);
            });
            return child;
          }
          if (cmd === "pnpm" && args[0] === "config" && args[1] === "set") {
            builtDependenciesJson = args[4];
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          if (cmd === "pnpm" && args[0] === "add") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          if (cmd === "pnpm" && args[0] === "rebuild") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          if (cmd === "pnpm" && args[0] === "ignored-builds") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => {
              child.stdout.emit("data", "Automatically ignored builds during installation:\n  None\n");
              child.emit("close", 0);
            });
            return child;
          }
          if (cmd === "pnpm" && args[0] === "root") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => {
              child.stdout.emit("data", "/mock/pnpm/global/node_modules\n");
              child.emit("close", 0);
            });
            return child;
          }
          if (cmd === process.execPath && args[0] === "/mock/bin/conductor" && args[1] === "--version") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => {
              child.stdout.emit("data", "conductor version 0.2.21 (test)\n");
              child.emit("close", 0);
            });
            return child;
          }
          if (cmd === process.execPath && args[0] === "-e") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          if (cmd === process.execPath && args[0] === "/mock/bin/conductor" && args[1] === "daemon") {
            restartAttempts += 1;
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            child.unref = () => {};
            child.pid = 43211;
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          throw new Error(`unexpected spawn: ${cmd} ${args.join(" ")}`);
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => {
          throw new Error("unexpected read");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: true, json: async () => [] }),
        fetchLatestVersion: async () => "0.2.21",
        isNewerVersion: () => true,
        detectPackageManager: () => "pnpm",
        isInUpdateWindow: () => true,
        isManagedInstallPath: () => true,
        isBackgroundProcess: true,
        cliVersion: "0.2.20",
        exit: (code) => {
          exitCode = code;
        },
        createWebSocketClient: () => ({
          registerHandler: () => {},
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 60));
    daemonInstance.close();
    await new Promise((resolve) => setTimeout(resolve, 10));

    restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS", previousWatchdogInterval);
    assert.deepStrictEqual(
      calls
        .filter(([cmd]) => cmd === "pnpm")
        .slice(0, 6)
        .map(([cmd, args]) => [cmd, args]),
      [
        ["pnpm", ["config", "get", "--global", "onlyBuiltDependencies", "--json"]],
        ["pnpm", ["config", "set", "--global", "onlyBuiltDependencies", '["foo","node-pty"]']],
        ["pnpm", ["add", "-g", "--allow-build=node-pty", "@love-moon/conductor-cli@0.2.21"]],
        ["pnpm", ["config", "get", "--global", "onlyBuiltDependencies", "--json"]],
        ["pnpm", ["root", "-g"]],
        ["pnpm", ["ignored-builds"]],
      ],
    );
    const rebuildCall = calls.find(
      ([cmd, args]) => cmd === "pnpm" && Array.isArray(args) && args[0] === "rebuild",
    );
    assert.ok(rebuildCall);
    assert.deepStrictEqual(rebuildCall[0], "pnpm");
    assert.deepStrictEqual(rebuildCall[1], ["rebuild", "node-pty"]);
    assert.strictEqual(rebuildCall[2]?.cwd, "/mock/pnpm/global/node_modules/@love-moon/conductor-cli");
    assert.strictEqual(restartAttempts, 1);
    assert.strictEqual(exitCode, 0);
  });

  it("allows lock takeover when restart handoff token matches the existing daemon lock", async () => {
    let exitCode = null;
    let lockContents = JSON.stringify({
      pid: 54321,
      handoff_from_pid: 54321,
      handoff_token: "handoff-token",
      handoff_expires_at: Date.now() + 5_000,
    });
    const writeCalls = [];
    const killCalls = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-auto-update-handoff",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-auto-update-handoff",
        LOCK_HANDOFF_TOKEN: "handoff-token",
        LOCK_HANDOFF_FROM_PID: 54321,
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: (_filePath, value) => {
          lockContents = value;
          writeCalls.push(value);
        },
        existsSync: (filePath) => filePath.endsWith("daemon.pid") && lockContents !== null,
        readFileSync: () => lockContents,
        unlinkSync: () => {
          lockContents = null;
        },
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: true, json: async () => [] }),
        exit: (code) => {
          exitCode = code;
        },
        kill: (pid, signal) => {
          killCalls.push([pid, signal]);
        },
        createWebSocketClient: () => ({
          registerHandler: () => {},
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    daemonInstance.close();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.strictEqual(exitCode, null);
    assert.strictEqual(lockFilePid(writeCalls.at(-1)), process.pid);
    assert.deepStrictEqual(killCalls, []);
  });

  it("should connect and spawn process on create_task", (t, done) => {
    const taskPayload = {
      task_id: "task-1",
      project_id: "proj-1",
      backend_type: "codex",
      initial_content: "hello",
    };

    let spawned = false;
    let mkdirCalled = false;
    let renameCalled = false;
    let spawnedCwd = "";

    const mockSpawn = (_cmd, args, opts) => {
      spawnedCwd = opts.cwd;
      assert.match(
        opts.cwd,
        /^\/tmp\/test-ws\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pid_\d+$/,
      );
      assert.ok(args.includes("--backend"));
      assert.ok(args.includes("codex"));
      assert.ok(args.includes("--prefill=hello"));
      assert.strictEqual(args[args.length - 1], "--");
      spawned = true;
      return {
        pid: 24680,
        on: () => {},
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    const mockMkdir = (dirPath) => {
      if (dirPath === "/tmp/test-ws") return undefined;
      assert.match(
        dirPath,
        /^\/tmp\/test-ws\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pid_\d+$/,
      );
      mkdirCalled = true;
      return undefined;
    };

    const mockWriteFile = (filePath) => {
      if (filePath.endsWith("daemon.pid")) return;
      throw new Error(`Unexpected write to ${filePath}`);
    };

    const mockExists = (filePath) => {
      if (filePath.endsWith("daemon.pid")) return false;
      return false;
    };

    const mockReadFile = (filePath) => {
      throw new Error(`Unexpected read from ${filePath}`);
    };

    const mockUnlink = (filePath) => {
      if (filePath.endsWith("daemon.pid")) return;
      throw new Error(`Unexpected unlink of ${filePath}`);
    };

    const mockCreateWriteStream = (filePath) => {
      assert.match(
        filePath,
        /^\/tmp\/test-ws\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pid_24680\/conductor\.log$/,
      );
      return {
        write: () => {},
        end: () => {},
      };
    };

    const mockRename = (fromPath, toPath) => {
      assert.strictEqual(fromPath, spawnedCwd);
      assert.match(
        toPath,
        /^\/tmp\/test-ws\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pid_24680$/,
      );
      renameCalled = true;
    };

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-test",
      },
      {
        spawn: mockSpawn,
        mkdirSync: mockMkdir,
        writeFileSync: mockWriteFile,
        existsSync: mockExists,
        readFileSync: mockReadFile,
        unlinkSync: mockUnlink,
        renameSync: mockRename,
        createWriteStream: mockCreateWriteStream,
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(spawned, true);
      assert.strictEqual(mkdirCalled, true);
      assert.strictEqual(renameCalled, true);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("launches Fire inside a detached tmux session when fire_tmux_mode is enabled", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));
    // Daemon launched via `su` from inside root's tmux pane: the inherited
    // TMUX must not steer our tmux client at root's socket.
    const previousTmux = process.env.TMUX;
    const previousTmuxPane = process.env.TMUX_PANE;
    process.env.TMUX = "/tmp/tmux-0/default,1600,1";
    process.env.TMUX_PANE = "%1";
    t.after(() => {
      restoreEnv("TMUX", previousTmux);
      restoreEnv("TMUX_PANE", previousTmuxPane);
    });

    const taskPayload = {
      task_id: "task-tmux",
      project_id: "proj-tmux",
      backend_type: "codex",
      initial_content: "tmux hello",
    };

    const tmuxSpawnCalls = [];
    let killCalled = false;

    const mockSpawn = (cmd, args, opts) => {
      // Only the tmux client should ever be spawned for Fire when tmux mode
      // is enabled; the daemon must not exec node/CLI directly.
      if (cmd !== "tmux") {
        assert.fail(`unexpected spawn of ${cmd} when tmux mode is enabled`);
      }
      tmuxSpawnCalls.push({ cmd, args, opts });
      assert.strictEqual(args[0], "new-session");
      assert.strictEqual(args[1], "-d");

      // Argument layout (after the leading `-d`): a variable number of
      // `-e KEY=VALUE` pairs, then `-s <session>`, `-c <cwd>`, then the
      // positional shell-command args. Locate the indices instead of
      // hard-coding positions.
      const sIdx = args.indexOf("-s");
      const cIdx = args.indexOf("-c");
      assert.ok(sIdx > 1, "expected -s flag after -d");
      assert.ok(cIdx > sIdx, "expected -c flag after -s");
      // Session name format: conductor-fire-<sanitizedTaskId>-<uniqSuffix>.
      assert.match(args[sIdx + 1], /^conductor-fire-task-tmux-[a-z0-9]{4,}/);
      assert.match(args[cIdx + 1], /^\/tmp\/test-ws-tmux\//);

      // Trailing positional args: bash -c '<inner>'.
      assert.strictEqual(args[cIdx + 2], "bash");
      assert.strictEqual(args[cIdx + 3], "-c");
      const innerCmd = args[cIdx + 4];
      assert.ok(innerCmd.includes(process.execPath), "inner command must invoke node");
      assert.ok(innerCmd.includes("/tmp/cli.js"), "inner command must invoke CLI script");
      assert.ok(innerCmd.includes("--backend"));
      assert.ok(innerCmd.includes("'codex'"));
      assert.ok(innerCmd.includes("'--prefill=tmux hello'"));
      assert.ok(innerCmd.includes("conductor.log"));
      // Output is teed so the tmux pane shows live Fire output AND the log
      // file gets a copy. We assert the `2>&1 | tee -a '<log>'` shape.
      assert.ok(
        /2>&1\s*\|\s*tee\s+-a\s+'.*conductor\.log'/.test(innerCmd),
        `inner command must pipe through 'tee -a <log>'; got: ${innerCmd}`,
      );

      // The Conductor-specific env vars must be passed via tmux `-e KEY=VAL`
      // flags so the new session sees them regardless of any pre-existing
      // tmux server's stale environment. Without these flags Fire would
      // start with the wrong/missing task id and never publish
      // "<backend> session started: <uuid>" to the frontend.
      const envFlags = [];
      for (let i = 2; i < sIdx; i += 2) {
        assert.strictEqual(args[i], "-e", `expected -e at position ${i}`);
        envFlags.push(args[i + 1]);
      }
      assert.ok(
        envFlags.some((f) => f === "CONDUCTOR_TASK_ID=task-tmux"),
        `tmux session env must include CONDUCTOR_TASK_ID; got: ${envFlags.join(", ")}`,
      );
      assert.ok(
        envFlags.some((f) => f === "CONDUCTOR_PROJECT_ID=proj-tmux"),
        `tmux session env must include CONDUCTOR_PROJECT_ID`,
      );
      assert.ok(
        envFlags.some((f) => f === "CONDUCTOR_LAUNCHED_BY_DAEMON=1"),
        `tmux session env must include CONDUCTOR_LAUNCHED_BY_DAEMON`,
      );
      // tmux mode must spawn detached so the daemon doesn't act as parent.
      assert.strictEqual(opts.detached, true);
      const child = new EventEmitter();
      child.pid = 99001;
      child.unref = () => {};
      child.kill = () => {
        killCalled = true;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      // Simulate the tmux client exiting cleanly right after creating the
      // session, mirroring real tmux behavior.
      setImmediate(() => child.emit("exit", 0, null));
      return child;
    };

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-test",
      },
      {
        spawn: mockSpawn,
        // Stub the startup `tmux -V` probe so the test is deterministic
        // regardless of whether the dev box has tmux installed.
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(tmuxSpawnCalls.length >= 1, true, "expected tmux new-session spawn");
      const { args: tmuxArgs, opts: tmuxOpts } = tmuxSpawnCalls.find((c) => c.args[0] === "new-session");
      assert.strictEqual(tmuxOpts.env.TMUX, undefined, "tmux client must not inherit TMUX");
      assert.strictEqual(tmuxOpts.env.TMUX_PANE, undefined, "tmux client must not inherit TMUX_PANE");
      assert.ok(!tmuxArgs.some((arg) => /^TMUX(_PANE)?=/.test(arg)), "no -e TMUX flags");
      // The clean tmux client exit must NOT trigger child.kill on the
      // daemon — Fire is now living under the tmux server.
      assert.strictEqual(killCalled, false);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("launches a long-prompt Fire via a launch script instead of overflowing tmux's argv limit", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    // A persistent-round prompt carrying a long summary: far past tmux's
    // 16KB command limit once passed as `bash -c <command>`.
    const longPrompt = "上一轮总结".repeat(2000);
    const newSessions = [];
    const writes = new Map();
    const unlinked = [];

    const mockSpawn = (cmd, args) => {
      const child = new EventEmitter();
      child.pid = 99002;
      child.unref = () => {};
      child.kill = () => {};
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      let code = 1;
      if (cmd === "tmux" && args[0] === "new-session") {
        newSessions.push(args);
        // First launch: tmux fails, no session. Second: session created.
        code = newSessions.length === 1 ? 1 : 0;
      }
      setImmediate(() => child.emit("exit", code, null));
      return child;
    };

    wss.once("connection", (ws) => {
      for (const taskId of ["task-long-fail", "task-long-ok"]) {
        ws.send(JSON.stringify({
          type: "create_task",
          payload: { task_id: taskId, project_id: "proj-long", backend_type: "codex", initial_content: longPrompt },
        }));
      }
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-long",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-long-test",
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) =>
          cmd === "tmux" && args?.[0] === "-V"
            ? { status: 0, error: null, pid: 12345 }
            : { status: 1, error: new Error("ENOENT"), pid: undefined },
        mkdirSync: () => {},
        writeFileSync: (filePath, content, opts) => writes.set(filePath, { content, opts }),
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: (filePath) => unlinked.push(filePath),
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(newSessions.length, 2, "expected two tmux new-session spawns");
      const scripts = newSessions.map((args) => {
        const argvBytes = args.reduce((n, arg) => n + Buffer.byteLength(arg) + 1, 0);
        assert.ok(argvBytes < 16384, `tmux argv must fit its 16KB limit; got ${argvBytes}`);
        assert.strictEqual(args.at(-2), "bash");
        const scriptPath = args.at(-1);
        assert.match(scriptPath, /fire-sessions\/conductor-fire-task-long-[^/]+\.sh$/);
        const written = writes.get(scriptPath);
        assert.ok(written, "launch script must be written before tmux runs it");
        assert.strictEqual(written.opts.mode, 0o600);
        assert.ok(written.content.startsWith('rm -f -- "$0"\n'), "script must delete itself first");
        assert.ok(written.content.includes(longPrompt), "script must carry the full prompt");
        assert.ok(/2>&1\s*\|\s*tee\s+-a\s+'.*conductor\.log'/.test(written.content));
        return scriptPath;
      });
      assert.ok(unlinked.includes(scripts[0]), "failed launch must remove its script");
      assert.ok(!unlinked.includes(scripts[1]), "a live session's bash owns the script");
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("reports KILLED to backend when tmux new-session fails to launch Fire", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    const taskPayload = {
      task_id: "task-tmux-fail",
      project_id: "proj-tmux-fail",
      backend_type: "codex",
      initial_content: "boom",
    };

    const mockSpawn = (cmd) => {
      if (cmd === "tmux") {
        // Simulate `tmux new-session` failing (e.g. duplicate session).
        const child = new EventEmitter();
        child.pid = 88001;
        child.unref = () => {};
        child.kill = () => {};
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
          child.stderr.emit("data", Buffer.from("duplicate session: conductor-fire-task-tmux-fail\n"));
          child.emit("exit", 1, null);
        });
        return child;
      }
      assert.fail(`unexpected spawn of ${cmd} in tmux failure test`);
    };

    const receivedFromDaemon = [];
    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          receivedFromDaemon.push(JSON.parse(raw.toString("utf8")));
        } catch {
          // ignore non-JSON frames
        }
      });
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-fail",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-fail-test",
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      const terminal = receivedFromDaemon.find(
        (msg) =>
          msg?.type === "task_status_update" &&
          msg?.payload?.task_id === "task-tmux-fail" &&
          (msg.payload.status === "KILLED" || msg.payload.status === "FAILED"),
      );
      assert.ok(
        terminal,
        `daemon must report a terminal status when tmux session creation fails; got: ${JSON.stringify(receivedFromDaemon.map((m) => ({ type: m?.type, status: m?.payload?.status })))}`,
      );
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("reaps activeTaskProcesses entries whose tmux session has disappeared", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    const taskPayload = {
      task_id: "task-tmux-reap",
      project_id: "proj-tmux-reap",
      backend_type: "codex",
      initial_content: "reap me",
    };

    let hasSessionCalls = 0;
    let killSessionCalls = 0;
    let newSessionCalls = 0;

    const mockSpawn = (cmd, args) => {
      if (cmd === "tmux" && args?.[0] === "new-session") {
        newSessionCalls += 1;
        const child = new EventEmitter();
        child.pid = 77001;
        child.unref = () => {};
        child.kill = () => {};
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        // Successful detach.
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "has-session") {
        hasSessionCalls += 1;
        const child = new EventEmitter();
        child.unref = () => {};
        // Always claim the session is gone so the reaper cleans it up.
        setImmediate(() => child.emit("exit", 1, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "kill-session") {
        killSessionCalls += 1;
        const child = new EventEmitter();
        child.unref = () => {};
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      assert.fail(`unexpected spawn ${cmd} ${JSON.stringify(args)}`);
    };

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
      // Send stop_task much later — by the time it arrives the reaper should
      // already have cleared the entry, so the daemon must NOT issue a
      // tmux kill-session for it.
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            type: "stop_task",
            payload: { task_id: "task-tmux-reap", request_id: "stop-after-reap" },
          }),
        );
      }, 350);
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-reap",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-reap-test",
        TMUX_LIVENESS_POLL_MS: 60,
        // Disable the startup grace period so the sweep runs immediately.
        TMUX_REAP_GRACE_MS: 0,
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(newSessionCalls, 1, "expected exactly one tmux new-session spawn");
      assert.ok(
        hasSessionCalls >= 1,
        `expected the liveness reaper to invoke tmux has-session at least once (got ${hasSessionCalls})`,
      );
      assert.strictEqual(
        killSessionCalls,
        0,
        "stop_task arriving after the reaper removed the entry must not trigger tmux kill-session",
      );
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 700);
  });

  it("does not start the tmux liveness reaper when poll interval is 0", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    const taskPayload = {
      task_id: "task-tmux-noreap",
      project_id: "proj-tmux-noreap",
      backend_type: "codex",
    };

    let hasSessionCalls = 0;

    const mockSpawn = (cmd, args) => {
      if (cmd === "tmux" && args?.[0] === "new-session") {
        const child = new EventEmitter();
        child.pid = 71001;
        child.unref = () => {};
        child.kill = () => {};
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "has-session") {
        hasSessionCalls += 1;
        const child = new EventEmitter();
        child.unref = () => {};
        setImmediate(() => child.emit("exit", 1, null));
        return child;
      }
      assert.fail(`unexpected spawn ${cmd} ${JSON.stringify(args)}`);
    };

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-noreap",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-noreap-test",
        // Explicit zero disables the reaper.
        TMUX_LIVENESS_POLL_MS: 0,
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(
        hasSessionCalls,
        0,
        "reaper must not run when TMUX_LIVENESS_POLL_MS is 0",
      );
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 400);
  });

  it("does not treat a stuck tmux has-session probe as proof of death", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    const taskPayload = {
      task_id: "task-tmux-hang",
      project_id: "proj-tmux-hang",
      backend_type: "codex",
    };

    let probeKilled = false;
    let killSessionCalls = 0;

    const mockSpawn = (cmd, args) => {
      if (cmd === "tmux" && args?.[0] === "new-session") {
        const child = new EventEmitter();
        child.pid = 72001;
        child.unref = () => {};
        child.kill = () => {};
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "has-session") {
        // Simulate a wedged tmux server: the probe never exits on its own.
        // The daemon must kill it via the timeout path.
        const child = new EventEmitter();
        child.unref = () => {};
        child.kill = () => {
          probeKilled = true;
          // Surface the kill via a delayed exit so node bookkeeping is happy
          // — but the reaper has already settled by now.
          setImmediate(() => child.emit("exit", null, "SIGKILL"));
        };
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "kill-session") {
        killSessionCalls += 1;
        const child = new EventEmitter();
        child.unref = () => {};
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      assert.fail(`unexpected spawn ${cmd} ${JSON.stringify(args)}`);
    };

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
      // Issue stop_task long after the probe should have timed out.
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            type: "stop_task",
            payload: { task_id: "task-tmux-hang", request_id: "stop-hang" },
          }),
        );
      }, 350);
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-hang",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-hang-test",
        TMUX_LIVENESS_POLL_MS: 80,
        // Compress the 5s probe timeout so the test runs in well under 1s.
        TMUX_PROBE_TIMEOUT_MS: 50,
        // Disable the startup grace period so the sweep runs immediately.
        TMUX_REAP_GRACE_MS: 0,
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(probeKilled, true, "wedged has-session probe must be SIGKILLed by the timeout");
      // A probe that never answered says nothing about the session. Since the
      // reaper now converts "not alive" into an authoritative terminal status,
      // it must keep the record instead of guessing — so a later stop_task
      // still has a session to kill.
      assert.strictEqual(
        killSessionCalls,
        1,
        "an inconclusive probe must not retire the record; stop_task must still kill the session",
      );
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 700);
  });

  it("reports KILLED to backend when stopping a tmux-detached task", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    const taskPayload = {
      task_id: "task-tmux-stop-status",
      project_id: "proj-tmux-stop-status",
      backend_type: "codex",
      initial_content: "hello",
    };

    let killSessionTarget = null;

    const mockSpawn = (cmd, args) => {
      if (cmd === "tmux" && args?.[0] === "new-session") {
        const child = new EventEmitter();
        child.pid = 73001;
        child.unref = () => {};
        child.kill = () => {};
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "list-sessions") {
        // Used by handleStopTask's orphan-cleanup pass — return no
        // additional sessions for this test.
        const child = new EventEmitter();
        child.unref = () => {};
        child.stdout = new EventEmitter();
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "kill-session") {
        killSessionTarget = args[2];
        const child = new EventEmitter();
        child.unref = () => {};
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      assert.fail(`unexpected spawn ${cmd} ${JSON.stringify(args)}`);
    };

    const receivedFromDaemon = [];
    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          receivedFromDaemon.push(JSON.parse(raw.toString("utf8")));
        } catch {
          // ignore non-JSON
        }
      });
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
      // Stop after the tmux session is registered.
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            type: "stop_task",
            payload: {
              task_id: "task-tmux-stop-status",
              request_id: "stop-tmux-task",
              reason: "deleted_by_user",
            },
          }),
        );
      }, 200);
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-stop-status",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-stop-status",
        TMUX_LIVENESS_POLL_MS: 0,
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.ok(
        killSessionTarget && /^conductor-fire-task-tmux-stop-status-/.test(killSessionTarget),
        `expected tmux kill-session for the task's session, got: ${killSessionTarget}`,
      );
      const killedReport = receivedFromDaemon.find(
        (msg) =>
          msg?.type === "task_status_update" &&
          msg?.payload?.task_id === "task-tmux-stop-status" &&
          msg.payload.status === "KILLED",
      );
      assert.ok(
        killedReport,
        `daemon must report KILLED status for tmux-detached task on stop_task; got: ${JSON.stringify(receivedFromDaemon.map((m) => ({ type: m?.type, status: m?.payload?.status })))}`,
      );
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 700);
  });

  // RFC 0039: a persistent task's new round reuses the task id. In tmux mode the
  // previous round's record lingers until the liveness reaper, so the daemon has
  // to probe the session itself rather than wait on its own map.
  const runTmuxRoundReplacement = (t, { sessionAlive }, verify) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    const taskPayload = { task_id: "task-tmux-round", project_id: "proj-tmux-round", backend_type: "codex" };
    const calls = { newSession: 0, killSession: 0, hasSession: 0 };
    const received = [];
    const tmuxChild = (exitCode) => {
      const child = new EventEmitter();
      child.pid = 74000 + calls.newSession;
      child.unref = () => {};
      child.kill = () => {};
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => child.emit("exit", exitCode, null));
      return child;
    };
    const mockSpawn = (cmd, args) => {
      if (cmd !== "tmux") assert.fail(`unexpected spawn ${cmd}`);
      if (args?.[0] === "new-session") {
        calls.newSession += 1;
        return tmuxChild(0);
      }
      if (args?.[0] === "has-session") {
        calls.hasSession += 1;
        return tmuxChild(sessionAlive ? 0 : 1);
      }
      if (args?.[0] === "kill-session") {
        calls.killSession += 1;
        return tmuxChild(0);
      }
      if (args?.[0] === "list-sessions") return tmuxChild(0);
      assert.fail(`unexpected tmux ${JSON.stringify(args)}`);
    };

    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          received.push(JSON.parse(raw.toString("utf8")));
        } catch {
          // ignore non-JSON
        }
      });
      ws.send(JSON.stringify({ type: "create_task", payload: { ...taskPayload, request_id: "round-1" } }));
      setTimeout(() => {
        ws.send(JSON.stringify({
          type: "create_task",
          payload: { ...taskPayload, request_id: "round-2", replace_existing_fire: true },
        }));
      }, 200);
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-round",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-round",
        TMUX_LIVENESS_POLL_MS: 0,
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) =>
          cmd === "tmux" && args?.[0] === "-V"
            ? { status: 0, error: null, pid: 12345 }
            : { status: 1, error: new Error("ENOENT"), pid: undefined },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    return new Promise((resolve) => {
      setTimeout(() => {
        const killedReports = received.filter(
          (msg) => msg?.type === "task_status_update" && msg.payload?.status === "KILLED",
        );
        verify({ calls, killedReports });
        if (daemon && typeof daemon.close === "function") {
          daemon.close();
          daemon = null;
        }
        resolve();
      }, 800);
    });
  };

  it("starts a replacement round once the previous tmux session is gone (RFC 0039)", async (t) => {
    await runTmuxRoundReplacement(t, { sessionAlive: false }, ({ calls, killedReports }) => {
      assert.strictEqual(calls.hasSession, 1);
      assert.strictEqual(calls.killSession, 0);
      assert.strictEqual(calls.newSession, 2, "the new round must spawn instead of being ignored as a duplicate");
      assert.deepStrictEqual(killedReports, []);
    });
  });

  it("stops a still-alive previous tmux round without reporting it KILLED (RFC 0039)", async (t) => {
    await runTmuxRoundReplacement(t, { sessionAlive: true }, ({ calls, killedReports }) => {
      assert.strictEqual(calls.killSession, 1);
      assert.strictEqual(calls.newSession, 2);
      assert.deepStrictEqual(killedReports, [], "the old round's KILLED would land on the new round");
    });
  });

  it("fails the new round when the previous fire does not exit (RFC 0039)", (t, done) => {
    const previousGrace = process.env.CONDUCTOR_DAEMON_FORCE_STOP_GRACE_MS;
    process.env.CONDUCTOR_DAEMON_FORCE_STOP_GRACE_MS = "150";
    t.after(() => restoreEnv("CONDUCTOR_DAEMON_FORCE_STOP_GRACE_MS", previousGrace));

    const taskPayload = { task_id: "task-round-stuck", project_id: "proj-round-stuck", backend_type: "codex" };
    let spawnCount = 0;
    const killSignals = [];
    const received = [];
    const mockSpawn = () => {
      spawnCount += 1;
      return {
        pid: 53000 + spawnCount,
        on: () => {},
        kill: (signal) => killSignals.push(signal),
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          received.push(JSON.parse(raw.toString("utf8")));
        } catch {
          // ignore non-JSON
        }
      });
      ws.send(JSON.stringify({ type: "create_task", payload: { ...taskPayload, request_id: "stuck-1" } }));
      setTimeout(() => {
        ws.send(JSON.stringify({
          type: "create_task",
          payload: { ...taskPayload, request_id: "stuck-2", replace_existing_fire: true },
        }));
      }, 100);
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-round-stuck",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-round-stuck",
      },
      {
        spawn: mockSpawn,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: true, json: async () => [] }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(spawnCount, 1);
      assert.ok(killSignals.includes("SIGTERM"), "the daemon must try to stop the previous round itself");
      const failure = received.find(
        (msg) => msg?.type === "task_status_update" && msg.payload?.status === "KILLED",
      );
      assert.match(failure?.payload?.summary ?? "", /previous round is still running/);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 700);
  });

  it("refuses restart_task with a tmux-aware error message when the tmux session is still alive", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    const taskPayload = {
      task_id: "task-tmux-restart-alive",
      project_id: "proj-tmux-restart-alive",
      backend_type: "codex",
    };

    const restartPayload = {
      mode: "resume_inplace",
      source_task_id: "task-tmux-restart-alive",
      target_task_id: "task-tmux-restart-alive",
      project_id: "proj-tmux-restart-alive",
      title: "Restart tmux task",
      source_backend_type: "codex",
      source_session_id: "sess-tmux-restart-1",
      target_backend_type: "codex",
      request_id: "req-restart-tmux-alive",
    };

    let newSessionCalls = 0;
    let hasSessionCalls = 0;

    const mockSpawn = (cmd, args) => {
      if (cmd === "tmux" && args?.[0] === "new-session") {
        newSessionCalls += 1;
        const child = new EventEmitter();
        child.pid = 86001;
        child.unref = () => {};
        child.kill = () => {};
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "has-session") {
        hasSessionCalls += 1;
        const child = new EventEmitter();
        child.unref = () => {};
        // Pretend the session is alive — restart must be refused.
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "list-sessions") {
        const child = new EventEmitter();
        child.unref = () => {};
        child.stdout = new EventEmitter();
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      assert.fail(`unexpected spawn ${cmd} ${JSON.stringify(args)}`);
    };

    const receivedFromDaemon = [];
    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          receivedFromDaemon.push(JSON.parse(raw.toString("utf8")));
        } catch {
          // ignore
        }
      });
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
      // Fire restart after the task is registered.
      setTimeout(() => {
        ws.send(JSON.stringify({ type: "restart_task", payload: restartPayload }));
      }, 200);
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-restart-alive",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-restart-alive",
        TMUX_LIVENESS_POLL_MS: 0,
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(newSessionCalls, 1, "create_task should spawn exactly one tmux session");
      assert.ok(hasSessionCalls >= 1, "expected restart_task to probe tmux has-session");
      const refusal = receivedFromDaemon.find(
        (msg) =>
          msg?.type === "task_status_update" &&
          msg?.payload?.task_id === "task-tmux-restart-alive" &&
          msg.payload.status === "KILLED" &&
          typeof msg.payload.summary === "string" &&
          msg.payload.summary.includes("tmux session"),
      );
      assert.ok(
        refusal,
        `daemon must refuse restart_task with a tmux-aware error message; got: ${JSON.stringify(receivedFromDaemon.map((m) => m?.payload?.summary).filter(Boolean))}`,
      );
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 700);
  });

  it("clears stale tmux activeTaskProcesses entry on restart_task when the session has already died", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    const taskPayload = {
      task_id: "task-tmux-restart-dead",
      project_id: "proj-tmux-restart-dead",
      backend_type: "codex",
    };

    const restartPayload = {
      mode: "resume_inplace",
      source_task_id: "task-tmux-restart-dead",
      target_task_id: "task-tmux-restart-dead",
      project_id: "proj-tmux-restart-dead",
      title: "Restart tmux task with dead session",
      source_backend_type: "codex",
      source_session_id: "sess-tmux-restart-2",
      target_backend_type: "codex",
      request_id: "req-restart-tmux-dead",
    };

    let newSessionCalls = 0;
    let hasSessionCalls = 0;

    const mockSpawn = (cmd, args) => {
      if (cmd === "tmux" && args?.[0] === "new-session") {
        newSessionCalls += 1;
        const child = new EventEmitter();
        child.pid = 87000 + newSessionCalls;
        child.unref = () => {};
        child.kill = () => {};
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "has-session") {
        hasSessionCalls += 1;
        const child = new EventEmitter();
        child.unref = () => {};
        // Pretend the session is gone — restart must clear the stale
        // entry and proceed (which will spawn a fresh tmux new-session).
        setImmediate(() => child.emit("exit", 1, null));
        return child;
      }
      if (cmd === "tmux" && args?.[0] === "list-sessions") {
        const child = new EventEmitter();
        child.unref = () => {};
        child.stdout = new EventEmitter();
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      assert.fail(`unexpected spawn ${cmd} ${JSON.stringify(args)}`);
    };

    const receivedFromDaemon = [];
    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          receivedFromDaemon.push(JSON.parse(raw.toString("utf8")));
        } catch {
          // ignore
        }
      });
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
      setTimeout(() => {
        ws.send(JSON.stringify({ type: "restart_task", payload: restartPayload }));
      }, 200);
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-restart-dead",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-restart-dead",
        TMUX_LIVENESS_POLL_MS: 0,
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.ok(hasSessionCalls >= 1, "expected restart_task to probe tmux has-session");
      // The "task already active" refusal must NOT be sent — the stale
      // entry was cleared, so the gating treated this as a non-active
      // task. Don't assert success of the actual restart (that exercises
      // many unrelated code paths beyond the gating fix).
      const aliveRefusal = receivedFromDaemon.find(
        (msg) =>
          msg?.type === "task_status_update" &&
          msg?.payload?.task_id === "task-tmux-restart-dead" &&
          msg.payload.status === "KILLED" &&
          typeof msg.payload.summary === "string" &&
          msg.payload.summary.includes("task already active"),
      );
      assert.strictEqual(
        aliveRefusal,
        undefined,
        `restart_task must not be refused as 'already active' once the dead session entry is cleared; saw: ${aliveRefusal ? JSON.stringify(aliveRefusal.payload) : ""}`,
      );
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 700);
  });

  it("kills orphan tmux sessions on stop_task even when no in-memory record exists", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    // Two stale sessions for the same task id (e.g. left over after a
    // daemon crash + restart) plus an unrelated session that must NOT
    // be touched.
    const orphanSessionA = "conductor-fire-task-zombie-aaaa1111";
    const orphanSessionB = "conductor-fire-task-zombie-bbbb2222";
    const unrelatedSession = "conductor-fire-task-other-cccc3333";

    const killSessionTargets = [];
    let listSessionsCalls = 0;

    const mockSpawn = (cmd, args) => {
      assert.strictEqual(cmd, "tmux");
      if (args?.[0] === "list-sessions") {
        listSessionsCalls += 1;
        const child = new EventEmitter();
        child.unref = () => {};
        child.stdout = new EventEmitter();
        setImmediate(() => {
          child.stdout.emit(
            "data",
            Buffer.from(`${orphanSessionA}\n${orphanSessionB}\n${unrelatedSession}\n`),
          );
          child.emit("exit", 0, null);
        });
        return child;
      }
      if (args?.[0] === "kill-session") {
        // args is ["kill-session", "-t", sessionName]
        killSessionTargets.push(args[2]);
        const child = new EventEmitter();
        child.unref = () => {};
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      assert.fail(`unexpected tmux subcommand ${JSON.stringify(args)}`);
    };

    wss.once("connection", (ws) => {
      // Send stop_task without ever creating the task — daemon has no
      // in-memory record, so the only path to kill the orphans is via
      // the name-prefix sweep.
      ws.send(
        JSON.stringify({
          type: "stop_task",
          payload: { task_id: "task-zombie", request_id: "stop-zombie" },
        }),
      );
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-orphan",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-orphan-test",
        // Disable the periodic reaper so it doesn't race with our assertions.
        TMUX_LIVENESS_POLL_MS: 0,
      },
      {
        spawn: mockSpawn,
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.ok(listSessionsCalls >= 1, "expected daemon to call tmux list-sessions on stop_task");
      assert.deepStrictEqual(
        killSessionTargets.sort(),
        [orphanSessionA, orphanSessionB].sort(),
        `expected only the two task-zombie sessions to be killed; got: ${killSessionTargets.join(", ")}`,
      );
      assert.ok(
        !killSessionTargets.includes(unrelatedSession),
        "must not kill sessions belonging to other tasks",
      );
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("falls back to direct spawn when fire_tmux_mode is enabled but tmux is missing", (t, done) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    const taskPayload = {
      task_id: "task-tmux-missing",
      project_id: "proj-tmux-missing",
      backend_type: "codex",
      initial_content: "fallback hello",
    };

    const directSpawnCalls = [];

    const mockSpawn = (cmd, args, opts) => {
      // When tmux is missing, the daemon must NOT shell out to tmux at all.
      if (cmd === "tmux") {
        assert.fail("daemon should not spawn tmux after the availability probe fails");
      }
      directSpawnCalls.push({ cmd, args, opts });
      assert.strictEqual(cmd, process.execPath);
      assert.ok(args.includes("/tmp/cli.js"));
      assert.ok(args.includes("--backend"));
      assert.ok(args.includes("codex"));
      const child = new EventEmitter();
      child.pid = 24690;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      return child;
    };

    let probeCalls = 0;
    const mockSpawnSync = (cmd, args) => {
      if (cmd === "tmux" && args && args[0] === "-V") {
        probeCalls += 1;
        // Simulate ENOENT — tmux is not installed on PATH.
        return { status: null, error: new Error("spawn tmux ENOENT"), pid: undefined };
      }
      return { status: 1, error: new Error("unexpected spawnSync call"), pid: undefined };
    };

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-missing",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tmux-fallback",
      },
      {
        spawn: mockSpawn,
        spawnSync: mockSpawnSync,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {}, on: () => {} }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(probeCalls, 1, "expected exactly one tmux -V availability probe");
      assert.strictEqual(directSpawnCalls.length >= 1, true, "expected fallback direct spawn of node CLI");
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("creates and uses an isolated git worktree when launch_config requests it", (t, done) => {
    const previousPwd = process.env.PWD;
    process.env.PWD = "/tmp/daemon-start";
    t.after(() => restoreEnv("PWD", previousPwd));

    const taskPayload = {
      task_id: "task-worktree",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        worktreeId: "task-worktree",
        worktreeBranch: "task-worktree",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo/packages/app",
        projectRelativePath: "packages/app",
      },
    };

    const spawnCalls = [];
    let renameCalled = false;

    const mockSpawn = (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      if (cmd === "git") {
        assert.deepStrictEqual(args, [
          "-C",
          "/tmp/repo",
          "worktree",
          "add",
          "-b",
          "task-worktree",
          "/tmp/repo/packages/app/.conductor/worktrees/task-worktree",
          "main",
        ]);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setImmediate(() => child.emit("close", 0));
        return child;
      }

      assert.strictEqual(cmd, process.execPath);
      assert.strictEqual(opts.cwd, "/tmp/repo/packages/app/.conductor/worktrees/task-worktree/packages/app");
      assert.strictEqual(opts.env.PWD, "/tmp/repo/packages/app/.conductor/worktrees/task-worktree/packages/app");
      return {
        pid: 24684,
        on: () => {},
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree",
      },
      {
        spawn: mockSpawn,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath.endsWith("daemon.pid") ? false : false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {
          renameCalled = true;
        },
        createWriteStream: (filePath) => {
          assert.strictEqual(
            filePath,
            "/tmp/repo/packages/app/.conductor/worktrees/task-worktree/packages/app/conductor.log",
          );
          return {
            write: () => {},
            end: () => {},
          };
        },
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(spawnCalls.length, 2);
      assert.strictEqual(spawnCalls[0].cmd, "git");
      assert.strictEqual(renameCalled, false);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("waits for the owner instead of creating the branch when worktreeReuseOnly is set", (t, done) => {
    const previousPwd = process.env.PWD;
    process.env.PWD = "/tmp/daemon-start";
    t.after(() => restoreEnv("PWD", previousPwd));

    const worktreeRoot = "/tmp/repo/packages/app/.conductor/worktrees/shared-branch";
    const finalCwd = `${worktreeRoot}/packages/app`;
    const taskPayload = {
      task_id: "task-reviewer",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        // Same identity as the owner (so teardown still sees a shared root),
        // but this member must never run `git worktree add`.
        worktreeId: "task-worker",
        worktreeBranch: "shared-branch",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo/packages/app",
        projectRelativePath: "packages/app",
        worktreeReuseOnly: true,
      },
    };

    // The worktree does NOT exist when the reviewer starts — this is the real
    // race. Without the reuse-only guard the reviewer would sail past the
    // `.git` check and run `git worktree add -b shared-branch` against the
    // branch its owner is creating at the same moment.
    // `.git` lands first (as `git worktree add` returns), the ready marker only
    // once the owner has finished submodules + symlinks. A reuse-only member
    // must wait for the marker, not for `.git`.
    let ownerCreatedWorktree = false;
    let ownerFinished = false;
    const addTimer = setTimeout(() => {
      ownerCreatedWorktree = true;
    }, 80);
    const readyTimer = setTimeout(() => {
      ownerFinished = true;
    }, 200);
    t.after(() => {
      clearTimeout(addTimer);
      clearTimeout(readyTimer);
    });

    const spawnCalls = [];
    const mockSpawn = (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      if (cmd === "git") {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setImmediate(() => child.emit("close", 0));
        return child;
      }
      return {
        pid: 24685,
        on: () => {},
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-reuse",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-reuse",
      },
      {
        spawn: mockSpawn,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => {
          if (filePath === path.join(worktreeRoot, ".git")) {
            return ownerCreatedWorktree;
          }
          if (filePath === `${worktreeRoot}.ready`) {
            return ownerFinished;
          }
          return false;
        },
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      const gitCalls = spawnCalls.filter((call) => call.cmd === "git");
      assert.deepStrictEqual(
        gitCalls.map((call) => call.args),
        [],
        "reuse-only member must not run any git command",
      );
      // It still has to land in the shared worktree once the owner is done.
      const runtimeCalls = spawnCalls.filter((call) => call.cmd === process.execPath);
      assert.strictEqual(runtimeCalls.length, 1);
      assert.strictEqual(runtimeCalls[0].opts.cwd, finalCwd);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 1500);
  });

  it("does not start a reuse-only task in a half-prepared worktree", (t, done) => {
    const previousPwd = process.env.PWD;
    process.env.PWD = "/tmp/daemon-start";
    t.after(() => restoreEnv("PWD", previousPwd));
    const previousWait = process.env.CONDUCTOR_WORKTREE_REUSE_WAIT_TIMEOUT_MS;
    const previousPoll = process.env.CONDUCTOR_WORKTREE_REUSE_POLL_INTERVAL_MS;
    process.env.CONDUCTOR_WORKTREE_REUSE_WAIT_TIMEOUT_MS = "300";
    process.env.CONDUCTOR_WORKTREE_REUSE_POLL_INTERVAL_MS = "50";
    t.after(() => {
      restoreEnv("CONDUCTOR_WORKTREE_REUSE_WAIT_TIMEOUT_MS", previousWait);
      restoreEnv("CONDUCTOR_WORKTREE_REUSE_POLL_INTERVAL_MS", previousPoll);
    });

    const worktreeRoot = "/tmp/repo/packages/app/.conductor/worktrees/half-built";
    const taskPayload = {
      task_id: "task-reviewer-half",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        worktreeId: "task-worker",
        worktreeBranch: "half-built",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo/packages/app",
        projectRelativePath: "packages/app",
        worktreeReuseOnly: true,
      },
    };

    const spawnCalls = [];
    const mockSpawn = (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      if (cmd === "git") {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setImmediate(() => child.emit("close", 0));
        return child;
      }
      return {
        pid: 24686,
        on: () => {},
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-half",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-half",
      },
      {
        spawn: mockSpawn,
        mkdirSync: () => {},
        writeFileSync: () => {},
        // The owner created the worktree then died before finishing: `.git`
        // exists, the ready marker never appears.
        existsSync: (filePath) => filePath === path.join(worktreeRoot, ".git"),
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      // It must neither adopt the half-built tree nor try to build it itself.
      assert.deepStrictEqual(
        spawnCalls.map((call) => call.cmd),
        [],
        "reuse-only task must not launch in a half-prepared worktree",
      );
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 1200);
  });

  it("syncs git submodules automatically when a task worktree has .gitmodules", (t, done) => {
    const taskPayload = {
      task_id: "task-worktree-submodules",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        worktreeId: "task-worktree-submodules",
        worktreeBranch: "task-worktree-submodules",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo",
        projectRelativePath: ".",
      },
    };

    const worktreeRoot = "/tmp/repo/.conductor/worktrees/task-worktree-submodules";
    const gitCalls = [];
    let runnerSpawned = false;
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-submodules",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-submodules",
      },
      {
        spawn: (cmd, args, opts) => {
          if (cmd === "git") {
            gitCalls.push({ args, opts });
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => child.emit("close", 0));
            return child;
          }

          assert.strictEqual(cmd, process.execPath);
          assert.strictEqual(opts.cwd, worktreeRoot);
          runnerSpawned = true;
          return {
            pid: 24688,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => filePath === path.join(worktreeRoot, ".gitmodules"),
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      try {
        assert.deepStrictEqual(
          gitCalls.map((entry) => entry.args),
          [
            [
              "-C",
              "/tmp/repo",
              "worktree",
              "add",
              "-b",
              "task-worktree-submodules",
              worktreeRoot,
              "main",
            ],
            ["-C", worktreeRoot, "submodule", "sync", "--recursive"],
            ["-C", worktreeRoot, "submodule", "update", "--init", "--recursive"],
          ],
        );
        assert.strictEqual(runnerSpawned, true);
        if (daemonInstance && typeof daemonInstance.close === "function") {
          daemonInstance.close();
        }
        done();
      } catch (error) {
        if (daemonInstance && typeof daemonInstance.close === "function") {
          daemonInstance.close();
        }
        done(error);
      }
    }, 500);
  });

  it("skips git submodule sync when worktree.sync_submodules is false", (t, done) => {
    const taskPayload = {
      task_id: "task-worktree-submodules-disabled",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        worktreeId: "task-worktree-submodules-disabled",
        worktreeBranch: "task-worktree-submodules-disabled",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo",
        projectRelativePath: ".",
      },
    };

    const worktreeRoot = "/tmp/repo/.conductor/worktrees/task-worktree-submodules-disabled";
    const gitCalls = [];
    let runnerSpawned = false;
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-submodules-disabled",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-submodules-disabled",
      },
      {
        spawn: (cmd, args, opts) => {
          if (cmd === "git") {
            gitCalls.push({ args, opts });
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setImmediate(() => child.emit("close", 0));
            return child;
          }

          assert.strictEqual(cmd, process.execPath);
          assert.strictEqual(opts.cwd, worktreeRoot);
          runnerSpawned = true;
          return {
            pid: 24689,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) =>
          filePath === "/tmp/repo/.conductor/settings.yaml" ||
          filePath === path.join(worktreeRoot, ".gitmodules"),
        readFileSync: (filePath) => {
          assert.strictEqual(filePath, "/tmp/repo/.conductor/settings.yaml");
          return [
            "worktree:",
            "  sync_submodules: false",
            "",
          ].join("\n");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      try {
        assert.deepStrictEqual(
          gitCalls.map((entry) => entry.args),
          [
            [
              "-C",
              "/tmp/repo",
              "worktree",
              "add",
              "-b",
              "task-worktree-submodules-disabled",
              worktreeRoot,
              "main",
            ],
          ],
        );
        assert.strictEqual(runnerSpawned, true);
        if (daemonInstance && typeof daemonInstance.close === "function") {
          daemonInstance.close();
        }
        done();
      } catch (error) {
        if (daemonInstance && typeof daemonInstance.close === "function") {
          daemonInstance.close();
        }
        done(error);
      }
    }, 500);
  });

  it("bounds optional sync_branch before preparing an isolated worktree", (t, done) => {
    const previousTimeout = process.env.CONDUCTOR_WORKTREE_SYNC_TIMEOUT_MS;
    process.env.CONDUCTOR_WORKTREE_SYNC_TIMEOUT_MS = "5";

    const taskPayload = {
      task_id: "task-worktree-sync-timeout",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        worktreeId: "task-worktree-sync-timeout",
        worktreeBranch: "task-worktree-sync-timeout",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo",
        projectRelativePath: ".",
      },
    };

    const gitCalls = [];
    let fetchKilled = false;
    let runnerSpawned = false;
    let daemonInstance = null;

    const closeAndRestore = () => {
      restoreEnv("CONDUCTOR_WORKTREE_SYNC_TIMEOUT_MS", previousTimeout);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
        daemonInstance = null;
      }
    };

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-sync-timeout",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-sync-timeout",
      },
      {
        spawn: (cmd, args, opts) => {
          if (cmd === "git") {
            gitCalls.push({ args, opts });
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = (signal) => {
              if (args.includes("fetch") && signal === "SIGTERM") {
                fetchKilled = true;
              }
            };

            if (args.includes("remote")) {
              setImmediate(() => {
                child.stdout.emit("data", "origin\n");
                child.emit("close", 0);
              });
              return child;
            }
            if (args.includes("fetch")) {
              return child;
            }
            if (args.includes("worktree")) {
              setImmediate(() => child.emit("close", 0));
              return child;
            }
            throw new Error(`unexpected git command: ${args.join(" ")}`);
          }

          assert.strictEqual(cmd, process.execPath);
          assert.strictEqual(opts.cwd, "/tmp/repo/.conductor/worktrees/task-worktree-sync-timeout");
          runnerSpawned = true;
          return {
            pid: 24686,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) =>
          filePath === "/tmp/repo/.conductor/settings.yaml"
            ? true
            : false,
        readFileSync: (filePath) => {
          assert.strictEqual(filePath, "/tmp/repo/.conductor/settings.yaml");
          return [
            "worktree:",
            "  sync_branch: true",
            "",
          ].join("\n");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      try {
        assert.deepStrictEqual(
          gitCalls.map((entry) => entry.args.slice(2, 4)),
          [
            ["remote"],
            ["fetch"],
            ["worktree", "add"],
          ],
        );
        assert.strictEqual(fetchKilled, true);
        assert.strictEqual(runnerSpawned, true);
        closeAndRestore();
        done();
      } catch (error) {
        closeAndRestore();
        done(error);
      }
    }, 250);
  });

  it("removes an isolated git worktree when cleanup_task_worktree is requested", async () => {
    let handler;
    const events = [];
    const spawnCalls = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:65535",
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-cleanup",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-cleanup",
      },
      {
        spawn: (cmd, args) => {
          spawnCalls.push({ cmd, args });
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => {};
          setImmediate(() => {
            if (args.includes("status")) {
              child.stdout.emit("data", "");
            }
            child.emit("close", 0);
          });
          return child;
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (targetPath) =>
          targetPath === "/tmp/repo/packages/app/.conductor/worktrees/task-worktree" ||
          targetPath === "/tmp/repo/packages/app/.conductor/worktrees/task-worktree/packages/app",
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({}) }),
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            events.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "cleanup_task_worktree",
      payload: {
        request_id: "req-cleanup-1",
        task_id: "task-worktree",
        project_id: "proj-git",
        launch_config: {
          worktree: true,
          worktreeId: "task-worktree",
          worktreeBranch: "task-worktree",
          worktreeBaseRef: "main",
          projectRepoRoot: "/tmp/repo",
          projectWorkspacePath: "/tmp/repo/packages/app",
          projectRelativePath: "packages/app",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.deepStrictEqual(spawnCalls, [
      {
        cmd: "git",
        args: [
          "-C",
          "/tmp/repo/packages/app/.conductor/worktrees/task-worktree/packages/app",
          "status",
          "--porcelain",
        ],
      },
      {
        cmd: "git",
        args: [
          "-C",
          "/tmp/repo",
          "worktree",
          "remove",
          "/tmp/repo/packages/app/.conductor/worktrees/task-worktree",
        ],
      },
    ]);
    assert.deepStrictEqual(events, [
      {
        type: "agent_command_ack",
        payload: {
          request_id: "req-cleanup-1",
          task_id: "task-worktree",
          event_type: "cleanup_task_worktree",
          accepted: true,
        },
      },
      {
        type: "task_worktree_cleanup_result",
        payload: {
          request_id: "req-cleanup-1",
          task_id: "task-worktree",
          daemon_host: "daemon-worktree-cleanup",
          worktree_branch: "task-worktree",
          removed_path: "/tmp/repo/packages/app/.conductor/worktrees/task-worktree",
          cleaned: true,
          error: null,
          cleaned_at: events[1]?.payload?.cleaned_at,
        },
      },
    ]);
    assert.ok(typeof events[1]?.payload?.cleaned_at === "string");

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("forces isolated git worktree removal for task delete cleanup", async () => {
    let handler;
    const events = [];
    const spawnCalls = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:65535",
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-cleanup-force",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-cleanup-force",
      },
      {
        spawn: (cmd, args) => {
          spawnCalls.push({ cmd, args });
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => {};
          setImmediate(() => {
            child.emit("close", 0);
          });
          return child;
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (targetPath) =>
          targetPath === "/tmp/repo/packages/app/.conductor/worktrees/task-worktree-force" ||
          targetPath === "/tmp/repo/packages/app/.conductor/worktrees/task-worktree-force/packages/app",
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({}) }),
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            events.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "cleanup_task_worktree",
      payload: {
        request_id: "req-cleanup-force-1",
        task_id: "task-worktree-force",
        project_id: "proj-git",
        force: true,
        launch_config: {
          worktree: true,
          worktreeId: "task-worktree-force",
          worktreeBranch: "task-worktree-force",
          worktreeBaseRef: "main",
          projectRepoRoot: "/tmp/repo",
          projectWorkspacePath: "/tmp/repo/packages/app",
          projectRelativePath: "packages/app",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.deepStrictEqual(spawnCalls, [
      {
        cmd: "git",
        args: [
          "-C",
          "/tmp/repo",
          "worktree",
          "remove",
          "--force",
          "/tmp/repo/packages/app/.conductor/worktrees/task-worktree-force",
        ],
      },
    ]);
    assert.deepStrictEqual(events, [
      {
        type: "agent_command_ack",
        payload: {
          request_id: "req-cleanup-force-1",
          task_id: "task-worktree-force",
          event_type: "cleanup_task_worktree",
          accepted: true,
        },
      },
      {
        type: "task_worktree_cleanup_result",
        payload: {
          request_id: "req-cleanup-force-1",
          task_id: "task-worktree-force",
          daemon_host: "daemon-worktree-cleanup-force",
          worktree_branch: "task-worktree-force",
          removed_path: "/tmp/repo/packages/app/.conductor/worktrees/task-worktree-force",
          cleaned: true,
          error: null,
          cleaned_at: events[1]?.payload?.cleaned_at,
        },
      },
    ]);
    assert.ok(typeof events[1]?.payload?.cleaned_at === "string");

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("creates configured project-local symlinks after preparing a worktree", (t, done) => {
    const taskPayload = {
      task_id: "task-worktree-links",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        worktreeId: "task-worktree-links",
        worktreeBranch: "task-worktree-links",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo",
        projectRelativePath: ".",
      },
    };

    const symlinkCalls = [];
    const gitLsFilesPaths = [];
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-symlink",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-symlink",
      },
      {
        spawn: (cmd, args, opts) => {
          if (cmd === "git") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            if (args[2] === "ls-files") {
              assert.strictEqual(opts.cwd, "/tmp/repo");
              gitLsFilesPaths.push(args[4]);
              setImmediate(() => child.emit("close", 0));
              return child;
            }
            assert.deepStrictEqual(args, [
              "-C",
              "/tmp/repo",
              "worktree",
              "add",
              "-b",
              "task-worktree-links",
              "/tmp/repo/.conductor/worktrees/task-worktree-links",
              "main",
            ]);
            setImmediate(() => child.emit("close", 0));
            return child;
          }

          assert.strictEqual(cmd, process.execPath);
          assert.strictEqual(opts.cwd, "/tmp/repo/.conductor/worktrees/task-worktree-links");
          return {
            pid: 24685,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        // Sources must exist: a symlink whose source is absent is skipped
        // rather than created (it would only produce a dangling link).
        existsSync: (filePath) =>
          [
            "/tmp/repo/.conductor/settings.yaml",
            "/tmp/repo/node_modules",
            "/tmp/repo/packages/shared/.env.local",
          ].includes(filePath),
        lstatSync: () => {
          throw enoent();
        },
        readlinkSync: () => {
          throw new Error("unexpected readlink");
        },
        symlinkSync: (targetPath, linkPath) => {
          symlinkCalls.push([targetPath, linkPath]);
        },
        readFileSync: (filePath) => {
          assert.strictEqual(filePath, "/tmp/repo/.conductor/settings.yaml");
          return [
            "worktree:",
            "  symlink:",
            "    - node_modules",
            "    - packages/shared/.env.local",
            "",
          ].join("\n");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      assert.deepStrictEqual(gitLsFilesPaths, [
        "node_modules",
        "packages/shared/.env.local",
      ]);
      assert.deepStrictEqual(symlinkCalls, [
        [
          "../../../node_modules",
          "/tmp/repo/.conductor/worktrees/task-worktree-links/node_modules",
        ],
        [
          "../../../../../packages/shared/.env.local",
          "/tmp/repo/.conductor/worktrees/task-worktree-links/packages/shared/.env.local",
        ],
      ]);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
      done();
    }, 500);
  });

  it("reads legacy setttings.yaml and splits legacy symlink strings into separate paths", (t, done) => {
    const taskPayload = {
      task_id: "task-worktree-legacy-links",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        worktreeId: "task-worktree-legacy-links",
        worktreeBranch: "task-worktree-legacy-links",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo",
        projectRelativePath: ".",
      },
    };

    const symlinkCalls = [];
    const gitLsFilesPaths = [];
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-legacy-symlink",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-legacy-symlink",
      },
      {
        spawn: (cmd, args, opts) => {
          if (cmd === "git") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            if (args[2] === "ls-files") {
              assert.strictEqual(opts.cwd, "/tmp/repo");
              gitLsFilesPaths.push(args[4]);
              setImmediate(() => child.emit("close", 0));
              return child;
            }
            assert.deepStrictEqual(args, [
              "-C",
              "/tmp/repo",
              "worktree",
              "add",
              "-b",
              "task-worktree-legacy-links",
              "/tmp/repo/.conductor/worktrees/task-worktree-legacy-links",
              "main",
            ]);
            setImmediate(() => child.emit("close", 0));
            return child;
          }

          assert.strictEqual(cmd, process.execPath);
          assert.strictEqual(opts.cwd, "/tmp/repo/.conductor/worktrees/task-worktree-legacy-links");
          return {
            pid: 24686,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        // Sources must exist: a symlink whose source is absent is skipped
        // rather than created (it would only produce a dangling link).
        existsSync: (filePath) =>
          [
            "/tmp/repo/.conductor/setttings.yaml",
            "/tmp/repo/web/node_modules",
            "/tmp/repo/cli/node_modules",
            "/tmp/repo/web/.env",
            "/tmp/repo/Makefile",
          ].includes(filePath),
        lstatSync: () => {
          throw enoent();
        },
        readlinkSync: () => {
          throw new Error("unexpected readlink");
        },
        symlinkSync: (targetPath, linkPath) => {
          symlinkCalls.push([targetPath, linkPath]);
        },
        readFileSync: (filePath) => {
          assert.strictEqual(filePath, "/tmp/repo/.conductor/setttings.yaml");
          return [
            "worktree:",
            "  symlink:",
            "    web/node_modules",
            "    cli/node_modules",
            "    web/.env",
            "    Makefile",
            "",
          ].join("\n");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      assert.deepStrictEqual(gitLsFilesPaths, [
        "web/node_modules",
        "cli/node_modules",
        "web/.env",
        "Makefile",
      ]);
      assert.deepStrictEqual(symlinkCalls, [
        [
          "../../../../web/node_modules",
          "/tmp/repo/.conductor/worktrees/task-worktree-legacy-links/web/node_modules",
        ],
        [
          "../../../../cli/node_modules",
          "/tmp/repo/.conductor/worktrees/task-worktree-legacy-links/cli/node_modules",
        ],
        [
          "../../../../web/.env",
          "/tmp/repo/.conductor/worktrees/task-worktree-legacy-links/web/.env",
        ],
        [
          "../../../Makefile",
          "/tmp/repo/.conductor/worktrees/task-worktree-legacy-links/Makefile",
        ],
      ]);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
      done();
    }, 500);
  });

  it("skips configured symlinks when the path is tracked by git", (t, done) => {
    const taskPayload = {
      task_id: "task-worktree-tracked-links",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        worktreeId: "task-worktree-tracked-links",
        worktreeBranch: "task-worktree-tracked-links",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo",
        projectRelativePath: ".",
      },
    };

    const symlinkCalls = [];
    const gitLsFilesPaths = [];
    const lstatCalls = [];
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-tracked-symlink",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-tracked-symlink",
      },
      {
        spawn: (cmd, args, opts) => {
          if (cmd === "git") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            if (args[2] === "ls-files") {
              assert.strictEqual(opts.cwd, "/tmp/repo");
              gitLsFilesPaths.push(args[4]);
              setImmediate(() => {
                if (args[4] === "data") {
                  child.stdout.emit("data", "data/places.json\n");
                }
                child.emit("close", 0);
              });
              return child;
            }
            assert.deepStrictEqual(args, [
              "-C",
              "/tmp/repo",
              "worktree",
              "add",
              "-b",
              "task-worktree-tracked-links",
              "/tmp/repo/.conductor/worktrees/task-worktree-tracked-links",
              "main",
            ]);
            setImmediate(() => child.emit("close", 0));
            return child;
          }

          assert.strictEqual(cmd, process.execPath);
          assert.strictEqual(opts.cwd, "/tmp/repo/.conductor/worktrees/task-worktree-tracked-links");
          return {
            pid: 24687,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (filePath) => {
          if (filePath === "/tmp/repo/.conductor/settings.yaml") {
            return true;
          }
          if (filePath === "/tmp/repo/.conductor/worktrees/task-worktree-tracked-links/data") {
            return true;
          }
          // Source of the untracked entry — must exist or it would be skipped
          // as a would-be dangling link.
          if (filePath === "/tmp/repo/user_data") {
            return true;
          }
          return false;
        },
        lstatSync: (filePath) => {
          lstatCalls.push(filePath);
          throw enoent();
        },
        readlinkSync: () => {
          throw new Error("unexpected readlink");
        },
        symlinkSync: (targetPath, linkPath) => {
          symlinkCalls.push([targetPath, linkPath]);
        },
        readFileSync: (filePath) => {
          assert.strictEqual(filePath, "/tmp/repo/.conductor/settings.yaml");
          return [
            "worktree:",
            "  symlink:",
            "    - data",
            "    - user_data",
            "",
          ].join("\n");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      assert.deepStrictEqual(gitLsFilesPaths, ["data", "user_data"]);
      // Git-tracked entries are skipped before any fs probe; only the
      // untracked one is lstat'ed (lstat, not existsSync — see the
      // dangling-symlink test below).
      assert.deepStrictEqual(lstatCalls, [
        "/tmp/repo/.conductor/worktrees/task-worktree-tracked-links/user_data",
      ]);
      assert.deepStrictEqual(symlinkCalls, [
        [
          "../../../user_data",
          "/tmp/repo/.conductor/worktrees/task-worktree-tracked-links/user_data",
        ],
      ]);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
      done();
    }, 500);
  });

  // Regression: a DANGLING symlink (target deleted after the worktree was
  // created — .venv / node_modules / local.properties are all gitignored
  // churn) used to be probed with existsSync, which FOLLOWS symlinks and so
  // reported "missing". The daemon then called symlinkSync on a path that
  // already existed, got EEXIST, and aborted worktree prep — permanently
  // breaking restart for that task with no daemon log and no status summary.
  // Shared harness for the worktree-symlink destination probe. `linkState`
  // decides what the destination currently looks like on disk.
  const runWorktreeSymlinkCase = ({ name, linkState, linkIsSymlink = true, onSettled }) => {
    const worktreeRoot = `/tmp/repo/.conductor/worktrees/${name}`;
    const linkPath = `${worktreeRoot}/xr/local.properties`;
    const sourcePath = "/tmp/repo/xr/local.properties";
    const symlinkCalls = [];
    const unlinkCalls = [];
    const renameCalls = [];
    let spawnedCwd = null;
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: {
            task_id: name,
            project_id: "proj-git",
            backend_type: "codex",
            launch_config: {
              worktree: true,
              worktreeId: name,
              worktreeBranch: name,
              worktreeBaseRef: "main",
              projectRepoRoot: "/tmp/repo",
              projectWorkspacePath: "/tmp/repo",
              projectRelativePath: ".",
            },
          },
        }),
      );
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: `/tmp/test-ws-${name}`,
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: `daemon-${name}`,
      },
      {
        spawn: (cmd, args, opts) => {
          if (cmd === "git") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            // untracked => the symlink entry is not skipped
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          spawnedCwd = opts.cwd;
          return {
            pid: 24686,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        // The SOURCE exists in every case here — that is what makes the
        // destination probe reachable at all (a missing source is skipped
        // earlier, covered by its own test below).
        existsSync: (filePath) =>
          filePath === "/tmp/repo/.conductor/settings.yaml" || filePath === sourcePath,
        lstatSync: (filePath) => {
          if (filePath === linkPath) {
            return { isSymbolicLink: () => linkIsSymlink };
          }
          throw enoent();
        },
        readlinkSync: (filePath) => {
          assert.ok(
            linkIsSymlink,
            "readlinkSync must not be called for a non-symlink destination",
          );
          assert.strictEqual(filePath, linkPath);
          return linkState;
        },
        symlinkSync: (targetPath, target) => {
          symlinkCalls.push([targetPath, target]);
        },
        readFileSync: () =>
          ["worktree:", "  symlink:", "    - xr/local.properties", ""].join("\n"),
        unlinkSync: (filePath) => {
          unlinkCalls.push(filePath);
        },
        renameSync: (from, to) => {
          renameCalls.push([from, to]);
        },
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      onSettled({ symlinkCalls, unlinkCalls, renameCalls, spawnedCwd, linkPath, worktreeRoot });
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    }, 500);
  };

  it("leaves an already-correct worktree symlink untouched", (t, done) => {
    runWorktreeSymlinkCase({
      name: "task-worktree-uptodate",
      linkState: "../../../../xr/local.properties",
      onSettled: ({ symlinkCalls, unlinkCalls, spawnedCwd, worktreeRoot }) => {
        assert.deepStrictEqual(symlinkCalls, []);
        assert.deepStrictEqual(unlinkCalls, []);
        assert.strictEqual(spawnedCwd, worktreeRoot);
        done();
      },
    });
  });

  // Regression: a symlink pointing at a path that no longer exists (the
  // project was moved, or its workspace_path binding was edited, so every
  // pre-existing worktree still links to the OLD absolute location) used to
  // be fatal. existsSync followed the stale link, reported "missing", and
  // symlinkSync then threw EEXIST — permanently bricking restart AND branch
  // new task for every task in that worktree (the successor inherits the same
  // worktreeBranch, so it re-prepares the very same directory).
  it("repoints a stale worktree symlink instead of failing the task", (t, done) => {
    runWorktreeSymlinkCase({
      name: "task-worktree-stale",
      linkState: "../../../../../old-repo/xr/local.properties",
      onSettled: ({ symlinkCalls, unlinkCalls, renameCalls, spawnedCwd, linkPath, worktreeRoot }) => {
        // The replacement is built under a temp name and swapped in with
        // rename(2). branch/fork tasks share one worktree, so a plain
        // unlink+symlink would leave a window where a concurrent preparation
        // hits EEXIST — the exact failure this function was fixed for.
        assert.strictEqual(symlinkCalls.length, 1);
        const [target, tempPath] = symlinkCalls[0];
        assert.strictEqual(target, "../../../../xr/local.properties");
        assert.notStrictEqual(tempPath, linkPath, "must not symlink onto the live path");
        assert.ok(
          tempPath.startsWith(`${linkPath}.conductor-tmp-`),
          `temp link should be adjacent to the destination; got ${tempPath}`,
        );
        assert.deepStrictEqual(renameCalls, [[tempPath, linkPath]]);
        // No unlink of the live path at any point — rename replaces it.
        assert.deepStrictEqual(unlinkCalls, []);
        // Self-heal means the task still launches.
        assert.strictEqual(spawnedCwd, worktreeRoot);
        done();
      },
    });
  });

  // Regression: a REAL file/dir at the destination (e.g. `pnpm install` ran
  // inside the worktree and replaced the node_modules symlink with a real
  // directory) used to throw, which failed worktree re-preparation and made
  // every task in that worktree permanently un-restartable. The daemon must
  // keep the local copy, skip the link, and still launch the task.
  it("keeps a real non-symlink destination and still launches the task", (t, done) => {
    runWorktreeSymlinkCase({
      name: "task-worktree-real-dest",
      linkState: null,
      linkIsSymlink: false,
      onSettled: ({ symlinkCalls, unlinkCalls, renameCalls, spawnedCwd, worktreeRoot }) => {
        // Never clobber real data: no link creation, no unlink, no rename.
        assert.deepStrictEqual(symlinkCalls, []);
        assert.deepStrictEqual(unlinkCalls, []);
        assert.deepStrictEqual(renameCalls, []);
        // Skip means the task still launches.
        assert.strictEqual(spawnedCwd, worktreeRoot);
        done();
      },
    });
  });

  // `symlinkSync` does not require its target to exist, so a stale
  // `worktree.symlink` entry (e.g. an IDE-generated local.properties that was
  // never created on this machine) would otherwise make the daemon manufacture
  // a dangling link on the very first worktree prep — the same dangling link
  // that later broke re-preparation with EEXIST.
  it("skips a configured symlink whose source does not exist", (t, done) => {
    const taskPayload = {
      task_id: "task-worktree-missing-src",
      project_id: "proj-git",
      backend_type: "codex",
      launch_config: {
        worktree: true,
        worktreeId: "task-worktree-missing-src",
        worktreeBranch: "task-worktree-missing-src",
        worktreeBaseRef: "main",
        projectRepoRoot: "/tmp/repo",
        projectWorkspacePath: "/tmp/repo",
        projectRelativePath: ".",
      },
    };

    const worktreeRoot = "/tmp/repo/.conductor/worktrees/task-worktree-missing-src";
    const symlinkCalls = [];
    const lstatCalls = [];
    let spawnedCwd = null;
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-worktree-missing-src",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-worktree-missing-src",
      },
      {
        spawn: (cmd, args, opts) => {
          if (cmd === "git") {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            // untracked => the symlink entry is not skipped by the git check
            setImmediate(() => child.emit("close", 0));
            return child;
          }
          spawnedCwd = opts.cwd;
          return {
            pid: 24687,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        // Only the settings file exists; the configured source does not.
        existsSync: (filePath) => filePath === "/tmp/repo/.conductor/settings.yaml",
        lstatSync: (filePath) => {
          lstatCalls.push(filePath);
          throw enoent();
        },
        readlinkSync: () => {
          throw new Error("unexpected readlink");
        },
        symlinkSync: (targetPath, linkPath) => {
          symlinkCalls.push([targetPath, linkPath]);
        },
        readFileSync: () =>
          ["worktree:", "  symlink:", "    - xr/local.properties", ""].join("\n"),
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: false, json: async () => ({}) }),
      },
    );

    setTimeout(() => {
      // No link is manufactured for a source that isn't there …
      assert.deepStrictEqual(symlinkCalls, []);
      // … and we bail before even probing the destination.
      assert.deepStrictEqual(lstatCalls, []);
      // Worktree prep still completes so the fire actually launches.
      assert.strictEqual(spawnedCwd, worktreeRoot);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
      done();
    }, 500);
  });

  it("rejects legacy backend aliases from create_task", (t, done) => {
    const taskPayload = {
      task_id: "task-alias-1",
      project_id: "proj-alias-1",
      backend_type: "code",
      initial_content: "hello",
    };

    let spawned = false;
    const sentEvents = [];

    const noopStream = () => ({
      write: () => {},
      end: () => {},
    });

    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        sentEvents.push(JSON.parse(String(raw)));
      });
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-alias",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-alias",
      },
      {
        spawn: () => {
          spawned = true;
          return {
            pid: 24681,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => {
          throw new Error("unexpected read");
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: noopStream,
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.equal(spawned, false);
      assert.equal(
        sentEvents.some(
          (entry) =>
            entry?.type === "task_status_update" &&
            entry?.payload?.task_id === "task-alias-1" &&
            entry?.payload?.summary === "Unsupported backend: code",
        ),
        true,
      );
      daemon.close();
      done();
    }, 300);
  });

  it("rejects built-in backends that are not present in allow_cli_list", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-daemon-missing-built-in-"));
    const configPath = path.join(tempDir, "config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "agent_token: test-token",
        "backend_url: https://api.example.com",
        "allow_cli_list:",
        "  claude: claude",
        "",
      ].join("\n"),
      "utf8",
    );

    let handler;
    let webSocketClientOptions;
    let spawned = false;
    const sentEvents = [];
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-missing-built-in",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-missing-built-in",
        CONFIG_FILE: configPath,
      },
      {
        spawn: () => {
          spawned = true;
          return {
            pid: 24684,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: fs.existsSync,
        readFileSync: fs.readFileSync,
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({}) }),
        createWebSocketClient: (_config, options) => {
          webSocketClientOptions = options;
          return {
            registerHandler: (registeredHandler) => {
              handler = registeredHandler;
            },
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async (payload) => {
              sentEvents.push(payload);
            },
          };
        },
      },
    );

    t.after(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.ok(typeof handler === "function");
    assert.ok(!String(webSocketClientOptions.extraHeaders["x-conductor-backends"]).includes("codex"));

    handler({
      type: "create_task",
      payload: {
        task_id: "task-missing-built-in-1",
        project_id: "proj-missing-built-in-1",
        backend_type: "codex",
        request_id: "req-missing-built-in-1",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(spawned, false);
    assert.equal(
      sentEvents.some(
        (entry) =>
          entry?.type === "task_status_update" &&
          entry?.payload?.task_id === "task-missing-built-in-1" &&
          entry?.payload?.summary === "Unsupported backend: codex",
      ),
      true,
    );
  });

  it("does not advertise unsupported configured backends on daemon hosts", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-daemon-unsupported-configured-"));
    const configPath = path.join(tempDir, "config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "agent_token: test-token",
        "backend_url: https://api.example.com",
        "allow_cli_list:",
        "  bad-external: definitely-not-a-real-backend --flag",
        "",
      ].join("\n"),
      "utf8",
    );

    let webSocketClientOptions;
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-unsupported-configured",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-unsupported-configured",
        CONFIG_FILE: configPath,
      },
      {
        spawn: () => ({
          pid: 24686,
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: fs.existsSync,
        readFileSync: fs.readFileSync,
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({}) }),
        createWebSocketClient: (_config, options) => {
          webSocketClientOptions = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async () => {},
          };
        },
      },
    );

    t.after(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.ok(webSocketClientOptions);
    assert.ok(!String(webSocketClientOptions.extraHeaders["x-conductor-backends"]).includes("bad-external"));
  });

  it("does not advertise configured external backends when provider discovery fails", async (t) => {
    const previousProviderPath = process.env.AISDK_PROVIDER_PATH;
    delete process.env.AISDK_PROVIDER_PATH;
    resetRuntimeBackendCacheForTests();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-daemon-broken-provider-"));
    const configPath = path.join(tempDir, "config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "agent_token: test-token",
        "backend_url: https://api.example.com",
        "allow_cli_list:",
        "  bad-external: test-external --profile fast",
        "envs:",
        `  AISDK_PROVIDER_PATH: ${INVALID_EXTERNAL_PROVIDER}`,
        "",
      ].join("\n"),
      "utf8",
    );

    let webSocketClientOptions;
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-broken-provider",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-broken-provider",
        CONFIG_FILE: configPath,
      },
      {
        spawn: () => ({
          pid: 24687,
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: fs.existsSync,
        readFileSync: fs.readFileSync,
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({}) }),
        createWebSocketClient: (_config, options) => {
          webSocketClientOptions = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async () => {},
          };
        },
      },
    );

    t.after(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
      if (previousProviderPath === undefined) {
        delete process.env.AISDK_PROVIDER_PATH;
      } else {
        process.env.AISDK_PROVIDER_PATH = previousProviderPath;
      }
      resetRuntimeBackendCacheForTests();
    });

    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.ok(webSocketClientOptions);
    const advertisedBackends = String(webSocketClientOptions.extraHeaders["x-conductor-backends"] || "");
    assert.ok(!advertisedBackends.includes("bad-external"));
    assert.ok(advertisedBackends.includes("copilot"));
  });

  it("advertises and launches configured codex aliases on daemon hosts", async (t) => {
    const previousProviderPath = process.env.AISDK_PROVIDER_PATH;
    delete process.env.AISDK_PROVIDER_PATH;
    resetRuntimeBackendCacheForTests();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-daemon-codex-alias-"));
    const configPath = path.join(tempDir, "config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "agent_token: test-token",
        "backend_url: https://api.example.com",
        "allow_cli_list:",
        "  codex-gamma: codex -c 'model_provider=ollama' -c 'model=gemma4:e4b'",
        "",
      ].join("\n"),
      "utf8",
    );

    let handler;
    let webSocketClientOptions;
    const spawnCalls = [];
    const sentEvents = [];
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-codex-alias",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-codex-alias",
        CONFIG_FILE: configPath,
      },
      {
        spawn: (cmd, args, options) => {
          spawnCalls.push({ cmd, args, options });
          return {
            pid: 24683,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: fs.existsSync,
        readFileSync: fs.readFileSync,
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).endsWith("/api/projects/proj-codex-alias-1")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, options) => {
          webSocketClientOptions = options;
          return {
            registerHandler: (registeredHandler) => {
              handler = registeredHandler;
            },
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async (payload) => {
              sentEvents.push(payload);
            },
          };
        },
      },
    );

    t.after(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
      if (previousProviderPath === undefined) {
        delete process.env.AISDK_PROVIDER_PATH;
      } else {
        process.env.AISDK_PROVIDER_PATH = previousProviderPath;
      }
      resetRuntimeBackendCacheForTests();
    });

    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.ok(typeof handler === "function");
    assert.ok(String(webSocketClientOptions.extraHeaders["x-conductor-backends"]).includes("codex-gamma"));

    handler({
      type: "create_task",
      payload: {
        task_id: "task-codex-alias-1",
        project_id: "proj-codex-alias-1",
        backend_type: "codex-gamma",
        request_id: "req-codex-alias-1",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.strictEqual(spawnCalls.length, 1);
    assert.deepStrictEqual(spawnCalls[0].args.slice(0, 4), [
      "/tmp/cli.js",
      "--backend",
      "codex-gamma",
      "--",
    ]);
    assert.strictEqual(
      spawnCalls[0].options.env.CONDUCTOR_CLI_COMMAND,
      "codex -c 'model_provider=ollama' -c 'model=gemma4:e4b'",
    );
    assert.equal(
      sentEvents.some(
        (entry) =>
          entry?.type === "task_status_update" &&
          entry?.payload?.task_id === "task-codex-alias-1" &&
          entry?.payload?.status === "RUNNING",
      ),
      true,
    );
  });

  it("advertises configured codex aliases even when external provider discovery fails", async (t) => {
    const previousProviderPath = process.env.AISDK_PROVIDER_PATH;
    delete process.env.AISDK_PROVIDER_PATH;
    resetRuntimeBackendCacheForTests();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-daemon-codex-alias-broken-provider-"));
    const configPath = path.join(tempDir, "config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "agent_token: test-token",
        "backend_url: https://api.example.com",
        "allow_cli_list:",
        "  codex-gamma: codex -c 'model_provider=ollama' -c 'model=gemma4:e4b'",
        "envs:",
        `  AISDK_PROVIDER_PATH: ${INVALID_EXTERNAL_PROVIDER}`,
        "",
      ].join("\n"),
      "utf8",
    );

    let webSocketClientOptions;
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-codex-alias-broken-provider",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-codex-alias-broken-provider",
        CONFIG_FILE: configPath,
      },
      {
        spawn: () => ({
          pid: 24688,
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: fs.existsSync,
        readFileSync: fs.readFileSync,
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({}) }),
        createWebSocketClient: (_config, options) => {
          webSocketClientOptions = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async () => {},
          };
        },
      },
    );

    t.after(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
      if (previousProviderPath === undefined) {
        delete process.env.AISDK_PROVIDER_PATH;
      } else {
        process.env.AISDK_PROVIDER_PATH = previousProviderPath;
      }
      resetRuntimeBackendCacheForTests();
    });

    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.ok(webSocketClientOptions);
    assert.ok(String(webSocketClientOptions.extraHeaders["x-conductor-backends"]).includes("codex-gamma"));
  });

  it("advertises and launches external backends on daemon hosts", async (t) => {
    const previousProviderPath = process.env.AISDK_PROVIDER_PATH;
    const previousCliCommand = process.env.CONDUCTOR_CLI_COMMAND;
    process.env.AISDK_PROVIDER_PATH = FIXTURE_EXTERNAL_PROVIDER;
    process.env.CONDUCTOR_CLI_COMMAND = "codex";
    resetRuntimeBackendCacheForTests();

    let handler;
    let webSocketClientOptions;
    const spawnCalls = [];
    const sentEvents = [];
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-external-backend",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-external-backend",
      },
      {
        spawn: (cmd, args, options) => {
          spawnCalls.push({ cmd, args, options });
          return {
            pid: 24682,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: fs.existsSync,
        readFileSync: fs.readFileSync,
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).endsWith("/api/projects/proj-external-1")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, options) => {
          webSocketClientOptions = options;
          return {
            registerHandler: (registeredHandler) => {
              handler = registeredHandler;
            },
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async (payload) => {
              sentEvents.push(payload);
            },
          };
        },
      },
    );

    t.after(() => {
      if (previousProviderPath === undefined) {
        delete process.env.AISDK_PROVIDER_PATH;
      } else {
        process.env.AISDK_PROVIDER_PATH = previousProviderPath;
      }
      if (previousCliCommand === undefined) {
        delete process.env.CONDUCTOR_CLI_COMMAND;
      } else {
        process.env.CONDUCTOR_CLI_COMMAND = previousCliCommand;
      }
      resetRuntimeBackendCacheForTests();
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.ok(typeof handler === "function");
    assert.ok(String(webSocketClientOptions.extraHeaders["x-conductor-backends"]).includes("test-external"));

    handler({
      type: "create_task",
      payload: {
        task_id: "task-external-1",
        project_id: "proj-external-1",
        backend_type: "test-external-alias",
        request_id: "req-external-1",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.strictEqual(spawnCalls.length, 1);
    assert.deepStrictEqual(spawnCalls[0].args.slice(0, 4), [
      "/tmp/cli.js",
      "--backend",
      "test-external",
      "--",
    ]);
    assert.strictEqual(spawnCalls[0].options.env.CONDUCTOR_LAUNCHED_BY_DAEMON, "1");
    // The daemon always sets CONDUCTOR_CLI_COMMAND ("" when the backend has no
    // configured command) so a tmux-mode Fire overrides any stale value in the
    // tmux server's global environment instead of inheriting it.
    assert.strictEqual(spawnCalls[0].options.env.CONDUCTOR_CLI_COMMAND, "");
    assert.equal(
      sentEvents.some(
        (entry) =>
          entry?.type === "task_status_update" &&
          entry?.payload?.task_id === "task-external-1" &&
          entry?.payload?.status === "RUNNING",
      ),
      true,
    );
  });

  it("advertises and launches configured external aliases on daemon hosts", async (t) => {
    const previousProviderPath = process.env.AISDK_PROVIDER_PATH;
    delete process.env.AISDK_PROVIDER_PATH;
    resetRuntimeBackendCacheForTests();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-daemon-external-alias-"));
    const configPath = path.join(tempDir, "config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "agent_token: test-token",
        "backend_url: https://api.example.com",
        "allow_cli_list:",
        "  my-external: test-external --profile fast",
        "envs:",
        `  AISDK_PROVIDER_PATH: ${FIXTURE_EXTERNAL_PROVIDER}`,
        "",
      ].join("\n"),
      "utf8",
    );

    let handler;
    let webSocketClientOptions;
    const spawnCalls = [];
    const sentEvents = [];
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-external-alias",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-external-alias",
        CONFIG_FILE: configPath,
      },
      {
        spawn: (cmd, args, options) => {
          spawnCalls.push({ cmd, args, options });
          return {
            pid: 24685,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: fs.existsSync,
        readFileSync: fs.readFileSync,
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).endsWith("/api/projects/proj-external-alias-1")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, options) => {
          webSocketClientOptions = options;
          return {
            registerHandler: (registeredHandler) => {
              handler = registeredHandler;
            },
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async (payload) => {
              sentEvents.push(payload);
            },
          };
        },
      },
    );

    t.after(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
      if (previousProviderPath === undefined) {
        delete process.env.AISDK_PROVIDER_PATH;
      } else {
        process.env.AISDK_PROVIDER_PATH = previousProviderPath;
      }
      resetRuntimeBackendCacheForTests();
    });

    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.ok(typeof handler === "function");
    {
      const backendList = String(webSocketClientOptions.extraHeaders["x-conductor-backends"]).split(",");
      assert.ok(backendList.includes("my-external"));
      // `test-external` (the raw backend) is aliased as `my-external`, so it
      // must NOT advertise its raw name. Use array-membership rather than
      // substring `.includes()` to avoid a false positive against
      // `test-external-no-goal`, which is a second unaliased provider in the
      // same fixture.
      assert.ok(!backendList.includes("test-external"));
    }

    handler({
      type: "create_task",
      payload: {
        task_id: "task-external-alias-1",
        project_id: "proj-external-alias-1",
        backend_type: "my-external",
        request_id: "req-external-alias-1",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.strictEqual(spawnCalls.length, 1);
    assert.deepStrictEqual(spawnCalls[0].args.slice(0, 4), [
      "/tmp/cli.js",
      "--backend",
      "my-external",
      "--",
    ]);
    assert.strictEqual(
      spawnCalls[0].options.env.CONDUCTOR_CLI_COMMAND,
      "test-external --profile fast",
    );
    assert.equal(
      sentEvents.some(
        (entry) =>
          entry?.type === "task_status_update" &&
          entry?.payload?.task_id === "task-external-alias-1" &&
          entry?.payload?.status === "RUNNING",
      ),
      true,
    );
  });

  it("should not spawn duplicate fire processes for the same task_id", (t, done) => {
    const taskPayload = {
      task_id: "task-dup",
      project_id: "proj-dup",
      backend_type: "codex",
    };
    let spawnCount = 0;

    const mockSpawn = () => {
      spawnCount += 1;
      return {
        pid: 51000 + spawnCount,
        on: () => {},
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: { ...taskPayload, request_id: "req-dup-1" },
        }),
      );
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: { ...taskPayload, request_id: "req-dup-2" },
        }),
      );
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-dup",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-dup",
      },
      {
        spawn: mockSpawn,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => [] }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(spawnCount, 1);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("waits for an exiting fire before starting a replacement round (RFC 0039)", (t, done) => {
    const taskPayload = {
      task_id: "task-round",
      project_id: "proj-round",
      backend_type: "codex",
    };
    const exitHandlers = [];

    const mockSpawn = () => {
      const index = exitHandlers.length;
      exitHandlers.push(null);
      return {
        pid: 52000 + index,
        on: (event, handler) => {
          if (event === "exit") exitHandlers[index] = handler;
        },
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: { ...taskPayload, request_id: "req-round-1" } }));
      setTimeout(() => {
        ws.send(JSON.stringify({
          type: "create_task",
          payload: { ...taskPayload, request_id: "req-round-2", replace_existing_fire: true },
        }));
        // The previous round's fire exits only after the new round was requested.
        setTimeout(() => exitHandlers[0]?.(0, null), 150);
      }, 100);
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-round",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-round",
      },
      {
        spawn: mockSpawn,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => [] }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(exitHandlers.length, 2);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 800);
  });

  it("clears pending create_task state after a pre-spawn failure", async (t) => {
    const sentEvents = [];
    const unhandledRejections = [];
    let handler;
    let spawnCount = 0;
    let failWorkspaceCreate = true;
    const onUnhandledRejection = (error) => {
      unhandledRejections.push(error);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-create-failure",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-create-failure",
      },
      {
        spawn: () => {
          spawnCount += 1;
          return {
            pid: 24683,
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: (targetPath) => {
          if (String(targetPath).startsWith("/tmp/test-ws-create-failure/") && failWorkspaceCreate) {
            failWorkspaceCreate = false;
            throw new Error("workspace mkdir failed");
          }
        },
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).endsWith("/api/projects/proj-create-failure-1")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (registeredHandler) => {
            handler = registeredHandler;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    t.after(() => {
      process.off("unhandledRejection", onUnhandledRejection);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(typeof handler === "function");

    handler({
      type: "create_task",
      payload: {
        task_id: "task-create-failure-1",
        project_id: "proj-create-failure-1",
        backend_type: "codex",
        request_id: "req-create-failure-1",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.strictEqual(spawnCount, 0);
    assert.deepStrictEqual(unhandledRejections, []);
    assert.equal(
      sentEvents.some(
        (entry) =>
          entry?.type === "task_status_update" &&
          entry?.payload?.task_id === "task-create-failure-1" &&
          entry?.payload?.status === "KILLED" &&
          String(entry?.payload?.summary || "").includes("workspace mkdir failed"),
      ),
      true,
    );

    handler({
      type: "create_task",
      payload: {
        task_id: "task-create-failure-1",
        project_id: "proj-create-failure-1",
        backend_type: "codex",
        request_id: "req-create-failure-2",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.strictEqual(spawnCount, 1);
  });

  it("falls back to default workspace when project path lookup times out", (t, done) => {
    const previousTimeout = process.env.CONDUCTOR_PROJECT_PATH_LOOKUP_TIMEOUT_MS;
    process.env.CONDUCTOR_PROJECT_PATH_LOOKUP_TIMEOUT_MS = "20";
    t.after(() => {
      if (previousTimeout === undefined) {
        delete process.env.CONDUCTOR_PROJECT_PATH_LOOKUP_TIMEOUT_MS;
      } else {
        process.env.CONDUCTOR_PROJECT_PATH_LOOKUP_TIMEOUT_MS = previousTimeout;
      }
    });

    const taskPayload = {
      task_id: "task-timeout",
      project_id: "proj-timeout",
      backend_type: "codex",
    };

    let spawned = false;
    let renameCalled = false;
    let spawnedCwd = "";

    const mockFetch = (url, options) => {
      if (String(url).includes("/api/projects/")) {
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) });
    };

    const mockSpawn = (_cmd, _args, opts) => {
      spawnedCwd = opts.cwd;
      assert.match(
        opts.cwd,
        /^\/tmp\/test-ws-timeout\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pid_\d+$/,
      );
      spawned = true;
      return {
        pid: 35791,
        on: () => {},
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    const mockRename = (fromPath, toPath) => {
      assert.strictEqual(fromPath, spawnedCwd);
      assert.match(
        toPath,
        /^\/tmp\/test-ws-timeout\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pid_35791$/,
      );
      renameCalled = true;
    };

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-timeout",
        CLI_PATH: "/tmp/cli.js",
        NAME: "daemon-timeout",
      },
      {
        spawn: mockSpawn,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: mockRename,
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: mockFetch,
      },
    );

    setTimeout(() => {
      assert.strictEqual(spawned, true);
      assert.strictEqual(renameCalled, true);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("expands tilde workspace root to HOME path", (t, done) => {
    const taskPayload = {
      task_id: "task-tilde",
      project_id: "proj-tilde",
      backend_type: "codex",
    };

    const expectedRoot = path.join(process.env.HOME || "/tmp", "ws", "fires");
    let rootDirCreated = false;
    let spawned = false;
    let renameCalled = false;
    let spawnedCwd = "";

    const mockSpawn = (_cmd, _args, opts) => {
      spawnedCwd = opts.cwd;
      assert.ok(opts.cwd.startsWith(`${expectedRoot}/`));
      assert.match(
        opts.cwd.slice(expectedRoot.length + 1),
        /^\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pid_\d+$/,
      );
      spawned = true;
      return {
        pid: 60123,
        on: () => {},
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    const mockMkdir = (dirPath) => {
      if (dirPath === expectedRoot) {
        rootDirCreated = true;
        return;
      }
      assert.ok(dirPath.startsWith(`${expectedRoot}/`));
      assert.match(
        dirPath.slice(expectedRoot.length + 1),
        /^\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pid_\d+$/,
      );
    };

    const mockRename = (fromPath, toPath) => {
      assert.strictEqual(fromPath, spawnedCwd);
      assert.ok(toPath.startsWith(`${expectedRoot}/`));
      assert.match(
        toPath.slice(expectedRoot.length + 1),
        /^\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pid_60123$/,
      );
      renameCalled = true;
    };

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "~/ws/fires",
        CLI_PATH: "/tmp/cli.js",
        NAME: "daemon-tilde",
      },
      {
        spawn: mockSpawn,
        mkdirSync: mockMkdir,
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: mockRename,
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
      },
    );

    setTimeout(() => {
      assert.strictEqual(rootDirCreated, true);
      assert.strictEqual(spawned, true);
      assert.strictEqual(renameCalled, true);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("uses metadata.localPaths.default when daemon-specific path is missing", (t, done) => {
    const taskPayload = {
      task_id: "task-default-path",
      project_id: "proj-default-path",
      backend_type: "codex",
    };

    let spawned = false;
    let renameCalled = false;

    const mockFetch = async (url) => {
      if (String(url).includes("/api/projects/")) {
        return {
          ok: true,
          json: async () => ({
            id: "proj-default-path",
            metadata: {
              localPaths: {
                default: "/tmp/bound-project",
              },
            },
          }),
        };
      }
      return { ok: true, json: async () => ({ removed: 0, remaining: 0 }) };
    };

    const mockSpawn = (_cmd, _args, opts) => {
      assert.strictEqual(opts.cwd, "/tmp/bound-project");
      spawned = true;
      return {
        pid: 48321,
        on: () => {},
        stdout: { on: () => {} },
        stderr: { on: () => {} },
      };
    };

    wss.once("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "create_task",
          payload: taskPayload,
        }),
      );
    });

    daemon = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-default-path",
        CLI_PATH: "/tmp/cli.js",
        NAME: "daemon-without-bound-key",
      },
      {
        spawn: mockSpawn,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {
          renameCalled = true;
        },
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: mockFetch,
      },
    );

    setTimeout(() => {
      assert.strictEqual(spawned, true);
      assert.strictEqual(renameCalled, false);
      if (daemon && typeof daemon.close === "function") {
        daemon.close();
        daemon = null;
      }
      done();
    }, 500);
  });

  it("cleans all and exits", async () => {
    let exited = false;
    let exitResolve;
    const exitPromise = new Promise((resolve) => {
      exitResolve = resolve;
    });
    const mockFetch = async (url, options) => {
      assert.ok(url.includes("/agents/cleanup"));
      assert.strictEqual(options.method, "GET");
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ removed: 2, remaining: 0 }) };
    };
    const mockExit = (code) => {
      exited = code;
      exitResolve();
    };

    startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws",
        CLI_PATH: "/tmp/cli.js",
        NAME: "clean-daemon",
        CLEAN_ALL: true,
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: mockFetch,
        exit: mockExit,
      },
    );

    await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, 200))]);
    assert.strictEqual(exited, 0);
  });

  it("exits early when lock exists and daemon is running without --force", () => {
    let exitCode = null;
    let writeCalled = false;
    let sigtermCalled = false;

    const kill = (_pid, signal) => {
      if (signal === 0) {
        return;
      }
      if (signal === "SIGTERM") {
        sigtermCalled = true;
        return;
      }
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-lock-running",
        CLI_PATH: "/tmp/cli.js",
        NAME: "lock-running",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called");
        },
        mkdirSync: () => {},
        writeFileSync: () => {
          writeCalled = true;
        },
        existsSync: (filePath) => filePath.endsWith("daemon.pid"),
        readFileSync: () => "123",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
        exit: (code) => {
          exitCode = code;
        },
        kill,
      },
    );
    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }

    assert.strictEqual(exitCode, 1);
    assert.strictEqual(writeCalled, false);
    assert.strictEqual(sigtermCalled, false);
  });

  it("skips daemon PID lock enforcement when CONDUCTOR_TUI_DEBUG is enabled", () => {
    const previousTuiDebug = process.env.CONDUCTOR_TUI_DEBUG;
    let exitCode = null;
    let lockWriteCalled = false;
    let lockUnlinkCalled = false;
    let killCheckCount = 0;

    try {
      process.env.CONDUCTOR_TUI_DEBUG = "1";

      const daemonInstance = startDaemon(
        {
          BACKEND_URL: "ws://localhost:0",
          WORKSPACE_ROOT: "/tmp/test-ws-lock-debug",
          CLI_PATH: "/tmp/cli.js",
          NAME: "lock-debug",
        },
        {
          spawn: () => ({
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          }),
          mkdirSync: () => {},
          writeFileSync: (filePath) => {
            if (filePath.endsWith("daemon.pid")) {
              lockWriteCalled = true;
            }
          },
          existsSync: (filePath) => filePath.endsWith("daemon.pid"),
          readFileSync: () => "123",
          unlinkSync: (filePath) => {
            if (filePath.endsWith("daemon.pid")) {
              lockUnlinkCalled = true;
            }
          },
          createWriteStream: () => ({
            write: () => {},
            end: () => {},
          }),
          fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
          exit: (code) => {
            exitCode = code;
          },
          kill: (_pid, signal) => {
            if (signal === 0) {
              killCheckCount += 1;
            }
          },
        },
      );
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    } finally {
      restoreEnv("CONDUCTOR_TUI_DEBUG", previousTuiDebug);
    }

    assert.strictEqual(exitCode, null);
    assert.strictEqual(lockWriteCalled, false);
    assert.strictEqual(lockUnlinkCalled, false);
    assert.strictEqual(killCheckCount, 0);
  });

  it("forces restart by stopping existing daemon when --force is set", () => {
    let exitCode = null;
    let writeCalled = false;
    let unlinkCalled = false;
    const killCalls = [];
    let killed = false;

    const kill = (_pid, signal) => {
      killCalls.push(signal);
      if (signal === 0) {
        if (killed) {
          const err = new Error("process not found");
          err.code = "ESRCH";
          throw err;
        }
        return;
      }
      if (signal === "SIGTERM") {
        killed = true;
      }
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-lock-force",
        CLI_PATH: "/tmp/cli.js",
        NAME: "lock-force",
        FORCE: true,
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {
          writeCalled = true;
        },
        existsSync: (filePath) => filePath.endsWith("daemon.pid"),
        readFileSync: () => selfOwnedLockFile(456, "/tmp/test-ws-lock-force"),
        unlinkSync: () => {
          unlinkCalled = true;
        },
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
        exit: (code) => {
          exitCode = code;
        },
        kill,
      },
    );
    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }

    assert.strictEqual(exitCode, null);
    assert.strictEqual(unlinkCalled, true);
    assert.strictEqual(writeCalled, true);
    assert.deepStrictEqual(killCalls, [0, "SIGTERM", 0]);
  });

  it("waits for graceful daemon shutdown on --force before continuing startup", () => {
    const previousPollInterval = process.env.CONDUCTOR_DAEMON_FORCE_STOP_POLL_INTERVAL_MS;
    let exitCode = null;
    let writeCalled = false;
    let unlinkCalled = false;
    let shutdownCompletesAt = null;
    const killCalls = [];

    try {
      process.env.CONDUCTOR_DAEMON_FORCE_STOP_POLL_INTERVAL_MS = "10";

      const daemonInstance = startDaemon(
        {
          BACKEND_URL: "ws://localhost:0",
          WORKSPACE_ROOT: "/tmp/test-ws-lock-force-wait",
          CLI_PATH: "/tmp/cli.js",
          NAME: "lock-force-wait",
          FORCE: true,
        },
        {
          spawn: () => ({
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          }),
          mkdirSync: () => {},
          writeFileSync: (_filePath, contents) => {
            if (lockFilePid(contents) === process.pid) {
              writeCalled = true;
            }
          },
          existsSync: (filePath) => {
            if (!filePath.endsWith("daemon.pid")) {
              return false;
            }
            return shutdownCompletesAt === null || Date.now() < shutdownCompletesAt;
          },
          readFileSync: () => selfOwnedLockFile(456, "/tmp/test-ws-lock-force-wait"),
          unlinkSync: () => {
            unlinkCalled = true;
          },
          createWriteStream: () => ({
            write: () => {},
            end: () => {},
          }),
          fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
          exit: (code) => {
            exitCode = code;
          },
          kill: (_pid, signal) => {
            killCalls.push(signal);
            if (signal === 0) {
              if (shutdownCompletesAt !== null && Date.now() >= shutdownCompletesAt) {
                const err = new Error("process not found");
                err.code = "ESRCH";
                throw err;
              }
              return;
            }
            if (signal === "SIGTERM") {
              shutdownCompletesAt = Date.now() + 35;
            }
          },
        },
      );
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    } finally {
      restoreEnv("CONDUCTOR_DAEMON_FORCE_STOP_POLL_INTERVAL_MS", previousPollInterval);
    }

    assert.strictEqual(exitCode, null);
    assert.strictEqual(writeCalled, true);
    assert.strictEqual(unlinkCalled, false);
    assert.ok(killCalls.filter((signal) => signal === 0).length >= 3);
    assert.ok(killCalls.includes("SIGTERM"));
  });

  it("escalates --force to SIGKILL when the existing daemon ignores SIGTERM", () => {
    const previousGraceMs = process.env.CONDUCTOR_DAEMON_FORCE_STOP_GRACE_MS;
    const previousPollInterval = process.env.CONDUCTOR_DAEMON_FORCE_STOP_POLL_INTERVAL_MS;
    const previousKillWaitMs = process.env.CONDUCTOR_DAEMON_FORCE_KILL_WAIT_MS;
    let exitCode = null;
    let writeCalled = false;
    let unlinkCalled = false;
    let killed = false;
    const killCalls = [];

    try {
      process.env.CONDUCTOR_DAEMON_FORCE_STOP_GRACE_MS = "20";
      process.env.CONDUCTOR_DAEMON_FORCE_STOP_POLL_INTERVAL_MS = "5";
      process.env.CONDUCTOR_DAEMON_FORCE_KILL_WAIT_MS = "20";

      const daemonInstance = startDaemon(
        {
          BACKEND_URL: "ws://localhost:0",
          WORKSPACE_ROOT: "/tmp/test-ws-lock-force-sigkill",
          CLI_PATH: "/tmp/cli.js",
          NAME: "lock-force-sigkill",
          FORCE: true,
        },
        {
          spawn: () => ({
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          }),
          mkdirSync: () => {},
          writeFileSync: (_filePath, contents) => {
            if (lockFilePid(contents) === process.pid) {
              writeCalled = true;
            }
          },
          existsSync: (filePath) => filePath.endsWith("daemon.pid"),
          readFileSync: () => selfOwnedLockFile(789, "/tmp/test-ws-lock-force-sigkill"),
          unlinkSync: () => {
            unlinkCalled = true;
          },
          createWriteStream: () => ({
            write: () => {},
            end: () => {},
          }),
          fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
          exit: (code) => {
            exitCode = code;
          },
          kill: (_pid, signal) => {
            killCalls.push(signal);
            if (signal === 0) {
              if (killed) {
                const err = new Error("process not found");
                err.code = "ESRCH";
                throw err;
              }
              return;
            }
            if (signal === "SIGKILL") {
              killed = true;
            }
          },
        },
      );
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    } finally {
      restoreEnv("CONDUCTOR_DAEMON_FORCE_STOP_GRACE_MS", previousGraceMs);
      restoreEnv("CONDUCTOR_DAEMON_FORCE_STOP_POLL_INTERVAL_MS", previousPollInterval);
      restoreEnv("CONDUCTOR_DAEMON_FORCE_KILL_WAIT_MS", previousKillWaitMs);
    }

    assert.strictEqual(exitCode, null);
    assert.strictEqual(writeCalled, true);
    assert.strictEqual(unlinkCalled, true);
    assert.ok(killCalls.includes("SIGTERM"));
    assert.ok(killCalls.includes("SIGKILL"));
  });

  it("stops running child process when stop_task is received", async () => {
    let handler;
    let connected = false;
    let childExitHandler = null;
    const killCalls = [];
    const sentEvents = [];

    const child = {
      pid: 77777,
      kill: (signal) => {
        killCalls.push(signal);
      },
      on: (eventName, fn) => {
        if (eventName === "exit") {
          childExitHandler = fn;
        }
      },
      stdout: { on: () => {} },
      stderr: { on: () => {} },
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-stop-task",
        CLI_PATH: "/tmp/cli.js",
        NAME: "stop-task-daemon",
      },
      {
        spawn: () => child,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, _options) => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    await waitUntil(() => connected, { message: "stop-task daemon to connect" });

    handler({
      type: "create_task",
      payload: {
        task_id: "task-stop-1",
        project_id: "proj-stop-1",
        backend_type: "codex",
      },
    });

    await waitUntil(() => typeof childExitHandler === "function", { message: "task-stop-1 to spawn" });

    handler({
      type: "stop_task",
      payload: {
        task_id: "task-stop-1",
        reason: "deleted_by_user",
      },
    });

    assert.deepStrictEqual(killCalls, ["SIGTERM"]);

    if (childExitHandler) {
      childExitHandler(143, "SIGTERM");
    }

    assert.equal(
      sentEvents.some(
        (entry) =>
          entry?.type === "task_status_update" &&
          entry?.payload?.task_id === "task-stop-1" &&
          entry?.payload?.status === "KILLED",
      ),
      false,
    );

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("restarts same-backend tasks in place and skips UNKNOWN before running", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];
    const sentEvents = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-restart-same",
        CLI_PATH: "/tmp/cli.js",
        NAME: "restart-same-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          spawnCalls.push({ args, opts });
          return {
            pid: 61234,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { default: "/tmp/restart-same-cwd" } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    await waitUntil(() => connected, { message: "restart-same daemon to connect" });

    handler({
      type: "restart_task",
      payload: {
        mode: "resume_inplace",
        source_task_id: "task-restart-1",
        target_task_id: "task-restart-1",
        project_id: "proj-restart-1",
        title: "Restart same backend",
        source_backend_type: "codex",
        source_session_id: "sess-restart-1",
        target_backend_type: "codex",
        request_id: "req-restart-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "same-backend restart to spawn" });

    assert.strictEqual(spawnCalls.length, 1);
    assert.deepStrictEqual(spawnCalls[0].args, [
      "/tmp/cli.js",
      "--backend",
      "codex",
      "--resume",
      "sess-restart-1",
      "--",
    ]);
    assert.strictEqual(spawnCalls[0].opts.cwd, "/tmp/restart-same-cwd");
    assert.strictEqual(spawnCalls[0].opts.env.CONDUCTOR_TASK_ID, "task-restart-1");
    assert.strictEqual(spawnCalls[0].opts.env.CONDUCTOR_RESUME_CWD, "/tmp/restart-same-cwd");
    expectEvent(sentEvents, "agent_command_ack", (payload) => {
      assert.strictEqual(payload.request_id, "req-restart-1");
      assert.strictEqual(payload.event_type, "restart_task");
      assert.strictEqual(payload.accepted, true);
    });
    expectEvent(sentEvents, "task_status_update", (payload) => {
      assert.strictEqual(payload.task_id, "task-restart-1");
      assert.strictEqual(payload.status, "RUNNING");
    });
    assert.ok(
      !sentEvents.some(
        (entry) =>
          entry.type === "task_status_update"
          && entry.payload?.task_id === "task-restart-1"
          && entry.payload?.status === "UNKNOWN",
      ),
      "did not expect UNKNOWN status during in-place restart",
    );

    daemonInstance.close();
  });

  it("hands fire the remote-worktree binding only for remote-worktree tasks (RFC 0040)", async (t) => {
    let handler;
    let connected = false;
    const spawnCalls = [];
    const previousBinding = process.env.CONDUCTOR_REMOTE_WORKTREE;
    // A stale value in the daemon's own env must never reach an ordinary task.
    process.env.CONDUCTOR_REMOTE_WORKTREE = JSON.stringify({ host: "stale", root: "/stale" });
    const remoteWorktree = {
      host: "ubuntu",
      projectId: "proj-b",
      repoRoot: "/home/b/ws/app",
      workspacePath: "/home/b/ws/app",
      branch: "f8bc83",
      baseRef: "main",
    };
    const expectedBinding = {
      host: "ubuntu",
      root: "/home/b/ws/app/.conductor/worktrees/f8bc83",
      cwd: "/home/b/ws/app/.conductor/worktrees/f8bc83",
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-remote-worktree-mcp",
        CLI_PATH: "/tmp/cli.js",
        NAME: "remote-worktree-mcp-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          spawnCalls.push({ args, opts });
          return {
            pid: 61235,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: { localPaths: { default: "/tmp/remote-mcp-local" } } }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );
    t.after(() => {
      if (previousBinding === undefined) {
        delete process.env.CONDUCTOR_REMOTE_WORKTREE;
      } else {
        process.env.CONDUCTOR_REMOTE_WORKTREE = previousBinding;
      }
      daemonInstance?.close?.();
    });

    await waitUntil(() => connected, { message: "remote-worktree daemon to connect" });

    handler({
      type: "create_task",
      payload: {
        task_id: "task-remote-wt-1",
        project_id: "proj-a",
        backend_type: "codex",
        request_id: "req-remote-wt-1",
        launch_config: { remoteWorktree },
      },
    });
    await waitUntil(() => spawnCalls.length === 1, { message: "remote-worktree task to spawn" });
    assert.deepStrictEqual(JSON.parse(spawnCalls[0].opts.env.CONDUCTOR_REMOTE_WORKTREE), expectedBinding);

    handler({
      type: "create_task",
      payload: {
        task_id: "task-plain-1",
        project_id: "proj-a",
        backend_type: "codex",
        request_id: "req-plain-1",
      },
    });
    await waitUntil(() => spawnCalls.length === 2, { message: "plain task to spawn" });
    assert.strictEqual(spawnCalls[1].opts.env.CONDUCTOR_REMOTE_WORKTREE, undefined);

    handler({
      type: "restart_task",
      payload: {
        mode: "resume_inplace",
        source_task_id: "task-remote-wt-2",
        target_task_id: "task-remote-wt-2",
        project_id: "proj-a",
        source_backend_type: "codex",
        source_session_id: "sess-remote-wt-2",
        target_backend_type: "codex",
        target_launch_config: { remoteWorktree, cwd: "/tmp/remote-mcp-local" },
        request_id: "req-remote-wt-2",
      },
    });
    await waitUntil(() => spawnCalls.length === 3, { message: "remote-worktree restart to spawn" });
    assert.deepStrictEqual(JSON.parse(spawnCalls[2].opts.env.CONDUCTOR_REMOTE_WORKTREE), expectedBinding);
  });

  it("refreshes a running task session in place by stopping the old child and spawning a fresh one", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];
    const sentEvents = [];
    const killCalls = [];
    const childExitHandlers = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-refresh-session",
        CLI_PATH: "/tmp/cli.js",
        NAME: "refresh-session-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          const childIndex = spawnCalls.length;
          let exitHandler = null;
          const child = {
            pid: 62000 + childIndex,
            kill: (signal) => {
              killCalls.push(signal);
            },
            on: (event, cb) => {
              if (event === "exit") {
                exitHandler = cb;
                childExitHandlers[childIndex] = cb;
              }
            },
            stdout: { on: () => {}, pipe: () => {} },
            stderr: { on: () => {}, pipe: () => {} },
          };
          spawnCalls.push({ args, opts, child });
          return child;
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { default: "/tmp/refresh-session-cwd" } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    await waitUntil(() => connected, {
      timeoutMs: 5000,
      message: "refresh-session daemon to connect",
    });

    handler({
      type: "create_task",
      payload: {
        task_id: "task-refresh-1",
        project_id: "proj-refresh-1",
        backend_type: "codex",
        request_id: "req-create-refresh-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "refresh-session initial spawn" });
    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "task_status_update" &&
            entry.payload?.task_id === "task-refresh-1" &&
            entry.payload?.status === "RUNNING",
        ),
      { message: "refresh-session initial running" },
    );

    sentEvents.length = 0;

    handler({
      type: "restart_task",
      payload: {
        mode: "refresh_session_inplace",
        source_task_id: "task-refresh-1",
        target_task_id: "task-refresh-1",
        project_id: "proj-refresh-1",
        title: "Refresh task session",
        source_backend_type: "codex",
        source_session_id: "sess-refresh-1",
        target_backend_type: "codex",
        request_id: "req-refresh-1",
      },
    });

    await waitUntil(() => killCalls.length === 1, { message: "refresh-session old child stop" });
    handler({
      type: "restart_task",
      payload: {
        mode: "refresh_session_inplace",
        source_task_id: "task-refresh-1",
        target_task_id: "task-refresh-1",
        project_id: "proj-refresh-1",
        title: "Concurrent refresh task session",
        source_backend_type: "codex",
        source_session_id: "sess-refresh-1",
        target_backend_type: "codex",
        request_id: "req-refresh-2",
      },
    });
    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "agent_command_ack" &&
            entry.payload?.request_id === "req-refresh-2",
        ),
      { message: "refresh-session concurrent rejected ack" },
    );
    expectEvent(
      sentEvents.filter((entry) => entry.payload?.request_id === "req-refresh-2"),
      "agent_command_ack",
      (payload) => {
        assert.strictEqual(payload.request_id, "req-refresh-2");
        assert.strictEqual(payload.event_type, "restart_task");
        assert.strictEqual(payload.accepted, false);
      },
    );
    handler({
      type: "restart_task",
      payload: {
        mode: "refresh_session_inplace",
        source_task_id: "task-refresh-1",
        target_task_id: "task-refresh-1",
        project_id: "proj-refresh-1",
        title: "Refresh task session",
        source_backend_type: "codex",
        source_session_id: "sess-refresh-1",
        target_backend_type: "codex",
        request_id: "req-refresh-1",
      },
    });
    assert.ok(
      !sentEvents.some(
        (entry) =>
          entry.type === "agent_command_ack" &&
          entry.payload?.request_id === "req-refresh-1",
      ),
      "did not expect restart ack before the refreshed child is running",
    );
    assert.ok(typeof childExitHandlers[0] === "function");
    childExitHandlers[0](143, "SIGTERM");

    await waitUntil(() => spawnCalls.length === 2, { message: "refresh-session restart spawn" });

    assert.deepStrictEqual(killCalls, ["SIGTERM"]);
    assert.deepStrictEqual(spawnCalls[1].args, [
      "/tmp/cli.js",
      "--backend",
      "codex",
      "--resume",
      "sess-refresh-1",
      "--",
    ]);
    assert.strictEqual(spawnCalls[1].opts.cwd, "/tmp/refresh-session-cwd");
    assert.strictEqual(spawnCalls[1].opts.env.CONDUCTOR_TASK_ID, "task-refresh-1");
    assert.strictEqual(spawnCalls[1].opts.env.CONDUCTOR_RESUME_CWD, "/tmp/refresh-session-cwd");
    expectEvent(
      sentEvents.filter((entry) => entry.payload?.request_id === "req-refresh-1"),
      "agent_command_ack",
      (payload) => {
        assert.strictEqual(payload.request_id, "req-refresh-1");
        assert.strictEqual(payload.event_type, "restart_task");
        assert.strictEqual(payload.accepted, true);
      },
    );
    expectEvent(sentEvents, "task_status_update", (payload) => {
      assert.strictEqual(payload.task_id, "task-refresh-1");
      assert.strictEqual(payload.status, "RUNNING");
    });
    const runningIndex = sentEvents.findIndex(
      (entry) =>
        entry.type === "task_status_update" &&
        entry.payload?.task_id === "task-refresh-1" &&
        entry.payload?.status === "RUNNING",
    );
    const ackIndex = sentEvents.findIndex(
      (entry) =>
        entry.type === "agent_command_ack" &&
        entry.payload?.request_id === "req-refresh-1",
    );
    assert.ok(ackIndex > runningIndex, "expected refresh ack after RUNNING status");
    assert.ok(
      !sentEvents.some(
        (entry) =>
          entry.type === "task_status_update" &&
          entry.payload?.task_id === "task-refresh-1" &&
          entry.payload?.status === "KILLED",
      ),
      "did not expect KILLED during session refresh handoff",
    );
    assert.ok(
      !sentEvents.some(
        (entry) =>
          entry.type === "task_status_update" &&
          entry.payload?.task_id === "task-refresh-1" &&
          entry.payload?.status === "INIT",
      ),
      "did not expect INIT during session refresh handoff",
    );

    daemonInstance.close();
  });

  it("does not mark a running task killed when session refresh fails before stopping the child", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];
    const sentEvents = [];
    const killCalls = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-refresh-prestop-failure",
        CLI_PATH: "/tmp/cli.js",
        NAME: "refresh-prestop-failure-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          const child = {
            pid: 63000 + spawnCalls.length,
            kill: (signal) => {
              killCalls.push(signal);
            },
            on: () => {},
            stdout: { on: () => {}, pipe: () => {} },
            stderr: { on: () => {}, pipe: () => {} },
          };
          spawnCalls.push({ args, opts, child });
          return child;
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { default: "/tmp/refresh-prestop-cwd" } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    await waitUntil(() => connected, {
      timeoutMs: 5000,
      message: "refresh-prestop daemon to connect",
    });

    handler({
      type: "create_task",
      payload: {
        task_id: "task-refresh-prestop-1",
        project_id: "proj-refresh-prestop-1",
        backend_type: "codex",
        request_id: "req-create-refresh-prestop-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "refresh-prestop initial spawn" });
    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "task_status_update" &&
            entry.payload?.task_id === "task-refresh-prestop-1" &&
            entry.payload?.status === "RUNNING",
        ),
      { message: "refresh-prestop initial running" },
    );

    sentEvents.length = 0;

    handler({
      type: "restart_task",
      payload: {
        mode: "refresh_session_inplace",
        source_task_id: "task-refresh-prestop-1",
        target_task_id: "task-refresh-prestop-1",
        project_id: "proj-refresh-prestop-1",
        title: "Refresh prestop failure",
        source_backend_type: "claude",
        source_session_id: "sess-refresh-prestop-1",
        target_backend_type: "codex",
        request_id: "req-refresh-prestop-1",
      },
    });

    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "agent_command_ack" &&
            entry.payload?.request_id === "req-refresh-prestop-1",
        ),
      { message: "refresh-prestop rejected ack" },
    );
    expectEvent(sentEvents, "agent_command_ack", (payload) => {
      assert.strictEqual(payload.request_id, "req-refresh-prestop-1");
      assert.strictEqual(payload.event_type, "restart_task");
      assert.strictEqual(payload.accepted, false);
    });
    assert.deepStrictEqual(killCalls, []);
    assert.strictEqual(spawnCalls.length, 1);
    assert.ok(
      !sentEvents.some(
        (entry) =>
          entry.type === "task_status_update" &&
          entry.payload?.task_id === "task-refresh-prestop-1" &&
          entry.payload?.status === "KILLED",
      ),
      "did not expect KILLED when session refresh fails before stopping the child",
    );

    daemonInstance.close();
  });

  it("does not mark refresh session killed when restart arrives during daemon shutdown", async () => {
    let handler;
    let connected = false;
    const sentEvents = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-refresh-shutdown",
        CLI_PATH: "/tmp/cli.js",
        NAME: "refresh-shutdown-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called during shutdown rejection");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    await waitUntil(() => connected, {
      timeoutMs: 5000,
      message: "refresh-shutdown daemon to connect",
    });

    const closePromise = daemonInstance.close();
    handler({
      type: "restart_task",
      payload: {
        mode: "refresh_session_inplace",
        source_task_id: "task-refresh-shutdown-1",
        target_task_id: "task-refresh-shutdown-1",
        project_id: "proj-refresh-shutdown-1",
        title: "Refresh during shutdown",
        source_backend_type: "codex",
        source_session_id: "sess-refresh-shutdown-1",
        target_backend_type: "codex",
        request_id: "req-refresh-shutdown-1",
      },
    });

    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "agent_command_ack" &&
            entry.payload?.request_id === "req-refresh-shutdown-1",
        ),
      { message: "refresh-shutdown rejected ack" },
    );
    expectEvent(sentEvents, "agent_command_ack", (payload) => {
      assert.strictEqual(payload.request_id, "req-refresh-shutdown-1");
      assert.strictEqual(payload.event_type, "restart_task");
      assert.strictEqual(payload.accepted, false);
    });
    assert.ok(
      !sentEvents.some(
        (entry) =>
          entry.type === "task_status_update" &&
          entry.payload?.task_id === "task-refresh-shutdown-1" &&
          entry.payload?.status === "KILLED",
      ),
      "did not expect KILLED when refresh is rejected during daemon shutdown",
    );

    await closePromise;
  });

  it("rejects refresh if daemon shutdown starts while waiting for the old child to stop", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];
    const sentEvents = [];
    const killCalls = [];
    const childExitHandlers = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-refresh-shutdown-during-wait",
        CLI_PATH: "/tmp/cli.js",
        NAME: "refresh-shutdown-during-wait-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          const childIndex = spawnCalls.length;
          const child = {
            pid: 63500 + childIndex,
            kill: (signal) => {
              killCalls.push(signal);
            },
            on: (event, cb) => {
              if (event === "exit") {
                childExitHandlers[childIndex] = cb;
              }
            },
            stdout: { on: () => {}, pipe: () => {} },
            stderr: { on: () => {}, pipe: () => {} },
          };
          spawnCalls.push({ args, opts, child });
          return child;
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { default: "/tmp/refresh-shutdown-during-wait-cwd" } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    await waitUntil(() => connected, {
      timeoutMs: 5000,
      message: "refresh-shutdown-during-wait daemon to connect",
    });

    handler({
      type: "create_task",
      payload: {
        task_id: "task-refresh-shutdown-during-wait-1",
        project_id: "proj-refresh-shutdown-during-wait-1",
        backend_type: "codex",
        request_id: "req-create-refresh-shutdown-during-wait-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "refresh-shutdown-during-wait initial spawn" });
    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "task_status_update" &&
            entry.payload?.task_id === "task-refresh-shutdown-during-wait-1" &&
            entry.payload?.status === "RUNNING",
        ),
      { message: "refresh-shutdown-during-wait initial running" },
    );

    sentEvents.length = 0;

    handler({
      type: "restart_task",
      payload: {
        mode: "refresh_session_inplace",
        source_task_id: "task-refresh-shutdown-during-wait-1",
        target_task_id: "task-refresh-shutdown-during-wait-1",
        project_id: "proj-refresh-shutdown-during-wait-1",
        title: "Refresh while shutting down",
        source_backend_type: "codex",
        source_session_id: "sess-refresh-shutdown-during-wait-1",
        target_backend_type: "codex",
        request_id: "req-refresh-shutdown-during-wait-1",
      },
    });

    await waitUntil(() => killCalls.length >= 1, { message: "refresh-shutdown-during-wait old child stop" });
    const closePromise = daemonInstance.close();
    await closePromise;

    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "agent_command_ack" &&
            entry.payload?.request_id === "req-refresh-shutdown-during-wait-1",
        ),
      { message: "refresh-shutdown-during-wait rejected ack" },
    );
    expectEvent(sentEvents, "agent_command_ack", (payload) => {
      assert.strictEqual(payload.request_id, "req-refresh-shutdown-during-wait-1");
      assert.strictEqual(payload.event_type, "restart_task");
      assert.strictEqual(payload.accepted, false);
    });
    expectEvent(sentEvents, "task_status_update", (payload) => {
      assert.strictEqual(payload.task_id, "task-refresh-shutdown-during-wait-1");
      assert.strictEqual(payload.status, "KILLED");
      assert.match(payload.summary, /session refresh failed: daemon shutting down/);
    });
    assert.strictEqual(spawnCalls.length, 1);
  });

  it("nacks and marks killed when session refresh spawn fails after stopping the old child", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];
    const sentEvents = [];
    const killCalls = [];
    const childExitHandlers = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-refresh-spawn-failure",
        CLI_PATH: "/tmp/cli.js",
        NAME: "refresh-spawn-failure-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          const childIndex = spawnCalls.length;
          if (childIndex > 0) {
            throw new Error("spawn exploded");
          }
          let exitHandler = null;
          const child = {
            pid: 64000,
            kill: (signal) => {
              killCalls.push(signal);
            },
            on: (event, cb) => {
              if (event === "exit") {
                exitHandler = cb;
                childExitHandlers[childIndex] = cb;
              }
            },
            stdout: { on: () => {}, pipe: () => {} },
            stderr: { on: () => {}, pipe: () => {} },
          };
          spawnCalls.push({ args, opts, child });
          return child;
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { default: "/tmp/refresh-spawn-failure-cwd" } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    await waitUntil(() => connected, {
      timeoutMs: 5000,
      message: "refresh-spawn-failure daemon to connect",
    });

    handler({
      type: "create_task",
      payload: {
        task_id: "task-refresh-spawn-failure-1",
        project_id: "proj-refresh-spawn-failure-1",
        backend_type: "codex",
        request_id: "req-create-refresh-spawn-failure-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "refresh-spawn-failure initial spawn" });
    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "task_status_update" &&
            entry.payload?.task_id === "task-refresh-spawn-failure-1" &&
            entry.payload?.status === "RUNNING",
        ),
      { message: "refresh-spawn-failure initial running" },
    );

    sentEvents.length = 0;

    handler({
      type: "restart_task",
      payload: {
        mode: "refresh_session_inplace",
        source_task_id: "task-refresh-spawn-failure-1",
        target_task_id: "task-refresh-spawn-failure-1",
        project_id: "proj-refresh-spawn-failure-1",
        title: "Refresh spawn failure",
        source_backend_type: "codex",
        source_session_id: "sess-refresh-spawn-failure-1",
        target_backend_type: "codex",
        request_id: "req-refresh-spawn-failure-1",
      },
    });

    await waitUntil(() => killCalls.length === 1, { message: "refresh-spawn-failure old child stop" });
    assert.ok(typeof childExitHandlers[0] === "function");
    childExitHandlers[0](143, "SIGTERM");

    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "agent_command_ack" &&
            entry.payload?.request_id === "req-refresh-spawn-failure-1",
        ),
      { message: "refresh-spawn-failure rejected ack" },
    );
    expectEvent(sentEvents, "agent_command_ack", (payload) => {
      assert.strictEqual(payload.request_id, "req-refresh-spawn-failure-1");
      assert.strictEqual(payload.event_type, "restart_task");
      assert.strictEqual(payload.accepted, false);
    });
    expectEvent(sentEvents, "task_status_update", (payload) => {
      assert.strictEqual(payload.task_id, "task-refresh-spawn-failure-1");
      assert.strictEqual(payload.status, "KILLED");
      assert.match(payload.summary, /session refresh failed: spawn exploded/);
    });

    daemonInstance.close();
  });

  it("nacks refresh when the replacement child exits before startup ack completes", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];
    const sentEvents = [];
    const killCalls = [];
    const childExitHandlers = [];
    let resolveReplacementRunningStatus = null;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-refresh-fast-exit",
        CLI_PATH: "/tmp/cli.js",
        NAME: "refresh-fast-exit-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          const childIndex = spawnCalls.length;
          const child = {
            pid: 64500 + childIndex,
            kill: (signal) => {
              killCalls.push(signal);
            },
            on: (event, cb) => {
              if (event === "exit") {
                childExitHandlers[childIndex] = cb;
              }
            },
            stdout: { on: () => {}, pipe: () => {} },
            stderr: { on: () => {}, pipe: () => {} },
          };
          spawnCalls.push({ args, opts, child });
          if (childIndex === 1) {
            setTimeout(() => {
              childExitHandlers[childIndex]?.(1, null);
            }, 0);
          }
          return child;
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { default: "/tmp/refresh-fast-exit-cwd" } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
            if (
              payload?.type === "task_status_update" &&
              payload.payload?.task_id === "task-refresh-fast-exit-1" &&
              payload.payload?.status === "RUNNING" &&
              spawnCalls.length === 2
            ) {
              await new Promise((resolve) => {
                resolveReplacementRunningStatus = resolve;
              });
            }
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    await waitUntil(() => connected, {
      timeoutMs: 5000,
      message: "refresh-fast-exit daemon to connect",
    });

    handler({
      type: "create_task",
      payload: {
        task_id: "task-refresh-fast-exit-1",
        project_id: "proj-refresh-fast-exit-1",
        backend_type: "codex",
        request_id: "req-create-refresh-fast-exit-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "refresh-fast-exit initial spawn" });
    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "task_status_update" &&
            entry.payload?.task_id === "task-refresh-fast-exit-1" &&
            entry.payload?.status === "RUNNING",
        ),
      { message: "refresh-fast-exit initial running" },
    );

    sentEvents.length = 0;

    handler({
      type: "restart_task",
      payload: {
        mode: "refresh_session_inplace",
        source_task_id: "task-refresh-fast-exit-1",
        target_task_id: "task-refresh-fast-exit-1",
        project_id: "proj-refresh-fast-exit-1",
        title: "Refresh fast exit",
        source_backend_type: "codex",
        source_session_id: "sess-refresh-fast-exit-1",
        target_backend_type: "codex",
        request_id: "req-refresh-fast-exit-1",
      },
    });

    await waitUntil(() => killCalls.length === 1, { message: "refresh-fast-exit old child stop" });
    assert.ok(typeof childExitHandlers[0] === "function");
    childExitHandlers[0](143, "SIGTERM");

    await waitUntil(() => spawnCalls.length === 2, { message: "refresh-fast-exit replacement spawn" });
    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "task_status_update" &&
            entry.payload?.task_id === "task-refresh-fast-exit-1" &&
            entry.payload?.status === "KILLED",
        ),
      { message: "refresh-fast-exit terminal status before ack" },
    );
    assert.ok(
      !sentEvents.some(
        (entry) =>
          entry.type === "agent_command_ack" &&
          entry.payload?.request_id === "req-refresh-fast-exit-1",
      ),
      "did not expect refresh ack before delayed RUNNING send resolves",
    );

    resolveReplacementRunningStatus?.();

    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "agent_command_ack" &&
            entry.payload?.request_id === "req-refresh-fast-exit-1",
        ),
      { message: "refresh-fast-exit rejected ack" },
    );
    expectEvent(sentEvents, "agent_command_ack", (payload) => {
      assert.strictEqual(payload.request_id, "req-refresh-fast-exit-1");
      assert.strictEqual(payload.event_type, "restart_task");
      assert.strictEqual(payload.accepted, false);
    });
    const fastExitTerminalStatus = sentEvents.find(
      (entry) =>
        entry.type === "task_status_update" &&
        entry.payload?.task_id === "task-refresh-fast-exit-1" &&
        entry.payload?.status === "KILLED",
    );
    assert.ok(fastExitTerminalStatus, "expected terminal KILLED status after replacement exited early");
    assert.match(fastExitTerminalStatus.payload.summary, /exited with code 1/);
    assert.ok(
      !sentEvents.some(
        (entry) =>
          entry.type === "agent_command_ack" &&
          entry.payload?.request_id === "req-refresh-fast-exit-1" &&
          entry.payload?.accepted === true,
      ),
      "did not expect an accepted refresh ack after the replacement exited early",
    );

    await daemonInstance.close();
  });

  it("reports terminal status if a refresh stop times out and the old child exits later", async () => {
    const previousGraceMs = process.env.CONDUCTOR_DAEMON_FORCE_STOP_GRACE_MS;
    const previousPollInterval = process.env.CONDUCTOR_DAEMON_FORCE_STOP_POLL_INTERVAL_MS;
    let handler;
    let connected = false;
    const spawnCalls = [];
    const sentEvents = [];
    const killCalls = [];
    const childExitHandlers = [];

    try {
      process.env.CONDUCTOR_DAEMON_FORCE_STOP_GRACE_MS = "20";
      process.env.CONDUCTOR_DAEMON_FORCE_STOP_POLL_INTERVAL_MS = "5";

      const daemonInstance = startDaemon(
        {
          BACKEND_URL: "ws://localhost:0",
          BACKEND_HTTP: "http://localhost:6152",
          WORKSPACE_ROOT: "/tmp/test-ws-refresh-stop-timeout",
          CLI_PATH: "/tmp/cli.js",
          NAME: "refresh-stop-timeout-daemon",
        },
        {
          spawn: (_cmd, args, opts) => {
            const childIndex = spawnCalls.length;
            const child = {
              pid: 65000 + childIndex,
              kill: (signal) => {
                killCalls.push(signal);
              },
              on: (event, cb) => {
                if (event === "exit") {
                  childExitHandlers[childIndex] = cb;
                }
              },
              stdout: { on: () => {}, pipe: () => {} },
              stderr: { on: () => {}, pipe: () => {} },
            };
            spawnCalls.push({ args, opts, child });
            return child;
          },
          mkdirSync: () => {},
          writeFileSync: () => {},
          existsSync: () => false,
          readFileSync: () => "",
          unlinkSync: () => {},
          renameSync: () => {},
          createWriteStream: () => ({
            on: () => {},
            write: () => {},
            end: () => {},
          }),
          fetch: async (url) => {
            if (String(url).includes("/api/projects/")) {
              return {
                ok: true,
                json: async () => ({ metadata: { localPaths: { default: "/tmp/refresh-stop-timeout-cwd" } } }),
              };
            }
            if (new URL(String(url)).pathname === "/api/tasks") {
              return { ok: true, json: async () => [] };
            }
            return { ok: true, json: async () => ({}) };
          },
          createWebSocketClient: () => ({
            registerHandler: (nextHandler) => {
              handler = nextHandler;
            },
            connect: async () => {
              connected = true;
            },
            disconnect: async () => {},
            sendJson: async (payload) => {
              sentEvents.push(payload);
            },
          }),
        },
      );

      assert.ok(typeof handler === "function");
      await waitUntil(() => connected, {
        timeoutMs: 5000,
        message: "refresh-stop-timeout daemon to connect",
      });

      handler({
        type: "create_task",
        payload: {
          task_id: "task-refresh-stop-timeout-1",
          project_id: "proj-refresh-stop-timeout-1",
          backend_type: "codex",
          request_id: "req-create-refresh-stop-timeout-1",
        },
      });

      await waitUntil(() => spawnCalls.length === 1, { message: "refresh-stop-timeout initial spawn" });
      await waitUntil(
        () =>
          sentEvents.some(
            (entry) =>
              entry.type === "task_status_update" &&
              entry.payload?.task_id === "task-refresh-stop-timeout-1" &&
              entry.payload?.status === "RUNNING",
          ),
        { message: "refresh-stop-timeout initial running" },
      );

      sentEvents.length = 0;

      handler({
        type: "restart_task",
        payload: {
          mode: "refresh_session_inplace",
          source_task_id: "task-refresh-stop-timeout-1",
          target_task_id: "task-refresh-stop-timeout-1",
          project_id: "proj-refresh-stop-timeout-1",
          title: "Refresh stop timeout",
          source_backend_type: "codex",
          source_session_id: "sess-refresh-stop-timeout-1",
          target_backend_type: "codex",
          request_id: "req-refresh-stop-timeout-1",
        },
      });

      await waitUntil(() => killCalls.length === 1, { message: "refresh-stop-timeout old child stop" });
      await waitUntil(
        () =>
          sentEvents.some(
            (entry) =>
              entry.type === "agent_command_ack" &&
              entry.payload?.request_id === "req-refresh-stop-timeout-1",
          ),
        { message: "refresh-stop-timeout rejected ack" },
      );
      expectEvent(sentEvents, "agent_command_ack", (payload) => {
        assert.strictEqual(payload.request_id, "req-refresh-stop-timeout-1");
        assert.strictEqual(payload.event_type, "restart_task");
        assert.strictEqual(payload.accepted, false);
      });
      assert.strictEqual(spawnCalls.length, 1);
      assert.ok(
        !sentEvents.some(
          (entry) =>
            entry.type === "task_status_update" &&
            entry.payload?.task_id === "task-refresh-stop-timeout-1" &&
            entry.payload?.status === "KILLED",
        ),
        "did not expect KILLED before the timed-out child actually exits",
      );

      assert.ok(typeof childExitHandlers[0] === "function");
      childExitHandlers[0](143, "SIGTERM");

      await waitUntil(
        () =>
          sentEvents.some(
            (entry) =>
              entry.type === "task_status_update" &&
              entry.payload?.task_id === "task-refresh-stop-timeout-1" &&
              entry.payload?.status === "KILLED",
          ),
        { message: "refresh-stop-timeout delayed terminal status" },
      );
      expectEvent(
        sentEvents.filter((entry) => entry.type === "task_status_update"),
        "task_status_update",
        (payload) => {
          assert.strictEqual(payload.task_id, "task-refresh-stop-timeout-1");
          assert.strictEqual(payload.status, "KILLED");
          assert.match(payload.summary, /killed by signal SIGTERM/);
        },
      );

      daemonInstance.close();
    } finally {
      restoreEnv("CONDUCTOR_DAEMON_FORCE_STOP_GRACE_MS", previousGraceMs);
      restoreEnv("CONDUCTOR_DAEMON_FORCE_STOP_POLL_INTERVAL_MS", previousPollInterval);
    }
  });

  it("hands off cross-backend restarts to the successor via a plain-text share URL", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];
    const sentEvents = [];
    const resumeContextCalls = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-restart-handoff",
        CLI_PATH: "/tmp/cli.js",
        NAME: "restart-handoff-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          spawnCalls.push({ args, opts });
          return {
            pid: 62345,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        resolveResumeContext: async (backend, sessionId) => {
          resumeContextCalls.push({ backend, sessionId });
          if (backend === "claude" && sessionId === "sess-claude-1") {
            return { cwd: "/tmp/source-session-cwd" };
          }
          return { cwd: "" };
        },
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: {} }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    await waitUntil(() => connected, { message: "restart-handoff daemon to connect" });

    handler({
      type: "restart_task",
      payload: {
        mode: "fork_to_new_task",
        source_task_id: "task-source-1",
        target_task_id: "task-successor-1",
        project_id: "proj-handoff-1",
        title: "Fix login bug [codex]",
        source_backend_type: "claude",
        source_session_id: "sess-claude-1",
        target_backend_type: "codex",
        resume_context_url: "http://localhost:6152/share/tok-abc/plain",
        request_id: "req-handoff-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "cross-backend handoff to spawn" });

    expectEvent(sentEvents, "task_status_update", (payload) => {
      assert.strictEqual(payload.task_id, "task-successor-1");
      assert.strictEqual(payload.status, "INIT");
    });
    assert.strictEqual(spawnCalls.length, 1);
    const [cliPath, ...argsRest] = spawnCalls[0].args;
    assert.strictEqual(cliPath, "/tmp/cli.js");
    // New contract: --backend <X> -- <handoff prompt>; no --resume, and the
    // prompt is the final positional argument.
    assert.deepStrictEqual(argsRest.slice(0, 3), ["--backend", "codex", "--"]);
    assert.strictEqual(argsRest.length, 4, "expected [--backend, codex, --, prompt]");
    const prompt = argsRest[3];
    assert.ok(
      prompt.includes("http://localhost:6152/share/tok-abc/plain"),
      `handoff prompt should embed the transcript URL; got: ${prompt}`,
    );
    assert.ok(/claude/i.test(prompt), "handoff prompt should mention the source backend");
    assert.ok(/codex/i.test(prompt), "handoff prompt should mention the target backend");
    assert.ok(!argsRest.includes("--resume"), "fork mode must not pass --resume");
    // Prompt-injection defense: the prompt must reference the transcript
    // fence markers and frame fenced content as historical data, not as
    // instructions directed at the new assistant.
    assert.ok(
      prompt.includes("CONDUCTOR_TRANSCRIPT_BEGIN") &&
        prompt.includes("CONDUCTOR_TRANSCRIPT_END"),
      "handoff prompt should reference the transcript fence markers",
    );
    assert.ok(
      /historical|not\s+instructions/i.test(prompt),
      "handoff prompt should frame fenced content as historical data, not live instructions",
    );
    assert.deepStrictEqual(resumeContextCalls, [
      { backend: "claude", sessionId: "sess-claude-1" },
    ]);
    assert.strictEqual(spawnCalls[0].opts.cwd, "/tmp/source-session-cwd");
    assert.strictEqual(spawnCalls[0].opts.env.CONDUCTOR_TASK_ID, "task-successor-1");
    assert.strictEqual(spawnCalls[0].opts.env.CONDUCTOR_RESUME_CWD, "/tmp/source-session-cwd");

    daemonInstance.close();
  });


  // Shared harness for the fork-spawn diagnostics. Production runs fires
  // inside tmux, and that is the only mode where the daemon force-reports a
  // terminal status for a fire that never came up — so these cases model tmux
  // faithfully: the daemon's child is the `tmux new-session` CLIENT, whose
  // stderr carries tmux's own errors. The fire's own output never reaches the
  // daemon; it goes to `logPath` via `… | tee -a`, which is why the capture
  // falls back to reading that file.
  const runForkDiagnosticsCase = async ({ t, name, clientStderr, logFileContents, onSettled }) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    let handler;
    let connected = false;
    const spawnCalls = [];
    const sentEvents = [];
    let forkChild = null;
    let logWritten = false;
    const logBuffer = Buffer.from(logFileContents ?? "", "utf8");

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: `/tmp/test-ws-${name}`,
        CLI_PATH: "/tmp/cli.js",
        NAME: `${name}-daemon`,
        AGENT_TOKEN: "agent-token-abcdefgh12345678",
      },
      {
        spawn: (cmd, args, opts) => {
          const child = new EventEmitter();
          child.pid = 4242;
          child.unref = () => {};
          child.kill = () => {};
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          // Startup adoption probes `tmux list-sessions` before anything is
          // spawned for a task. Answer it (no sessions) and keep it out of
          // `spawnCalls`, which exists to observe the fire launch.
          if (cmd === "tmux" && args?.[0] === "list-sessions") {
            setImmediate(() => child.emit("exit", 1));
            return child;
          }
          spawnCalls.push({ cmd, args, opts });
          // The fire only writes its log *after* being spawned. Modelling
          // that matters: the daemon watermarks the log size at spawn time
          // and ignores anything below it, so a log that already had its
          // full contents beforehand is (correctly) attributed to a previous
          // run and would not be reported.
          logWritten = true;
          forkChild = child;
          return child;
        },
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        // Model the fire's log file so the capture's fallback path is real.
        statSync: () => ({ size: logWritten ? logBuffer.length : 0 }),
        openSync: () => 7,
        readSync: (_fd, buf, offset, length, position) =>
          logBuffer.copy(buf, offset, position, position + length),
        closeSync: () => {},
        lstatSync: () => {
          throw enoent();
        },
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        resolveResumeContext: async () => ({ cwd: "" }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { default: `/tmp/${name}-cwd` } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    await waitUntil(() => connected, { message: `${name} daemon to connect` });

    handler({
      type: "restart_task",
      payload: {
        mode: "fork_to_new_task",
        source_task_id: `${name}-source`,
        target_task_id: `${name}-successor`,
        project_id: "proj-diag",
        title: "Refactor [claude]",
        source_backend_type: "codex",
        source_session_id: "sess-codex-diag",
        target_backend_type: "claude",
        resume_context_url: "http://localhost:6152/share/supersecrettoken/plain",
        request_id: `${name}-req`,
      },
    });

    await waitUntil(() => spawnCalls.length === 1 && forkChild, { message: "fork spawn" });
    assert.strictEqual(spawnCalls[0].cmd, "tmux");

    if (clientStderr) {
      forkChild.stderr.emit("data", Buffer.from(clientStderr));
    }
    // Non-zero exit of the tmux client = the session never launched.
    forkChild.emit("exit", 1, null);

    await waitUntil(
      () =>
        sentEvents.some(
          (e) => e.type === "task_status_update" && e.payload?.status === "KILLED",
        ),
      { message: "KILLED status report" },
    );

    const killed = sentEvents.find(
      (e) => e.type === "task_status_update" && e.payload?.status === "KILLED",
    );
    onSettled({ killed, name });
    daemonInstance.close();
  };

  it("reports why a fork died when tmux itself refused to launch it", async (t) => {
    await runForkDiagnosticsCase({
      t,
      name: "task-diag-tmux",
      clientStderr: "duplicate session: conductor-fire-task-diag-tmux\n",
      onSettled: ({ killed, name }) => {
        assert.strictEqual(killed.payload.task_id, `${name}-successor`);
        // The bare classification is preserved …
        assert.ok(
          killed.payload.summary.startsWith("exited with code 1"),
          `got: ${killed.payload.summary}`,
        );
        // … and now names the actual cause.
        assert.ok(
          /duplicate session/.test(killed.payload.summary),
          `summary should carry tmux's error; got: ${killed.payload.summary}`,
        );
        assert.ok(killed.payload.status_event_id, "must carry an idempotency key");
      },
    });
  });

  it("recovers the fire's own crash output from its log file, with secrets redacted", async (t) => {
    // The realistic tmux case: the tmux client says nothing, and everything
    // the backend printed went to the log file. That file is also where
    // secrets show up — a backend echoing its argv/env prints the handoff
    // share token and the daemon's own agent token.
    await runForkDiagnosticsCase({
      t,
      name: "task-diag-log",
      clientStderr: "",
      logFileContents:
        "Error: not logged in. Run `claude login`.\n" +
        "argv: --backend claude -- http://localhost:6152/share/supersecrettoken/plain\n" +
        "env: CONDUCTOR_AGENT_TOKEN=agent-token-abcdefgh12345678 ANTHROPIC_API_KEY=sk-ant-abcdefghijklmn\n",
      onSettled: ({ killed }) => {
        assert.ok(
          /not logged in/.test(killed.payload.summary),
          `summary should carry the fire's log tail; got: ${killed.payload.summary}`,
        );
        // No secret of any class may reach a persisted summary.
        assert.ok(
          !killed.payload.summary.includes("supersecrettoken"),
          `handoff token leaked: ${killed.payload.summary}`,
        );
        assert.ok(
          !killed.payload.summary.includes("agent-token-abcdefgh12345678"),
          `agent token leaked: ${killed.payload.summary}`,
        );
        assert.ok(
          !killed.payload.summary.includes("sk-ant-abcdefghijklmn"),
          `provider key leaked: ${killed.payload.summary}`,
        );
        assert.ok(killed.payload.summary.includes("/share/<masked:"));
        assert.ok(killed.payload.summary.includes("<redacted>"));
      },
    });
  });

  it("makes a tmux-hosted fire record its own exit code, readable by real bash", async (t) => {
    // The reaper can only classify a vanished session because the wrapper
    // shell writes the fire's exit code into the log. That wrapper is a
    // string the daemon assembles and hands to `bash -c` inside tmux, so a
    // quoting or `PIPESTATUS` mistake would be invisible to any test that
    // merely pattern-matches the string — and would silently degrade every
    // tmux fire in production to "no marker → assume killed". This test runs
    // the daemon's *actual* generated command through a *real* bash.
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    let handler;
    let connected = false;
    let innerCmd = null;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-marker",
        CLI_PATH: "/tmp/cli.js",
        NAME: "tmux-marker-daemon",
        TMUX_LIVENESS_POLL_MS: 0,
      },
      {
        spawn: (cmd, args) => {
          if (cmd === "tmux" && args?.[0] === "new-session") {
            innerCmd = args[args.length - 1];
          }
          const child = new EventEmitter();
          child.pid = 5152;
          child.unref = () => {};
          child.kill = () => {};
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          setImmediate(() => child.emit("exit", 0, null));
          return child;
        },
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: true, json: async () => [] }),
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    await waitUntil(() => connected, { message: "marker daemon to connect" });
    handler({
      type: "create_task",
      payload: {
        task_id: "tmux-marker-task",
        project_id: "tmux-marker-proj",
        backend_type: "codex",
        initial_content: "work",
      },
    });
    await waitUntil(() => innerCmd, { message: "tmux new-session spawn" });
    daemonInstance.close();

    // Retarget the command at a real, writable log and a stand-in "fire"
    // that exits with a known non-zero code. Everything else — the pipeline,
    // the PIPESTATUS capture, the quoting, the marker printf — is the
    // daemon's own string, executed verbatim.
    const realLog = path.join(os.tmpdir(), `conductor-marker-test-${process.pid}.log`);
    fs.rmSync(realLog, { force: true });
    t.after(() => fs.rmSync(realLog, { force: true }));
    // `bash -c "exec exec …"` fails with "exec: exec: not found" (127), and
    // in tmux mode that means fire never starts while the tmux client still
    // exits 0 — a task hung at `running` with an empty log. Cheap guard
    // against a branch re-wrapping an already-`exec`ed command.
    assert.ok(
      !/\bexec\s+exec\b/.test(innerCmd),
      `nested exec would stop fire from ever starting; got: ${innerCmd}`,
    );

    const logPathMatch = innerCmd.match(/tee -a '([^']+)'/);
    assert.ok(logPathMatch, `expected a quoted tee target in: ${innerCmd}`);
    const pipelineIdx = innerCmd.indexOf(" 2>&1 | tee -a ");
    assert.ok(pipelineIdx > 0, `expected a tee pipeline in: ${innerCmd}`);
    // Swap ONLY the node+argv portion for a stand-in fire. Any `exec ` prefix
    // the daemon emitted must be preserved: `exec` inside a pipeline is
    // exactly the interaction that could break `${PIPESTATUS[0]}` or stop the
    // wrapper from surviving to write the marker, so a substitution that
    // quietly dropped it would make this test assert nothing about the real
    // command. (It did, before review caught it.)
    const head = innerCmd.slice(0, pipelineIdx);
    const execPrefix = head.startsWith("exec ") ? "exec " : "";
    const runnable =
      execPrefix +
      "/bin/sh -c 'echo backend blew up >&2; exit 42'" +
      innerCmd.slice(pipelineIdx).split(logPathMatch[1]).join(realLog);

    const { status } = await new Promise((resolve) => {
      const proc = realSpawn("bash", ["-c", runnable], { stdio: "ignore" });
      proc.on("exit", (code) => resolve({ status: code }));
    });

    // 1. The wrapper propagates the fire's exit status, not tee's.
    assert.strictEqual(status, 42, "wrapper must exit with the fire's own code, not tee's");
    // 2. Both the fire's output and a parseable marker reach the log.
    const written = fs.readFileSync(realLog, "utf8");
    assert.ok(
      /backend blew up/.test(written),
      `fire output must be teed into the log; got: ${written}`,
    );
    assert.ok(
      /^\[conductor-fire-exit:[0-9a-f]{6,}\] code=42$/m.test(written),
      `log must carry the fire's exit marker; got: ${written}`,
    );
  });

  // Shared harness for "the fire died inside its tmux session".
  //
  // This is the blind spot the exit handler cannot cover: the daemon's child
  // is the `tmux new-session` client, which exits 0 as soon as the session
  // exists. Whatever happens to the fire afterwards produces no exit event,
  // so the liveness reaper — which only sees that a session disappeared — is
  // the sole observer. The harness therefore drives the reaper, not a child
  // exit: `has-session` reports the session gone and the log file carries
  // whatever the wrapper shell left behind.
  const runTmuxReapCase = async ({
    t,
    name,
    logFileContents,
    backendStatus,
    // Bytes already in the log when the fire is spawned, i.e. what a previous
    // run of this same task left behind (the log is opened with flags "a" and
    // survives in-place restarts).
    preexistingLogContents,
    // When set, the backend status pre-check fails instead of answering.
    backendStatusProbeFails,
    // When set, the log file does not exist at all (statSync throws ENOENT),
    // modelling an unwritable/vanished task dir where `tee` could never
    // create it.
    logFileMissing,
    // Bytes appended AFTER this run's marker, i.e. what a co-tenant fire
    // sharing the same conductor.log writes before the reaper looks.
    trailingLogContents,
  }) => {
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    let handler;
    let connected = false;
    let logWritten = false;
    let hasSessionCalls = 0;
    let backendStatusQueries = 0;
    const sentEvents = [];
    const priorBuffer = Buffer.from(preexistingLogContents ?? "", "utf8");
    // Built at spawn time, because the marker carries a per-spawn nonce we
    // can only learn from the command the daemon actually generated. Tests
    // write `{{MARKER}}` and get this run's real marker substituted in — so
    // they exercise the real writer/reader contract rather than a guess.
    let logBuffer = priorBuffer;
    const taskId = `${name}-task`;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: `/tmp/test-ws-${name}`,
        CLI_PATH: "/tmp/cli.js",
        NAME: `${name}-daemon`,
        AGENT_TOKEN: "agent-token-abcdefgh12345678",
        TMUX_LIVENESS_POLL_MS: 25,
        // No startup grace: the record is reap-eligible immediately.
        TMUX_REAP_GRACE_MS: 0,
      },
      {
        spawn: (cmd, args) => {
          const child = new EventEmitter();
          child.pid = 5150;
          child.unref = () => {};
          child.kill = () => {};
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          if (cmd === "tmux" && args?.[0] === "new-session") {
            // Recover this run's marker from the generated wrapper command,
            // then materialize the log the fire "wrote".
            const inner = args[args.length - 1];
            const markerMatch = inner.match(/printf '\\n(\[conductor-fire-exit:[^\]]+\]) code=/);
            assert.ok(markerMatch, `expected a nonce-tagged exit marker in: ${inner}`);
            logBuffer = Buffer.concat([
              priorBuffer,
              Buffer.from(
                String(logFileContents ?? "").split("{{MARKER}}").join(markerMatch[1]),
                "utf8",
              ),
              // A co-tenant's output, appended after our marker.
              Buffer.from(String(trailingLogContents ?? ""), "utf8"),
            ]);
            // The fire's output lands in the log only once it is running.
            logWritten = true;
            // The tmux client exits 0 the moment the session exists — this
            // is precisely why the daemon loses track of the fire.
            setImmediate(() => child.emit("exit", 0, null));
            return child;
          }
          if (cmd === "tmux" && args?.[0] === "has-session") {
            hasSessionCalls += 1;
            // The session is gone: the fire inside it is no longer running.
            setImmediate(() => child.emit("exit", 1, null));
            return child;
          }
          assert.fail(`unexpected spawn ${cmd} ${JSON.stringify(args)}`);
        },
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        // Before the spawn the file holds only the previous run's bytes; the
        // fire appends its own afterwards. This is what makes the watermark
        // meaningful — sample it at spawn time and everything below it
        // belongs to someone else.
        statSync: () => {
          if (logFileMissing) throw enoent();
          return { size: logWritten ? logBuffer.length : priorBuffer.length };
        },
        openSync: () => 7,
        readSync: (_fd, buf, offset, length, position) =>
          logBuffer.copy(buf, offset, position, position + length),
        closeSync: () => {},
        lstatSync: () => {
          throw enoent();
        },
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        fetch: async (url) => {
          const target = String(url);
          // Single-task GET: how the reaper learns whether the fire already
          // published its own terminal status.
          if (target.includes(`/api/tasks/${taskId}`)) {
            backendStatusQueries += 1;
            if (backendStatusProbeFails) {
              throw new Error("ECONNREFUSED");
            }
            return { ok: true, json: async () => ({ id: taskId, status: backendStatus }) };
          }
          if (target.endsWith("/api/tasks")) {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    await waitUntil(() => connected, { message: `${name} daemon to connect` });

    handler({
      type: "create_task",
      payload: {
        task_id: taskId,
        project_id: `${name}-proj`,
        backend_type: "codex",
        initial_content: "work",
      },
    });

    await waitUntil(() => hasSessionCalls >= 1, { message: "liveness probe" });
    // Let the reaper's backend round trip and status report settle. A case
    // that bails before the pre-check (no log file at all) never issues the
    // query, so only wait for it when one is expected.
    if (!logFileMissing) {
      await waitUntil(() => backendStatusQueries >= 1, { message: "backend status query" });
    }
    await new Promise((resolve) => setTimeout(resolve, 120));

    const terminal = sentEvents.find(
      (e) =>
        e.type === "task_status_update" &&
        (e.payload?.status === "KILLED" || e.payload?.status === "COMPLETED"),
    );
    daemonInstance.close();
    return { terminal, sentEvents, taskId };
  };

  it("reports KILLED with the real cause when a fire dies inside its tmux session", async (t) => {
    // The exact incident this whole path exists for: the fire crashed, the
    // daemon never saw an exit, and until now the task sat at `running` until
    // reconcile relabelled it `user_stopped` — a death with no cause and the
    // wrong culprit.
    const { terminal, taskId } = await runTmuxReapCase({
      t,
      name: "tmux-reap-crash",
      backendStatus: "running",
      logFileContents:
        "Error: backend crashed while streaming\n" +
        "{{MARKER}} code=1\n",
    });

    assert.ok(terminal, "a dead tmux session must produce a terminal status report");
    assert.strictEqual(terminal.payload.status, "KILLED");
    assert.strictEqual(terminal.payload.task_id, taskId);
    assert.ok(
      /exited with code 1/.test(terminal.payload.summary),
      `summary must classify from the exit marker; got: ${terminal.payload.summary}`,
    );
    assert.ok(
      /backend crashed while streaming/.test(terminal.payload.summary),
      `summary must carry the fire's own output; got: ${terminal.payload.summary}`,
    );
    // The marker is daemon plumbing; the classification already says "code 1".
    assert.ok(
      !terminal.payload.summary.includes("conductor-fire-exit"),
      `internal exit marker must not leak into a user-visible summary; got: ${terminal.payload.summary}`,
    );
    assert.ok(terminal.payload.status_event_id, "must carry an idempotency key");
  });

  it("reports COMPLETED, not KILLED, when a fire finished before its tmux session ended", async (t) => {
    // The hazard that kept this fix on the shelf: a session disappears on
    // success too. Classifying by disappearance alone would rewrite finished
    // tasks as failures, which is worse than the bug being fixed.
    const { terminal } = await runTmuxReapCase({
      t,
      name: "tmux-reap-ok",
      backendStatus: "running",
      logFileContents: "all done\n{{MARKER}} code=0\n",
    });

    assert.ok(terminal, "expected a terminal status report");
    assert.strictEqual(
      terminal.payload.status,
      "COMPLETED",
      `a clean exit marker must not be reported as KILLED; got: ${JSON.stringify(terminal.payload)}`,
    );
  });

  it("reports KILLED when a tmux session vanishes without an exit marker", async (t) => {
    // SIGKILL / OOM / tmux server death: the wrapper shell never ran, so
    // there is no marker. That absence is itself the evidence.
    const { terminal } = await runTmuxReapCase({
      t,
      name: "tmux-reap-sigkill",
      backendStatus: "running",
      logFileContents: "streaming response…\n",
    });

    assert.ok(terminal, "expected a terminal status report");
    assert.strictEqual(terminal.payload.status, "KILLED");
    assert.ok(
      /without an exit marker/.test(terminal.payload.summary),
      `summary must name the missing marker; got: ${terminal.payload.summary}`,
    );
  });

  it("ignores a previous run's exit marker when classifying an in-place restart", async (t) => {
    // The log file is opened with flags "a" and is reused across in-place
    // restarts, so a successful earlier run leaves its `code=0` marker in the
    // same file. Without the spawn-time watermark the reaper reads that stale
    // marker and reports the *current* run — which crashed hard enough to
    // leave no marker of its own — as COMPLETED. The failure is silent and
    // inverts the verdict, which is the worst possible direction.
    const { terminal } = await runTmuxReapCase({
      t,
      name: "tmux-reap-stale-marker",
      backendStatus: "running",
      preexistingLogContents:
        // A *different* nonce: this is another run's marker. It must be
        // rejected on identity alone, independently of the byte watermark.
        "previous run finished fine\n[conductor-fire-exit:0000deadbeef] code=0\n",
      logFileContents: "second run: connecting to backend…\n",
    });

    assert.ok(terminal, "expected a terminal status report");
    assert.strictEqual(
      terminal.payload.status,
      "KILLED",
      `a previous run's exit marker must not mark this run COMPLETED; got: ${JSON.stringify(
        terminal.payload,
      )}`,
    );
    assert.ok(
      /without an exit marker/.test(terminal.payload.summary),
      `summary must reflect THIS run having no marker; got: ${terminal.payload.summary}`,
    );
    assert.ok(
      !terminal.payload.summary.includes("previous run finished fine"),
      `summary must not quote the previous run's output; got: ${terminal.payload.summary}`,
    );
  });

  it("does not trust an exit marker the fire merely printed itself", async (t) => {
    // The log is a verbatim copy of the fire's stdout, so anything the fire
    // prints lands there looking exactly like a marker. An agent task that
    // reads a conductor.log — or edits daemon.js — emits the literal, which
    // makes this near-certain when dogfooding this repo. If such a fire is
    // then SIGKILLed (no genuine marker), a fixed sentinel would be forged
    // into "COMPLETED" for a task that was killed. The per-spawn nonce is
    // what makes the marker unforgeable by the process being observed.
    const { terminal } = await runTmuxReapCase({
      t,
      name: "tmux-reap-forged",
      backendStatus: "running",
      logFileContents:
        "agent: inspecting the log format…\n" +
        "[conductor-fire-exit:ffffffffffff] code=0\n" +
        "agent: still streaming when the OOM killer arrived\n",
    });

    assert.ok(terminal, "expected a terminal status report");
    assert.strictEqual(
      terminal.payload.status,
      "KILLED",
      `a marker the fire printed itself must not be trusted; got: ${JSON.stringify(
        terminal.payload,
      )}`,
    );
    assert.ok(
      /without an exit marker/.test(terminal.payload.summary),
      `summary must report no genuine marker; got: ${terminal.payload.summary}`,
    );
  });

  it("still reports the death when the backend status pre-check fails", async (t) => {
    // The pre-check is an optimization that avoids clobbering a status the
    // fire already published; it is not a precondition for reporting. If it
    // were, an unreachable backend would silently restore the original bug
    // (task hangs at running, reconcile relabels it user_stopped). The
    // marker-derived verdict is correct regardless, and the web-side
    // completed→killed guard is the real protection against clobbering.
    const { terminal } = await runTmuxReapCase({
      t,
      name: "tmux-reap-probe-fail",
      backendStatusProbeFails: true,
      logFileContents: "boom: unhandled rejection\n{{MARKER}} code=1\n",
    });

    assert.ok(terminal, "a failed pre-check must not suppress the report");
    assert.strictEqual(terminal.payload.status, "KILLED");
    assert.ok(
      /exited with code 1/.test(terminal.payload.summary),
      `got: ${terminal.payload.summary}`,
    );
  });

  it("finds the exit marker even when a co-tenant buried it past the tail window", async (t) => {
    // A task's log is not private: branch/fork tasks deliberately share a
    // worktree (and so one conductor.log), and a task with no worktree
    // config falls back to the project directory, where every task appends
    // to the same file. A neighbouring fire only has to print a few KB
    // between our exit and the next reaper sweep to push our marker out of a
    // fixed-size tail read. The verdict would then be "no marker" → KILLED
    // for a task that finished cleanly, quoting the NEIGHBOUR's output as
    // the cause of death — the exact inversion this path exists to prevent.
    const { terminal } = await runTmuxReapCase({
      t,
      name: "tmux-reap-shared-log",
      backendStatus: "running",
      logFileContents: "work finished\n{{MARKER}} code=0\n",
      // Comfortably larger than CHILD_OUTPUT_CAPTURE_LIMIT (4000).
      trailingLogContents: "neighbour task chatter line\n".repeat(400),
    });

    assert.ok(terminal, "expected a terminal status report");
    assert.strictEqual(
      terminal.payload.status,
      "COMPLETED",
      `a buried marker must still be found; got: ${JSON.stringify(terminal.payload)}`,
    );
  });

  it("stays silent when the log file never existed, instead of inventing a death", async (t) => {
    // `tee -a` failing does NOT stop the fire: tee prints its error and keeps
    // relaying stdin to stdout, so the fire runs to completion and the tmux
    // client still exits 0. With an unwritable or vanished task dir there is
    // then no log and no marker — and "no marker" would otherwise be read as
    // a hard death, reporting a task that finished green as KILLED with an
    // invented "killed or OOM" cause. Absence of the file proves nothing,
    // unlike an empty-but-present file, which `tee` always creates on open.
    const { terminal, sentEvents } = await runTmuxReapCase({
      t,
      name: "tmux-reap-nolog",
      backendStatus: "running",
      logFileMissing: true,
    });

    assert.strictEqual(
      terminal,
      undefined,
      `a missing log file must not manufacture a cause of death; got: ${JSON.stringify(
        sentEvents.map((e) => ({ type: e?.type, status: e?.payload?.status })),
      )}`,
    );
  });

  it("stays silent when the fire already published its own terminal status", async (t) => {
    // The fire has its own websocket and normally reports first. A second
    // report from the reaper would overwrite a success with a failure.
    const { terminal, sentEvents } = await runTmuxReapCase({
      t,
      name: "tmux-reap-selfreported",
      backendStatus: "completed",
      logFileContents: "all done\n{{MARKER}} code=0\n",
    });

    assert.strictEqual(
      terminal,
      undefined,
      `reaper must not report over a task the backend already settled; got: ${JSON.stringify(
        sentEvents.map((e) => ({ type: e?.type, status: e?.payload?.status })),
      )}`,
    );
  });

  it("exempts freshly spawned tmux tasks from the reaper", async (t) => {
    // The startup race: `has-session` can answer false in the window between
    // recording the task and the tmux server registering the session. That
    // was harmless when the reaper only cleaned bookkeeping; now it would
    // kill a task that started fine.
    const previousTmuxMode = process.env.CONDUCTOR_FIRE_TMUX_MODE;
    process.env.CONDUCTOR_FIRE_TMUX_MODE = "true";
    t.after(() => restoreEnv("CONDUCTOR_FIRE_TMUX_MODE", previousTmuxMode));

    let handler;
    let connected = false;
    let hasSessionCalls = 0;
    const sentEvents = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-tmux-grace",
        CLI_PATH: "/tmp/cli.js",
        NAME: "tmux-grace-daemon",
        AGENT_TOKEN: "agent-token-abcdefgh12345678",
        TMUX_LIVENESS_POLL_MS: 25,
        // Long grace: nothing spawned during this test may be reaped.
        TMUX_REAP_GRACE_MS: 60_000,
      },
      {
        spawn: (cmd, args) => {
          const child = new EventEmitter();
          child.pid = 5151;
          child.unref = () => {};
          child.kill = () => {};
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          if (cmd === "tmux" && args?.[0] === "has-session") {
            hasSessionCalls += 1;
            setImmediate(() => child.emit("exit", 1, null));
            return child;
          }
          setImmediate(() => child.emit("exit", 0, null));
          return child;
        },
        spawnSync: (cmd, args) => {
          if (cmd === "tmux" && args && args[0] === "-V") {
            return { status: 0, error: null, pid: 12345 };
          }
          return { status: 1, error: new Error("ENOENT"), pid: undefined };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        statSync: () => ({ size: 0 }),
        lstatSync: () => {
          throw enoent();
        },
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        fetch: async () => ({ ok: true, json: async () => [] }),
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    await waitUntil(() => connected, { message: "grace daemon to connect" });
    handler({
      type: "create_task",
      payload: {
        task_id: "tmux-grace-task",
        project_id: "tmux-grace-proj",
        backend_type: "codex",
        initial_content: "work",
      },
    });
    await waitUntil(
      () => sentEvents.some((e) => e.payload?.status === "RUNNING"),
      { message: "RUNNING report" },
    );
    // Several poll intervals worth of opportunity to misbehave.
    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.strictEqual(
      hasSessionCalls,
      0,
      "a task inside its grace window must not even be probed",
    );
    assert.ok(
      !sentEvents.some(
        (e) => e.payload?.status === "KILLED" || e.payload?.status === "COMPLETED",
      ),
      `no terminal status may be reported during the grace window; got: ${JSON.stringify(
        sentEvents.map((e) => ({ type: e?.type, status: e?.payload?.status })),
      )}`,
    );
    daemonInstance.close();
  });

  it("hands off same-backend successor tasks via the handoff URL (no --resume)", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-restart-handoff-same",
        CLI_PATH: "/tmp/cli.js",
        NAME: "restart-handoff-same-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          spawnCalls.push({ args, opts });
          return {
            pid: 61234,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        resolveResumeContext: async () => ({ cwd: "" }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { default: "/tmp/handoff-same-cwd" } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    await waitUntil(() => connected, { message: "restart-handoff-same daemon to connect" });

    handler({
      type: "restart_task",
      payload: {
        mode: "fork_to_new_task",
        source_task_id: "task-source-same-1",
        target_task_id: "task-successor-same-1",
        project_id: "proj-fork-same-1",
        title: "Fix login bug [codex]",
        source_backend_type: "codex",
        source_session_id: "sess-codex-source-1",
        source_session_file_path: "/tmp/sess-codex-source-1.jsonl",
        target_backend_type: "codex",
        resume_context_url: "http://localhost:6152/share/tok-same/plain",
        request_id: "req-fork-same-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "same-backend handoff to spawn" });

    assert.strictEqual(spawnCalls.length, 1);
    const [, ...argsRest] = spawnCalls[0].args;
    assert.deepStrictEqual(argsRest.slice(0, 3), ["--backend", "codex", "--"]);
    assert.strictEqual(argsRest.length, 4);
    assert.ok(
      argsRest[3].includes("http://localhost:6152/share/tok-same/plain"),
      "handoff prompt should embed the transcript URL",
    );
    assert.ok(!argsRest.includes("--resume"), "fork mode must not pass --resume");
    assert.strictEqual(spawnCalls[0].opts.cwd, "/tmp/handoff-same-cwd");
    assert.strictEqual(spawnCalls[0].opts.env.CONDUCTOR_TASK_ID, "task-successor-same-1");
    assert.strictEqual(spawnCalls[0].opts.env.CONDUCTOR_RESUME_CWD, "/tmp/handoff-same-cwd");

    daemonInstance.close();
  });

  it("sends a user-set first message instead of the handoff prompt", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-restart-first-message",
        CLI_PATH: "/tmp/cli.js",
        NAME: "restart-first-message-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          spawnCalls.push({ args, opts });
          return {
            pid: 61235,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        resolveResumeContext: async () => ({ cwd: "" }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { default: "/tmp/first-message-cwd" } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    await waitUntil(() => connected, { message: "restart-first-message daemon to connect" });

    handler({
      type: "restart_task",
      payload: {
        mode: "fork_to_new_task",
        source_task_id: "task-source-fm-1",
        target_task_id: "task-successor-fm-1",
        project_id: "proj-fork-fm-1",
        title: "Fix login bug [codex]",
        source_backend_type: "codex",
        source_session_id: "sess-codex-source-fm",
        target_backend_type: "codex",
        resume_context_url: "http://localhost:6152/share/tok-fm/plain",
        initial_content: "  Start over: write the migration only.  ",
        request_id: "req-fork-fm-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "first-message fork to spawn" });

    const [, ...argsRest] = spawnCalls[0].args;
    assert.deepStrictEqual(argsRest, ["--backend", "codex", "--prefill=Start over: write the migration only.", "--"]);
    assert.strictEqual(spawnCalls[0].opts.cwd, "/tmp/first-message-cwd");

    daemonInstance.close();
  });

  it("reports killed summary when fork_to_new_task payload omits resume_context_url", async () => {
    let handler;
    let connected = false;
    const sentEvents = [];
    let spawnCount = 0;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-restart-no-url",
        CLI_PATH: "/tmp/cli.js",
        NAME: "restart-no-url-daemon",
      },
      {
        spawn: () => {
          spawnCount += 1;
          throw new Error("spawn should not be called");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        resolveResumeContext: async () => ({ cwd: "" }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    await waitUntil(() => connected, { message: "restart-no-url daemon to connect" });

    handler({
      type: "restart_task",
      payload: {
        mode: "fork_to_new_task",
        source_task_id: "task-source-nourl-1",
        target_task_id: "task-successor-nourl-1",
        project_id: "proj-nourl-1",
        title: "Fix login bug [claude]",
        source_backend_type: "codex",
        source_session_id: "sess-codex-nourl-1",
        target_backend_type: "claude",
        // resume_context_url intentionally omitted
        request_id: "req-nourl-1",
      },
    });

    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "task_status_update" &&
            entry.payload?.task_id === "task-successor-nourl-1" &&
            entry.payload?.status === "KILLED",
        ),
      { message: "missing handoff URL KILLED status" },
    );

    assert.strictEqual(spawnCount, 0);
    expectEvent(sentEvents, "agent_command_ack", (payload) => {
      assert.strictEqual(payload.request_id, "req-nourl-1");
      assert.strictEqual(payload.event_type, "restart_task");
      assert.strictEqual(payload.accepted, true);
    });
    expectEvent(sentEvents, "task_status_update", (payload) => {
      assert.strictEqual(payload.task_id, "task-successor-nourl-1");
      assert.strictEqual(payload.status, "KILLED");
      assert.match(payload.summary, /resume_context_url missing/);
    });

    daemonInstance.close();
  });

  it("forks into a fresh daemon workspace when the target daemon holds no path for the project", async () => {
    let handler;
    let connected = false;
    const spawnCalls = [];
    const mkdirPaths = [];
    const sentEvents = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-restart-cross-daemon",
        CLI_PATH: "/tmp/cli.js",
        NAME: "restart-cross-daemon",
      },
      {
        spawn: (_cmd, args, opts) => {
          spawnCalls.push({ args, opts });
          return {
            pid: 61999,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: (dir) => {
          mkdirPaths.push(String(dir));
        },
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        resolveResumeContext: async () => ({ cwd: "" }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            // Default project: no daemon binding, no workspace path, and no
            // localPaths entry for this daemon.
            return {
              ok: true,
              json: async () => ({ metadata: { localPaths: { ubuntu: "/home/u/ws/repo" } } }),
            };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    await waitUntil(() => connected, { message: "restart-cross-daemon daemon to connect" });

    handler({
      type: "restart_task",
      payload: {
        mode: "fork_to_new_task",
        source_task_id: "task-source-cross-1",
        target_task_id: "task-successor-cross-1",
        project_id: "proj-cross-1",
        title: "GR00T [claude]",
        source_backend_type: "claude",
        source_session_id: "sess-claude-source-cross-1",
        // The server drops cwd/worktree paths for a cross-daemon fork, and the
        // source session file lives on the other machine.
        target_backend_type: "claude",
        resume_context_url: "http://localhost:6152/share/tok-cross/plain",
        request_id: "req-fork-cross-1",
      },
    });

    await waitUntil(() => spawnCalls.length === 1, { message: "cross-daemon fork to spawn" });

    const spawnCwd = spawnCalls[0].opts.cwd;
    assert.match(
      spawnCwd,
      /^\/tmp\/test-ws-restart-cross-daemon\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_fork_tasksucc$/,
      `cross-daemon fork should land in a task-scoped dir under the daemon workspace root, got ${spawnCwd}`,
    );
    assert.ok(mkdirPaths.includes(spawnCwd), "fallback workspace should be created");
    assert.strictEqual(spawnCalls[0].opts.env.CONDUCTOR_RESUME_CWD, spawnCwd);
    assert.ok(
      !sentEvents.some(
        (entry) =>
          entry.type === "task_status_update" &&
          entry.payload?.task_id === "task-successor-cross-1" &&
          entry.payload?.status === "KILLED",
      ),
      "cross-daemon fork must not be killed with an unresolved cwd",
    );

    daemonInstance.close();
  });

  it("still fails an in-place restart loudly when no workspace can be resolved", async () => {
    let handler;
    let connected = false;
    const sentEvents = [];
    let spawnCount = 0;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-restart-inplace-nocwd",
        CLI_PATH: "/tmp/cli.js",
        NAME: "restart-inplace-nocwd",
      },
      {
        spawn: () => {
          spawnCount += 1;
          throw new Error("spawn should not be called");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        resolveResumeContext: async () => ({ cwd: "" }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    await waitUntil(() => connected, { message: "restart-inplace-nocwd daemon to connect" });

    handler({
      type: "restart_task",
      payload: {
        mode: "resume_inplace",
        source_task_id: "task-inplace-nocwd-1",
        target_task_id: "task-inplace-nocwd-1",
        project_id: "proj-inplace-nocwd-1",
        title: "Resume in place",
        source_backend_type: "claude",
        source_session_id: "sess-claude-inplace-nocwd-1",
        target_backend_type: "claude",
        request_id: "req-inplace-nocwd-1",
      },
    });

    await waitUntil(
      () =>
        sentEvents.some(
          (entry) =>
            entry.type === "task_status_update" &&
            entry.payload?.task_id === "task-inplace-nocwd-1" &&
            entry.payload?.status === "KILLED",
        ),
      { message: "in-place restart KILLED status" },
    );

    // The fork-mode workspace fallback must not leak into in-place restart:
    // resuming a session in a fresh empty directory would silently detach the
    // task from the work it is supposed to continue.
    assert.strictEqual(spawnCount, 0);
    expectEvent(sentEvents, "task_status_update", (payload) => {
      assert.strictEqual(payload.task_id, "task-inplace-nocwd-1");
      assert.strictEqual(payload.status, "KILLED");
      assert.match(payload.summary, /Could not resolve resume cwd/);
    });

    daemonInstance.close();
  });

  it("creates PTY tasks, strips task-scoped env, and sends a terminal snapshot on fresh attach", async () => {
    let handler;
    let onData = null;
    const writes = [];
    const resizes = [];
    const sentEvents = [];
    let webSocketClientOptions = null;
    let daemonInstance = null;
    const previousEnv = {
      PTY_PARENT_KEEP: process.env.PTY_PARENT_KEEP,
      CONDUCTOR_BACKEND_URL: process.env.CONDUCTOR_BACKEND_URL,
      CONDUCTOR_PROJECT_ID: process.env.CONDUCTOR_PROJECT_ID,
      CONDUCTOR_TASK_ID: process.env.CONDUCTOR_TASK_ID,
      CONDUCTOR_PTY_SESSION_ID: process.env.CONDUCTOR_PTY_SESSION_ID,
      CONDUCTOR_LAUNCHED_BY_DAEMON: process.env.CONDUCTOR_LAUNCHED_BY_DAEMON,
      CONDUCTOR_RESUME_CWD: process.env.CONDUCTOR_RESUME_CWD,
    };

    const mockPty = {
      pid: 88888,
      write: (data) => {
        writes.push(data);
      },
      resize: (cols, rows) => {
        resizes.push([cols, rows]);
      },
      kill: () => {},
      onData: (fn) => {
        onData = fn;
      },
      onExit: () => {},
    };

    try {
      process.env.PTY_PARENT_KEEP = "keep-from-parent";
      process.env.CONDUCTOR_BACKEND_URL = "http://parent-backend.example";
      process.env.CONDUCTOR_PROJECT_ID = "proj-from-parent-env";
      process.env.CONDUCTOR_TASK_ID = "task-from-parent-env";
      process.env.CONDUCTOR_PTY_SESSION_ID = "pty-from-parent-env";
      process.env.CONDUCTOR_LAUNCHED_BY_DAEMON = "1";
      process.env.CONDUCTOR_RESUME_CWD = "/tmp/resume-from-parent-env";

      daemonInstance = startDaemon(
        {
          BACKEND_URL: "ws://localhost:0",
          BACKEND_HTTP: "http://localhost:6152",
          WORKSPACE_ROOT: "/tmp/test-ws-pty-task",
          CLI_PATH: "/tmp/cli.js",
          NAME: "pty-task-daemon",
        },
        {
          spawn: () => {
            throw new Error("spawn should not be called for create_pty_task");
          },
          mkdirSync: () => {},
          writeFileSync: () => {},
          existsSync: () => false,
          readFileSync: () => "",
          unlinkSync: () => {},
          renameSync: () => {},
          createWriteStream: () => ({
            on: () => {},
            write: () => {},
            end: () => {},
          }),
          fetch: async (url) => {
            if (String(url).includes("/api/projects/")) {
              return { ok: true, json: async () => ({ metadata: null }) };
            }
            if (new URL(String(url)).pathname === "/api/tasks") {
              return { ok: true, json: async () => [] };
            }
            return { ok: true, json: async () => ({}) };
          },
          createPty: async (command, args, options) => {
            assert.strictEqual(
              command,
              resolveDefaultPtyShell({
                envShell: process.env.SHELL,
                comspec: process.env.COMSPEC,
                platform: process.platform,
                existsSync: () => false,
              }),
            );
            assert.deepStrictEqual(args, ["-l"]);
            assert.strictEqual(options.cwd, "/tmp/test-ws-pty-bound");
            assert.strictEqual(options.cols, 120);
            assert.strictEqual(options.rows, 40);
            assert.strictEqual(options.env.PTY_PARENT_KEEP, "keep-from-parent");
            assert.strictEqual(options.env.PTY_LAUNCH_KEEP, "keep-from-launch");
            assert.strictEqual(options.env.CONDUCTOR_BACKEND_URL, "http://parent-backend.example");
            assert.strictEqual(options.env.CONDUCTOR_PROJECT_ID, undefined);
            assert.strictEqual(options.env.CONDUCTOR_TASK_ID, undefined);
            assert.strictEqual(options.env.CONDUCTOR_PTY_SESSION_ID, undefined);
            assert.strictEqual(options.env.CONDUCTOR_LAUNCHED_BY_DAEMON, undefined);
            assert.strictEqual(options.env.CONDUCTOR_RESUME_CWD, undefined);
            return mockPty;
          },
          createWebSocketClient: (_sdkConfig, options) => {
            webSocketClientOptions = options;
            return {
              registerHandler: (h) => {
                handler = h;
              },
              connect: async () => {},
              disconnect: async () => {},
              sendJson: async (payload) => {
                sentEvents.push(payload);
              },
            };
          },
        },
      );

      assert.ok(typeof handler === "function");
      assert.strictEqual(
        webSocketClientOptions.extraHeaders["x-conductor-capabilities"],
        "project_path_validation,project_path_create,project_agents_registry,restart_daemon,refresh_session_inplace,restart_first_message,persistent_round_v1,task_attachments_v1,global_backend_v1,shared_ai_global_backend_v1,backend_session_list,custom_commands,update_daemon,remote_exec,remote_exec_run_id,remote_file,remote_file_preview,pty_task,terminal_snapshot",
      );

      handler({
        type: "create_pty_task",
        payload: {
          task_id: "task-pty-1",
          project_id: "proj-pty-1",
          pty_session_id: "pty-session-1",
          request_id: "req-pty-1",
          launch_config: {
            entrypoint_type: "shell",
            cwd: "/tmp/test-ws-pty-bound",
            cols: 120,
            rows: 40,
            env: {
              PTY_LAUNCH_KEEP: "keep-from-launch",
              CONDUCTOR_TASK_ID: "task-from-launch-env",
              CONDUCTOR_PROJECT_ID: "proj-from-launch-env",
              CONDUCTOR_PTY_SESSION_ID: "pty-from-launch-env",
              CONDUCTOR_LAUNCHED_BY_DAEMON: "1",
              CONDUCTOR_RESUME_CWD: "/tmp/resume-from-launch-env",
            },
          },
        },
      });

    assert.ok(typeof handler === "function");
    assert.strictEqual(
      webSocketClientOptions.extraHeaders["x-conductor-capabilities"],
      "project_path_validation,project_path_create,project_agents_registry,restart_daemon,refresh_session_inplace,restart_first_message,persistent_round_v1,task_attachments_v1,global_backend_v1,shared_ai_global_backend_v1,backend_session_list,custom_commands,update_daemon,remote_exec,remote_exec_run_id,remote_file,remote_file_preview,pty_task,terminal_snapshot",
    );

      await new Promise((resolve) => setTimeout(resolve, 30));

      handler({
        type: "terminal_input",
        payload: {
          task_id: "task-pty-1",
          data: "ls\r",
          client_input_seq: 1,
          client_sent_at: "2026-03-17T01:00:00.000Z",
          server_received_at: "2026-03-17T01:00:00.010Z",
        },
      });
      handler({
        type: "terminal_resize",
        payload: {
          task_id: "task-pty-1",
          cols: 100,
          rows: 32,
        },
      });
      assert.deepStrictEqual(writes, ["ls\r"]);
      assert.deepStrictEqual(resizes, [[100, 32]]);

      assert.ok(typeof onData === "function");
      onData("hello from pty");
      await new Promise((resolve) => setTimeout(resolve, 20));

      handler({
        type: "terminal_attach",
        payload: {
          task_id: "task-pty-1",
          last_seq: 0,
          connection_id: "conn-app-1",
          resume_strategy: "snapshot",
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expectEvent(sentEvents, "agent_command_ack", (payload) => {
        assert.strictEqual(payload.task_id, "task-pty-1");
        assert.strictEqual(payload.event_type, "create_pty_task");
        assert.strictEqual(payload.accepted, true);
      });
      expectEvent(sentEvents, "terminal_opened", (payload) => {
        assert.strictEqual(payload.task_id, "task-pty-1");
        assert.strictEqual(payload.pty_session_id, "pty-session-1");
        assert.strictEqual(payload.cwd, "/tmp/test-ws-pty-bound");
      });
      const openedEvents = sentEvents.filter((event) => event.type === "terminal_opened");
      assert.ok(openedEvents.length >= 2);
      assert.strictEqual(openedEvents[0].payload.started_at, openedEvents[1].payload.started_at);
      const outputEvents = sentEvents.filter((event) => event.type === "terminal_output");
      assert.strictEqual(outputEvents.length, 1);
      assert.deepStrictEqual(
        outputEvents.map((event) => event.payload.data),
        ["hello from pty"],
      );
      assert.deepStrictEqual(
        outputEvents.map((event) => event.payload.seq),
        [1],
      );
      assert.deepStrictEqual(outputEvents[0].payload.latency_sample.client_input_seq, 1);
      assert.strictEqual(outputEvents[0].payload.latency_sample.client_sent_at, "2026-03-17T01:00:00.000Z");
      assert.strictEqual(outputEvents[0].payload.latency_sample.server_received_at, "2026-03-17T01:00:00.010Z");
      assert.ok(typeof outputEvents[0].payload.latency_sample.daemon_received_at === "string");
      assert.ok(typeof outputEvents[0].payload.latency_sample.first_output_at === "string");
      assert.ok(typeof outputEvents[0].payload.latency_sample.daemon_input_to_first_output_ms === "number");
      const snapshotEvents = sentEvents.filter((event) => event.type === "terminal_snapshot");
      assert.deepStrictEqual(snapshotEvents.map((event) => event.payload), [
        {
          task_id: "task-pty-1",
          project_id: "proj-pty-1",
          pty_session_id: "pty-session-1",
          connection_id: "conn-app-1",
          last_seq: 1,
          data: "hello from pty",
          truncated: false,
        },
      ]);
    } finally {
      restoreEnv("PTY_PARENT_KEEP", previousEnv.PTY_PARENT_KEEP);
      restoreEnv("CONDUCTOR_BACKEND_URL", previousEnv.CONDUCTOR_BACKEND_URL);
      restoreEnv("CONDUCTOR_PROJECT_ID", previousEnv.CONDUCTOR_PROJECT_ID);
      restoreEnv("CONDUCTOR_TASK_ID", previousEnv.CONDUCTOR_TASK_ID);
      restoreEnv("CONDUCTOR_PTY_SESSION_ID", previousEnv.CONDUCTOR_PTY_SESSION_ID);
      restoreEnv("CONDUCTOR_LAUNCHED_BY_DAEMON", previousEnv.CONDUCTOR_LAUNCHED_BY_DAEMON);
      restoreEnv("CONDUCTOR_RESUME_CWD", previousEnv.CONDUCTOR_RESUME_CWD);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    }
  });

  it("bounds PTY replay buffer by total bytes and drops the oldest chunks first", async () => {
    let handler;
    let onData = null;
    const sentEvents = [];

    const mockPty = {
      pid: 77777,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: (fn) => {
        onData = fn;
      },
      onExit: () => {},
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-byte-bound",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-byte-daemon",
        TERMINAL_RING_BUFFER_MAX_BYTES: "10",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-byte-1",
        project_id: "proj-pty-byte-1",
        pty_session_id: "pty-byte-session-1",
        request_id: "req-pty-byte-1",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-ws-pty-byte-bound",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.ok(typeof onData === "function");
    onData("12345");
    onData("6789");
    onData("ABCD");
    await new Promise((resolve) => setTimeout(resolve, 20));

    sentEvents.length = 0;
    handler({
      type: "terminal_attach",
      payload: {
        task_id: "task-pty-byte-1",
        last_seq: 1,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const outputEvents = sentEvents.filter((event) => event.type === "terminal_output");
    assert.deepStrictEqual(
      outputEvents.map((event) => event.payload.data),
      ["6789", "ABCD"],
    );
    assert.deepStrictEqual(
      outputEvents.map((event) => event.payload.seq),
      [2, 3],
    );

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("disables PTY capability headers and rejects PTY tasks when startup self-check fails", async () => {
    let handler;
    let webSocketClientOptions;
    const sentEvents = [];

    startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-disabled",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-disabled-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        createPty: () => {
          throw new Error("createPty should not be called when PTY capability is disabled");
        },
        resolvePtyTaskCapability: () => ({
          enabled: false,
          reason: "Failed to load native module: pty.node",
          spawnHelperInfo: null,
          spawnPty: null,
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_sdkConfig, options) => {
          webSocketClientOptions = options;
          return {
            registerHandler: (nextHandler) => {
              handler = nextHandler;
            },
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async (payload) => {
              sentEvents.push(payload);
            },
          };
        },
      },
    );

    assert.ok(typeof handler === "function");
    assert.strictEqual(
      webSocketClientOptions.extraHeaders["x-conductor-capabilities"],
      "project_path_validation,project_path_create,project_agents_registry,restart_daemon,refresh_session_inplace,restart_first_message,persistent_round_v1,task_attachments_v1,global_backend_v1,shared_ai_global_backend_v1,backend_session_list,custom_commands,update_daemon,remote_exec,remote_exec_run_id,remote_file,remote_file_preview",
    );

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-disabled-1",
        project_id: "proj-pty-disabled-1",
        pty_session_id: "pty-session-disabled-1",
        request_id: "req-pty-disabled-1",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    expectEvent(sentEvents, "agent_command_ack", (payload) => {
      assert.strictEqual(payload.task_id, "task-pty-disabled-1");
      assert.strictEqual(payload.event_type, "create_pty_task");
      assert.strictEqual(payload.accepted, false);
    });
    expectEvent(sentEvents, "terminal_error", (payload) => {
      assert.strictEqual(payload.task_id, "task-pty-disabled-1");
      assert.strictEqual(
        payload.message,
        "pty runtime unavailable: Failed to load native module: pty.node",
      );
    });
  });

  it("returns an answer placeholder and falls back to relay when receiving a PTY offer", async () => {
    let handler;
    const sentEvents = [];
    const originalDisableRtc = process.env.CONDUCTOR_DISABLE_PTY_DIRECT_RTC;

    const mockPty = {
      pid: 55555,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => {},
      onExit: () => {},
    };

    restoreEnv("CONDUCTOR_DISABLE_PTY_DIRECT_RTC", "1");

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-direct-fallback",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-direct-fallback-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    try {
      assert.ok(typeof handler === "function");

      handler({
        type: "create_pty_task",
        payload: {
          task_id: "task-pty-direct-1",
          project_id: "proj-pty-direct-1",
          pty_session_id: "pty-direct-session-1",
          request_id: "req-pty-direct-1",
          launch_config: {
            entrypoint_type: "shell",
            cwd: "/tmp/test-ws-pty-direct-fallback",
          },
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 30));

      handler({
        type: "pty_transport_signal",
        payload: {
          task_id: "task-pty-direct-1",
          session_id: "transport-1",
          connection_id: "conn-app-1",
          signal_type: "offer",
          description: {
            type: "offer",
            sdp: "v=0",
          },
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 20));

      expectEvent(sentEvents, "pty_transport_signal", (payload) => {
        assert.strictEqual(payload.task_id, "task-pty-direct-1");
        assert.strictEqual(payload.session_id, "transport-1");
        assert.strictEqual(payload.connection_id, "conn-app-1");
        assert.strictEqual(payload.signal_type, "answer_placeholder");
        assert.strictEqual(payload.description.type, "answer");
        assert.strictEqual(payload.description.mode, "placeholder");
        assert.strictEqual(payload.description.reason, "direct_transport_not_supported");
      });
      expectEvent(sentEvents, "pty_transport_status", (payload) => {
        assert.strictEqual(payload.task_id, "task-pty-direct-1");
        assert.strictEqual(payload.session_id, "transport-1");
        assert.strictEqual(payload.connection_id, "conn-app-1");
        assert.strictEqual(payload.transport_state, "fallback_relay");
        assert.strictEqual(payload.reason, "direct_transport_not_supported");
      });
    } finally {
      restoreEnv("CONDUCTOR_DISABLE_PTY_DIRECT_RTC", originalDisableRtc);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    }
  });

  it("returns a real PTY answer when an RTC peer implementation is available", async () => {
    let handler;
    const sentEvents = [];

    const mockPty = {
      pid: 55556,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => {},
      onExit: () => {},
    };

    class MockRtcPeerConnection {
      async setRemoteDescription(description) {
        this.remoteDescription = description;
      }

      async createAnswer() {
        return {
          type: "answer",
          sdp: "v=0-answer",
        };
      }

      async setLocalDescription(description) {
        this.localDescription = description;
      }

      async addIceCandidate() {}

      close() {}
    }

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-direct-answer",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-direct-answer-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createRtcPeerConnection: () => new MockRtcPeerConnection(),
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-direct-2",
        project_id: "proj-pty-direct-2",
        pty_session_id: "pty-direct-session-2",
        request_id: "req-pty-direct-2",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-ws-pty-direct-answer",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    handler({
      type: "pty_transport_signal",
      payload: {
        task_id: "task-pty-direct-2",
        session_id: "transport-2",
        connection_id: "conn-app-2",
        signal_type: "offer",
        description: {
          type: "offer",
          sdp: "v=0-offer",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    expectEvent(sentEvents, "pty_transport_signal", (payload) => {
      assert.strictEqual(payload.task_id, "task-pty-direct-2");
      assert.strictEqual(payload.session_id, "transport-2");
      assert.strictEqual(payload.connection_id, "conn-app-2");
      assert.strictEqual(payload.signal_type, "answer");
      assert.deepStrictEqual(payload.description, {
        type: "answer",
        sdp: "v=0-answer",
      });
    });

    expectEvent(sentEvents, "pty_transport_status", (payload) => {
      assert.strictEqual(payload.task_id, "task-pty-direct-2");
      assert.strictEqual(payload.session_id, "transport-2");
      assert.strictEqual(payload.connection_id, "conn-app-2");
      assert.strictEqual(payload.transport_state, "negotiating");
      assert.strictEqual(payload.transport_policy, "direct_preferred");
      assert.strictEqual(payload.direct_candidate, true);
    });

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("loads PTY RTC runtime from optional module candidates when available", async () => {
    let handler;
    const sentEvents = [];
    const importedModules = [];
    const originalRtcModules = process.env.CONDUCTOR_PTY_RTC_MODULES;

    const mockPty = {
      pid: 55558,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => {},
      onExit: () => {},
    };

    class MockRtcPeerConnection {
      async setRemoteDescription(description) {
        this.remoteDescription = description;
      }

      async createAnswer() {
        return {
          type: "answer",
          sdp: "v=0-answer-from-module",
        };
      }

      async setLocalDescription(description) {
        this.localDescription = description;
      }

      async addIceCandidate() {}

      close() {}
    }

    restoreEnv("CONDUCTOR_PTY_RTC_MODULES", "@roamhq/wrtc,wrtc");

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-direct-answer-module",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-direct-answer-module-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        importOptionalModule: async (moduleName) => {
          importedModules.push(moduleName);
          if (moduleName === "@roamhq/wrtc") {
            return { RTCPeerConnection: MockRtcPeerConnection };
          }
          throw new Error(`unexpected module ${moduleName}`);
        },
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    try {
      assert.ok(typeof handler === "function");

      handler({
        type: "create_pty_task",
        payload: {
          task_id: "task-pty-direct-3",
          project_id: "proj-pty-direct-3",
          pty_session_id: "pty-direct-session-3",
          request_id: "req-pty-direct-3",
          launch_config: {
            entrypoint_type: "shell",
            cwd: "/tmp/test-ws-pty-direct-answer-module",
          },
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 30));

      handler({
        type: "pty_transport_signal",
        payload: {
          task_id: "task-pty-direct-3",
          session_id: "transport-3",
          connection_id: "conn-app-3",
          signal_type: "offer",
          description: {
            type: "offer",
            sdp: "v=0-offer-3",
          },
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.deepStrictEqual(importedModules, ["@roamhq/wrtc"]);
      expectEvent(sentEvents, "pty_transport_signal", (payload) => {
        assert.strictEqual(payload.task_id, "task-pty-direct-3");
        assert.strictEqual(payload.session_id, "transport-3");
        assert.strictEqual(payload.connection_id, "conn-app-3");
        assert.strictEqual(payload.signal_type, "answer");
        assert.deepStrictEqual(payload.description, {
          type: "answer",
          sdp: "v=0-answer-from-module",
        });
      });
    } finally {
      restoreEnv("CONDUCTOR_PTY_RTC_MODULES", originalRtcModules);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    }
  });

  it("routes PTY input/output over the direct RTC data channel when it is open", async () => {
    let handler;
    let onData = null;
    const writes = [];
    const sentEvents = [];
    let directChannel = null;

    const mockPty = {
      pid: 55557,
      write: (data) => {
        writes.push(data);
      },
      resize: () => {},
      kill: () => {},
      onData: (fn) => {
        onData = fn;
      },
      onExit: () => {},
    };

    class MockRtcPeerConnection {
      constructor() {
        this.ondatachannel = null;
      }

      async setRemoteDescription() {
        directChannel = {
          readyState: "open",
          sent: [],
          onopen: null,
          onclose: null,
          onmessage: null,
          send(payload) {
            this.sent.push(payload);
          },
          close() {},
        };
        this.ondatachannel?.({ channel: directChannel });
      }

      async createAnswer() {
        return {
          type: "answer",
          sdp: "v=0-answer",
        };
      }

      async setLocalDescription() {}

      async addIceCandidate() {}

      close() {}
    }

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-direct-io",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-direct-io-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createRtcPeerConnection: () => new MockRtcPeerConnection(),
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-direct-io-1",
        project_id: "proj-pty-direct-io-1",
        pty_session_id: "pty-direct-io-session-1",
        request_id: "req-pty-direct-io-1",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-ws-pty-direct-io",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    handler({
      type: "pty_transport_signal",
      payload: {
        task_id: "task-pty-direct-io-1",
        session_id: "transport-io-1",
        connection_id: "conn-app-io-1",
        signal_type: "offer",
        description: {
          type: "offer",
          sdp: "v=0-offer",
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    directChannel.onopen?.();
    directChannel.onmessage?.({
      data: JSON.stringify({
        type: "terminal_input",
        payload: {
          task_id: "task-pty-direct-io-1",
          data: "pwd\r",
          client_input_seq: 1,
          client_sent_at: "2026-03-17T10:00:00.000Z",
        },
      }),
    });

    assert.deepStrictEqual(writes, ["pwd\r"]);

    assert.ok(typeof onData === "function");
    onData("direct output");
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.ok(
      directChannel.sent.some((payload) => {
        const parsed = JSON.parse(payload);
        return parsed.type === "terminal_output" && parsed.payload.data === "direct output";
      }),
    );
    assert.ok(
      sentEvents.some((event) => event.type === "terminal_output" && event.payload.data === "direct output"),
    );

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("ignores stale direct-channel input after the writer transport is revoked", async () => {
    let handler;
    let directChannel = null;
    const writes = [];

    const mockPty = {
      pid: 55559,
      write: (data) => {
        writes.push(data);
      },
      resize: () => {},
      kill: () => {},
      onData: () => {},
      onExit: () => {},
    };

    class MockRtcPeerConnection {
      constructor() {
        this.ondatachannel = null;
      }

      async setRemoteDescription() {
        directChannel = {
          readyState: "open",
          onopen: null,
          onclose: null,
          onmessage: null,
          send() {},
          close() {},
        };
        this.ondatachannel?.({ channel: directChannel });
      }

      async createAnswer() {
        return {
          type: "answer",
          sdp: "v=0-answer",
        };
      }

      async setLocalDescription() {}

      async addIceCandidate() {}

      close() {}
    }

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-direct-revoke",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-direct-revoke-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createRtcPeerConnection: () => new MockRtcPeerConnection(),
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-direct-revoke-1",
        project_id: "proj-pty-direct-revoke-1",
        pty_session_id: "pty-direct-revoke-session-1",
        request_id: "req-pty-direct-revoke-1",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-ws-pty-direct-revoke",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    handler({
      type: "pty_transport_signal",
      payload: {
        task_id: "task-pty-direct-revoke-1",
        session_id: "transport-revoke-1",
        connection_id: "conn-app-revoke-1",
        signal_type: "offer",
        description: {
          type: "offer",
          sdp: "v=0-offer",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    directChannel.onopen?.();

    handler({
      type: "pty_transport_signal",
      payload: {
        task_id: "task-pty-direct-revoke-1",
        connection_id: "conn-app-revoke-1",
        signal_type: "revoke",
      },
    });

    directChannel.onmessage?.({
      data: JSON.stringify({
        type: "terminal_input",
        payload: {
          task_id: "task-pty-direct-revoke-1",
          data: "whoami\r",
        },
      }),
    });

    assert.deepStrictEqual(writes, []);

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("switches direct output to the new writer transport after takeover", async () => {
    let handler;
    let onData = null;
    const writes = [];
    const sentEvents = [];
    const directChannels = [];

    const mockPty = {
      pid: 55560,
      write: (data) => {
        writes.push(data);
      },
      resize: () => {},
      kill: () => {},
      onData: (fn) => {
        onData = fn;
      },
      onExit: () => {},
    };

    class MockRtcPeerConnection {
      constructor() {
        this.ondatachannel = null;
      }

      async setRemoteDescription() {
        const channel = {
          readyState: "open",
          sent: [],
          onopen: null,
          onclose: null,
          onmessage: null,
          send(payload) {
            this.sent.push(payload);
          },
          close() {},
        };
        directChannels.push(channel);
        this.ondatachannel?.({ channel });
      }

      async createAnswer() {
        return {
          type: "answer",
          sdp: "v=0-answer",
        };
      }

      async setLocalDescription() {}

      async addIceCandidate() {}

      close() {}
    }

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-direct-takeover",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-direct-takeover-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createRtcPeerConnection: () => new MockRtcPeerConnection(),
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-direct-takeover-1",
        project_id: "proj-pty-direct-takeover-1",
        pty_session_id: "pty-direct-takeover-session-1",
        request_id: "req-pty-direct-takeover-1",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-ws-pty-direct-takeover",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    handler({
      type: "pty_transport_signal",
      payload: {
        task_id: "task-pty-direct-takeover-1",
        session_id: "transport-takeover-1",
        connection_id: "conn-app-old-writer",
        signal_type: "offer",
        description: {
          type: "offer",
          sdp: "v=0-offer-old",
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const firstChannel = directChannels[0];
    firstChannel.onopen?.();

    assert.ok(typeof onData === "function");
    onData("before takeover");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const firstChannelOutputCount = firstChannel.sent.length;

    handler({
      type: "pty_transport_signal",
      payload: {
        task_id: "task-pty-direct-takeover-1",
        session_id: "transport-takeover-2",
        connection_id: "conn-app-new-writer",
        signal_type: "offer",
        description: {
          type: "offer",
          sdp: "v=0-offer-new",
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const secondChannel = directChannels[1];
    secondChannel.onopen?.();

    firstChannel.onmessage?.({
      data: JSON.stringify({
        type: "terminal_input",
        payload: {
          task_id: "task-pty-direct-takeover-1",
          data: "stale\r",
        },
      }),
    });
    secondChannel.onmessage?.({
      data: JSON.stringify({
        type: "terminal_input",
        payload: {
          task_id: "task-pty-direct-takeover-1",
          data: "fresh\r",
        },
      }),
    });

    assert.deepStrictEqual(writes, ["fresh\r"]);

    onData("after takeover");
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.strictEqual(firstChannel.sent.length, firstChannelOutputCount);
    assert.ok(
      secondChannel.sent.some((payload) => {
        const parsed = JSON.parse(payload);
        return parsed.type === "terminal_output" && parsed.payload.data === "after takeover";
      }),
    );
    assert.ok(
      sentEvents.some((event) => event.type === "terminal_output" && event.payload.data === "after takeover"),
    );

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("keeps only the tail of a single oversized PTY chunk within the byte budget", async () => {
    let handler;
    let onData = null;
    const sentEvents = [];

    const mockPty = {
      pid: 66666,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: (fn) => {
        onData = fn;
      },
      onExit: () => {},
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-byte-tail",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-byte-tail-daemon",
        TERMINAL_RING_BUFFER_MAX_BYTES: "4",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-byte-2",
        project_id: "proj-pty-byte-2",
        pty_session_id: "pty-byte-session-2",
        request_id: "req-pty-byte-2",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-ws-pty-byte-tail",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.ok(typeof onData === "function");
    onData("123456");
    await new Promise((resolve) => setTimeout(resolve, 20));

    sentEvents.length = 0;
    handler({
      type: "terminal_attach",
      payload: {
        task_id: "task-pty-byte-2",
        last_seq: 0,
        connection_id: "conn-app-2",
        resume_strategy: "snapshot",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const snapshotEvents = sentEvents.filter((event) => event.type === "terminal_snapshot");
    assert.deepStrictEqual(snapshotEvents.map((event) => event.payload), [
      {
        task_id: "task-pty-byte-2",
        project_id: "proj-pty-byte-2",
        pty_session_id: "pty-byte-session-2",
        connection_id: "conn-app-2",
        last_seq: 1,
        data: "3456",
        truncated: false,
      },
    ]);

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("falls back to legacy terminal_output replay when fresh snapshot resume is not negotiated", async () => {
    let handler;
    let onData = null;
    const sentEvents = [];

    const mockPty = {
      pid: 77778,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: (fn) => {
        onData = fn;
      },
      onExit: () => {},
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-pty-legacy-replay",
        CLI_PATH: "/tmp/cli.js",
        NAME: "pty-task-daemon-legacy-replay",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-legacy-replay",
        project_id: "proj-pty-legacy-replay",
        pty_session_id: "pty-legacy-replay",
        request_id: "req-pty-legacy-replay",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-ws-pty-legacy-replay",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.ok(typeof onData === "function");
    onData("history-1");
    onData("history-2");
    await new Promise((resolve) => setTimeout(resolve, 20));

    sentEvents.length = 0;
    handler({
      type: "terminal_attach",
      payload: {
        task_id: "task-pty-legacy-replay",
        last_seq: 0,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const snapshotEvents = sentEvents.filter((event) => event.type === "terminal_snapshot");
    assert.strictEqual(snapshotEvents.length, 0);
    const outputEvents = sentEvents.filter((event) => event.type === "terminal_output");
    assert.deepStrictEqual(
      outputEvents.map((event) => event.payload.data),
      ["history-1", "history-2"],
    );

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("starts unbound PTY shells in HOME and keeps the log in a stable workspace", async () => {
    let handler;
    let createdCwd = null;
    let logPath = null;
    let renameCalls = 0;
    const events = [];

    const mockPty = {
      pid: 54321,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => {},
      onExit: () => {},
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-unbound-pty",
        CLI_PATH: "/tmp/cli.js",
        NAME: "unbound-pty-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {
          renameCalls += 1;
        },
        createWriteStream: (target) => (logPath = target, {
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async (_command, _args, options) => {
          createdCwd = options.cwd;
          return mockPty;
        },
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            events.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "12345678-1234-4abc-8def-1234567890ab",
        project_id: "proj-unbound-pty-1",
        pty_session_id: "pty-unbound-1",
        request_id: "req-unbound-pty-1",
        launch_config: {
          entrypoint_type: "shell",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.strictEqual(createdCwd, process.env.HOME || os.homedir());
    assert.match(
      logPath,
      /^\/tmp\/test-ws-unbound-pty\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}_pty_12345678\/conductor-terminal\.log$/,
    );
    assert.strictEqual(renameCalls, 0);
    expectEvent(events, "terminal_opened", (payload) => {
      assert.strictEqual(payload.cwd, createdCwd);
      assert.strictEqual(payload.pid, 54321);
    });

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("stops PTY tasks on stop_task and daemon close", async () => {
    let handler;
    const killCalls = [];

    const mockPty = {
      pid: 99999,
      write: () => {},
      resize: () => {},
      kill: (signal) => {
        killCalls.push(signal);
      },
      onData: () => {},
      onExit: () => {},
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-stop-pty",
        CLI_PATH: "/tmp/cli.js",
        NAME: "stop-pty-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-stop-1",
        project_id: "proj-pty-stop-1",
        pty_session_id: "pty-session-stop-1",
        request_id: "req-pty-stop-1",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-ws-stop-pty-bound",
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    handler({
      type: "stop_task",
      payload: {
        task_id: "task-pty-stop-1",
        request_id: "req-stop-pty-1",
      },
    });
    assert.deepStrictEqual(killCalls, ["SIGTERM"]);

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepStrictEqual(killCalls, ["SIGTERM", "SIGTERM"]);
  });

  it("reports numeric PTY exit signals in terminal_exit events", async () => {
    let handler;
    let exitHandler;
    const events = [];

    const mockPty = {
      pid: 43210,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => {},
      onExit: (cb) => {
        exitHandler = cb;
      },
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-exit-signal-pty",
        CLI_PATH: "/tmp/cli.js",
        NAME: "exit-signal-pty-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => mockPty,
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            events.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-pty-exit-signal-1",
        project_id: "proj-pty-exit-signal-1",
        pty_session_id: "pty-session-exit-signal-1",
        request_id: "req-pty-exit-signal-1",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-ws-exit-signal-pty-bound",
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.ok(typeof exitHandler === "function");
    exitHandler({ exitCode: 0, signal: 9 });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const exitEvent = events.find(
      (event) =>
        event?.type === "terminal_exit" &&
        event?.payload?.task_id === "task-pty-exit-signal-1",
    );
    assert.ok(exitEvent);
    assert.strictEqual(exitEvent.payload.exit_code, 0);
    assert.strictEqual(exitEvent.payload.signal, 9);

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("returns collected logs when collect_logs is received", async () => {
    let handler;
    const events = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-collect-logs",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "collect-logs-daemon",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createLogCollector: (backendUrl) => {
          assert.strictEqual(backendUrl, "http://localhost:6152");
          return {
            collect: (taskId, options) => {
              assert.strictEqual(taskId, "task-log-1");
              assert.deepStrictEqual(options, {
                tailLines: 50,
                since: "2026-03-05T12:00:00.000Z",
              });
              return {
                projectPath: "/tmp/project-log-1",
                logPath: "/tmp/project-log-1/conductor.log",
                entries: [
                  {
                    timestamp: "2026-03-05T12:00:30.000Z",
                    level: "INFO",
                    message: "runner started",
                  },
                ],
                truncated: false,
                error: null,
                collectedAt: "2026-03-05T12:01:00.000Z",
              };
            },
          };
        },
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            events.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "collect_logs",
      payload: {
        request_id: "req-log-1",
        task_id: "task-log-1",
        options: {
          tail_lines: 50,
          since: "2026-03-05T12:00:00.000Z",
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepStrictEqual(events, [
      {
        type: "agent_log_collected",
        payload: {
          request_id: "req-log-1",
          task_id: "task-log-1",
          daemon_host: "collect-logs-daemon",
          project_path: "/tmp/project-log-1",
          log_path: "/tmp/project-log-1/conductor.log",
          logs: [
            {
              timestamp: "2026-03-05T12:00:30.000Z",
              level: "INFO",
              message: "runner started",
            },
          ],
          truncated: false,
          error: null,
          collected_at: "2026-03-05T12:01:00.000Z",
        },
      },
    ]);

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("validates workspace paths when validate_project_path is received", async () => {
    let handler;
    const events = [];
    let projectSettingsTemplate = null;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-validate-project-path",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "validate-project-daemon",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: (filePath, contents) => {
          if (filePath === "/tmp/project-real/.conductor/settings.yaml") {
            projectSettingsTemplate = contents;
          }
        },
        existsSync: (targetPath) => targetPath === "/tmp/project-link",
        statSync: (targetPath) => {
          assert.strictEqual(targetPath, "/tmp/project-link");
          return { isDirectory: () => true };
        },
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        resolveProjectSnapshot: (projectPath) => {
          assert.strictEqual(projectPath, "/tmp/project-link");
          return {
            projectRoot: "/tmp/project-real",
            repoRoot: "/tmp/project-real",
            worktreeBranch: "main",
            lastCommit: "abc123",
            lastCommitAt: "2026-05-12T14:30:00.000Z",
            gitRemoteUrl: "github.com/example/project-real",
            fileCount: 8,
          };
        },
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            events.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "validate_project_path",
      payload: {
        request_id: "req-validate-1",
        workspace_path: "/tmp/project-link",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepStrictEqual(events, [
      {
        type: "project_path_validated",
        payload: {
          request_id: "req-validate-1",
          daemon_host: "validate-project-daemon",
          workspace_path: "/tmp/project-real",
          repo_root: "/tmp/project-real",
          worktree_branch: "main",
          last_commit: "abc123",
          last_commit_at: "2026-05-12T14:30:00.000Z",
          git_remote_url: "github.com/example/project-real",
          file_count: 8,
          icon: null,
          agents: [],
          error: null,
          error_code: null,
          validated_at: events[0]?.payload?.validated_at,
        },
      },
    ]);
    assert.ok(typeof events[0]?.payload?.validated_at === "string");
    assert.ok(projectSettingsTemplate.includes("  sync_branch: false"));

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("creates a missing workspace path only when create_if_missing is set", async () => {
    const scenarios = [
      { createIfMissing: false, requestId: "req-nocreate" },
      { createIfMissing: true, requestId: "req-create" },
    ];

    for (const scenario of scenarios) {
      let handler;
      const events = [];
      const madeDirs = [];
      const existing = new Set();

      const daemonInstance = startDaemon(
        {
          BACKEND_URL: "ws://localhost:0",
          BACKEND_HTTP: "http://localhost:6152",
          WORKSPACE_ROOT: "/tmp/test-ws-create-project-path",
          CLI_PATH: "/tmp/cli.js",
          DAEMON_NAME: "create-project-daemon",
        },
        {
          spawn: () => ({
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          }),
          mkdirSync: (targetPath) => {
            madeDirs.push(targetPath);
            existing.add(targetPath);
          },
          writeFileSync: () => {},
          existsSync: (targetPath) => existing.has(targetPath),
          statSync: () => ({ isDirectory: () => true }),
          readFileSync: () => "",
          unlinkSync: () => {},
          renameSync: () => {},
          createWriteStream: () => ({ write: () => {}, end: () => {} }),
          fetch: async (url) => {
            if (new URL(String(url)).pathname === "/api/tasks") {
              return { ok: true, json: async () => [] };
            }
            return { ok: true, json: async () => ({}) };
          },
          resolveProjectSnapshot: (projectPath) => ({
            projectRoot: projectPath,
            repoRoot: null,
            worktreeBranch: null,
            lastCommit: null,
            lastCommitAt: null,
            gitRemoteUrl: null,
            fileCount: 0,
          }),
          createWebSocketClient: () => ({
            registerHandler: (h) => {
              handler = h;
            },
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async (payload) => {
              events.push(payload);
            },
          }),
        },
      );

      assert.ok(typeof handler === "function");

      handler({
        type: "validate_project_path",
        payload: {
          request_id: scenario.requestId,
          workspace_path: "/tmp/brand-new-project",
          create_if_missing: scenario.createIfMissing,
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 20));

      const payload = events.find((event) => event.type === "project_path_validated")?.payload;
      assert.ok(payload, "expected a project_path_validated event");

      if (scenario.createIfMissing) {
        assert.ok(
          madeDirs.includes("/tmp/brand-new-project"),
          "expected the workspace directory to be created",
        );
        assert.strictEqual(payload.error, null);
        assert.strictEqual(payload.error_code, null);
        assert.strictEqual(payload.workspace_path, "/tmp/brand-new-project");
      } else {
        assert.ok(
          !madeDirs.includes("/tmp/brand-new-project"),
          "must not create the workspace directory without create_if_missing",
        );
        assert.strictEqual(payload.error_code, "workspace_not_found");
      }

      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    }
  });

  it("reports workspace_create_failed when the directory cannot be created", async () => {
    let handler;
    const events = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-create-project-path-fail",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "create-fail-daemon",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: (targetPath) => {
          if (targetPath === "/root/forbidden") {
            throw new Error("EACCES: permission denied");
          }
        },
        writeFileSync: () => {},
        existsSync: () => false,
        statSync: () => ({ isDirectory: () => true }),
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ write: () => {}, end: () => {} }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        resolveProjectSnapshot: () => ({}),
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            events.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");

    handler({
      type: "validate_project_path",
      payload: {
        request_id: "req-create-fail",
        workspace_path: "/root/forbidden",
        create_if_missing: true,
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    const payload = events.find((event) => event.type === "project_path_validated")?.payload;
    assert.ok(payload, "expected a project_path_validated event");
    assert.strictEqual(payload.error_code, "workspace_create_failed");
    assert.ok(payload.error.includes("EACCES"));

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("reads project agents without running a project snapshot or writing settings", async () => {
    let handler;
    const events = [];
    let snapshotCalls = 0;
    let settingsWrites = 0;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-project-agents",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "project-agents-daemon",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: (filePath) => {
          if (filePath === "/tmp/project-agents/.conductor/settings.yaml") {
            settingsWrites += 1;
          }
        },
        existsSync: (targetPath) =>
          targetPath === "/tmp/project-agents" ||
          targetPath === "/tmp/project-agents/.conductor/settings.yaml",
        statSync: (targetPath) => {
          assert.strictEqual(targetPath, "/tmp/project-agents");
          return { isDirectory: () => true };
        },
        readFileSync: (filePath) => {
          if (filePath === "/tmp/project-agents/.conductor/settings.yaml") {
            return [
              "agents:",
              "  review:",
              "    doc: docs/review.md",
              "    backend: Codex",
              "",
            ].join("\n");
          }
          return "";
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        resolveProjectSnapshot: () => {
          snapshotCalls += 1;
          return {};
        },
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            events.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    handler({
      type: "get_project_agents",
      payload: {
        request_id: "req-project-agents",
        workspace_path: "/tmp/project-agents",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepStrictEqual(events, [
      {
        type: "project_agents_resolved",
        payload: {
          request_id: "req-project-agents",
          daemon_host: "project-agents-daemon",
          workspace_path: "/tmp/project-agents",
          agents: [
            {
              name: "review",
              doc: "docs/review.md",
              description: null,
              backend: "codex",
            },
          ],
          error: null,
          error_code: null,
          resolved_at: events[0]?.payload?.resolved_at,
        },
      },
    ]);
    assert.strictEqual(snapshotCalls, 0);
    assert.strictEqual(settingsWrites, 0);

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("includes project icon from settings when validating workspace paths", async () => {
    let handler;
    const events = [];
    const sampleSvg = "<svg xmlns=\"http://www.w3.org/2000/svg\"/>";

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-validate-project-icon",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "validate-project-icon-daemon",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (targetPath) =>
          targetPath === "/tmp/project-link" ||
          targetPath === "/tmp/project-real/.conductor/settings.yaml" ||
          targetPath === "/tmp/project-real/.conductor/logo.svg",
        statSync: (targetPath) => {
          if (targetPath === "/tmp/project-link") {
            return { isDirectory: () => true, isFile: () => false };
          }
          if (targetPath === "/tmp/project-real/.conductor/logo.svg") {
            return { isDirectory: () => false, isFile: () => true, size: sampleSvg.length };
          }
          throw new Error(`unexpected stat for ${targetPath}`);
        },
        readFileSync: (filePath) => {
          if (filePath === "/tmp/project-real/.conductor/settings.yaml") {
            return [
              "icon: ./logo.svg",
              "agents:",
              "  feature-dev:",
              "    doc: personas/feature.md",
              "    description: Builds features",
              "    backend: Codex",
              "  unsafe:",
              "    doc: ../outside.md",
              "",
            ].join("\n");
          }
          if (filePath === "/tmp/project-real/.conductor/logo.svg") {
            return Buffer.from(sampleSvg, "utf8");
          }
          return "";
        },
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        resolveProjectSnapshot: () => ({
          projectRoot: "/tmp/project-real",
          repoRoot: "/tmp/project-real",
          worktreeBranch: "main",
          lastCommit: "abc123",
          lastCommitAt: "2026-05-12T14:30:00.000Z",
          gitRemoteUrl: "github.com/example/project-real",
          fileCount: 8,
        }),
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            events.push(payload);
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    handler({
      type: "validate_project_path",
      payload: {
        request_id: "req-validate-icon",
        workspace_path: "/tmp/project-link",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.strictEqual(
      events[0]?.payload?.icon,
      `data:image/svg+xml;base64,${Buffer.from(sampleSvg, "utf8").toString("base64")}`,
    );
    assert.deepStrictEqual(events[0]?.payload?.agents, [
      {
        name: "feature-dev",
        doc: "personas/feature.md",
        description: "Builds features",
        backend: "codex",
      },
    ]);

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("does not proxy fire child terminal status on daemon close", async () => {
    let handler;
    let connected = false;
    const killCalls = [];
    const events = [];

    const child = {
      pid: 88888,
      kill: (signal) => {
        killCalls.push(signal);
      },
      on: () => {},
      stdout: { on: () => {} },
      stderr: { on: () => {} },
    };

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-ws-close-status",
        CLI_PATH: "/tmp/cli.js",
        NAME: "close-status-daemon",
      },
      {
        spawn: () => child,
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, _options) => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {
            events.push({ type: "disconnect" });
          },
          sendJson: async (payload) => {
            events.push({ type: "sendJson", payload });
          },
        }),
      },
    );

    assert.ok(typeof handler === "function");
    await waitUntil(() => connected, { message: "close-status daemon to connect" });

    handler({
      type: "create_task",
      payload: {
        task_id: "task-close-1",
        project_id: "proj-close-1",
        backend_type: "codex",
      },
    });

    await waitUntil(
      () =>
        events.some(
          (event) =>
            event.type === "sendJson" &&
            event.payload?.type === "task_status_update" &&
            event.payload?.payload?.task_id === "task-close-1" &&
            event.payload?.payload?.status === "RUNNING",
        ),
      { message: "task-close-1 to start running" },
    );

    if (daemonInstance && typeof daemonInstance.close === "function") {
      await daemonInstance.close();
    }

    await waitUntil(() => killCalls.includes("SIGTERM"), { message: "task-close-1 SIGTERM" });
    assert.deepStrictEqual(killCalls, ["SIGTERM"]);

    const runningIdx = events.findIndex(
      (event) =>
        event.type === "sendJson" &&
        event.payload?.type === "task_status_update" &&
        event.payload?.payload?.task_id === "task-close-1" &&
        event.payload?.payload?.status === "RUNNING",
    );
    const killedIdx = events.findIndex(
      (event) =>
        event.type === "sendJson" &&
        event.payload?.type === "task_status_update" &&
        event.payload?.payload?.task_id === "task-close-1" &&
        event.payload?.payload?.status === "KILLED",
    );
    const disconnectIdx = events.findIndex((event) => event.type === "disconnect");

    assert.ok(runningIdx >= 0);
    assert.ok(disconnectIdx >= 0);
    assert.equal(killedIdx, -1);
  });

  it("uses lightweight daemon task queries and drains throttled reconnect reconciliation", async () => {
    let callbacks;
    let releaseReconcile;
    const taskListUrls = [];
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-reconcile-throttle",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "apex",
      },
      {
        reconcileMinIntervalMs: 80,
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            taskListUrls.push(new URL(String(url)));
            if (taskListUrls.length === 2) {
              await new Promise((resolve) => {
                releaseReconcile = resolve;
              });
            }
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, options) => {
          callbacks = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async () => {},
          };
        },
      },
    );

    try {
      callbacks.onConnected({ isReconnect: false });
      await waitUntil(() => taskListUrls.length === 1);

      callbacks.onConnected({ isReconnect: true });
      await waitUntil(() => taskListUrls.length === 2 && typeof releaseReconcile === "function");
      for (let index = 0; index < 5; index += 1) {
        callbacks.onConnected({ isReconnect: true });
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.strictEqual(taskListUrls.length, 2, "concurrent reconnects share one reconcile");

      releaseReconcile();
      await waitUntil(() => taskListUrls.length === 3, {
        message: "reconnect received in flight triggers a trailing reconcile",
      });
      callbacks.onConnected({ isReconnect: true });
      await waitUntil(() => taskListUrls.length === 4, {
        message: "reconnect received during cooldown triggers a delayed reconcile",
      });

      for (const url of taskListUrls) {
        assert.strictEqual(url.searchParams.get("view"), "reconcile");
        assert.strictEqual(url.searchParams.get("agent_host"), "apex");
      }
    } finally {
      releaseReconcile?.();
      await daemonInstance.close();
    }
  });

  it("retries a failed reconcile without requiring another reconnect", async () => {
    let callbacks;
    let taskListRequests = 0;
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-reconcile-retry",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "apex",
      },
      {
        reconcileMinIntervalMs: 40,
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            taskListRequests += 1;
            if (taskListRequests === 2) {
              return { ok: false, status: 500, json: async () => ({}) };
            }
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, options) => {
          callbacks = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async () => {},
          };
        },
      },
    );

    try {
      callbacks.onConnected({ isReconnect: false });
      await waitUntil(() => taskListRequests === 1);
      callbacks.onConnected({ isReconnect: true });
      await waitUntil(() => taskListRequests === 2);
      await waitUntil(() => taskListRequests === 3, {
        message: "failed reconcile is retried after the cooldown",
      });
    } finally {
      await daemonInstance.close();
    }
  });

  it("logs backend connection only for initial connect and true reconnect", (t) => {
    const stdoutChunks = [];
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...args) => {
      stdoutChunks.push(String(chunk));
      if (typeof args.at(-1) === "function") {
        args.at(-1)();
      }
      return true;
    };
    t.after(() => {
      process.stdout.write = originalStdoutWrite;
    });

    let callbacks;
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-log-gate",
        CLI_PATH: "/tmp/cli.js",
        NAME: "log-gate",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
        createWebSocketClient: (_config, options) => {
          callbacks = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            sendJson: async () => {},
          };
        },
      },
    );

    assert.ok(callbacks);
    assert.ok(typeof callbacks.onConnected === "function");
    assert.ok(typeof callbacks.onDisconnected === "function");

    callbacks.onConnected({ isReconnect: false });
    callbacks.onConnected({ isReconnect: true });
    callbacks.onDisconnected();
    callbacks.onConnected({ isReconnect: true });

    const connectedLogs = stdoutChunks.filter((line) => line.includes("Connected to backend"));
    assert.strictEqual(connectedLogs.length, 2);

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("logs free-plan daemon limit hint when backend emits error event", (t) => {
    const stderrChunks = [];
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...args) => {
      stderrChunks.push(String(chunk));
      if (typeof args.at(-1) === "function") {
        args.at(-1)();
      }
      return true;
    };
    t.after(() => {
      process.stderr.write = originalStderrWrite;
    });

    let handler;
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-error-hint",
        CLI_PATH: "/tmp/cli.js",
        NAME: "error-hint",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    assert.ok(typeof handler === "function");
    handler({
      type: "error",
      payload: {
        message: "Free plan allows only one active daemon connection",
      },
    });

    const hasLimitHint = stderrChunks.some((line) =>
      line.includes("Free plan limit reached: only 1 active daemon connection is allowed."),
    );
    assert.ok(hasLimitHint);

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("logs a pnpm install hint when external provider discovery fails", async (t) => {
    const stderrChunks = [];
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...args) => {
      stderrChunks.push(String(chunk));
      if (typeof args.at(-1) === "function") {
        args.at(-1)();
      }
      return true;
    };

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-daemon-provider-"));
    const missingImportProviderPath = path.join(tempDir, "missing-import-provider.js");
    fs.writeFileSync(
      missingImportProviderPath,
      'import "__conductor_missing_provider_dependency__";\nexport const providers = [];\n',
      "utf8",
    );

    const previousProviderPath = process.env.AISDK_PROVIDER_PATH;
    process.env.AISDK_PROVIDER_PATH = missingImportProviderPath;
    resetRuntimeBackendCacheForTests();

    let daemonInstance;
    t.after(() => {
      process.stderr.write = originalStderrWrite;
      if (previousProviderPath === undefined) {
        delete process.env.AISDK_PROVIDER_PATH;
      } else {
        process.env.AISDK_PROVIDER_PATH = previousProviderPath;
      }
      resetRuntimeBackendCacheForTests();
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        WORKSPACE_ROOT: "/tmp/test-ws-provider-load-hint",
        CLI_PATH: "/tmp/cli.js",
        NAME: "provider-load-hint",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async () => ({ ok: true, json: async () => ({ removed: 0, remaining: 0 }) }),
        createWebSocketClient: () => ({
          registerHandler: () => {},
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async () => {},
        }),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.ok(
      stderrChunks.some((line) => line.includes("Failed to discover external backends")),
      `expected discovery failure log, got:\n${stderrChunks.join("")}`,
    );
    assert.ok(
      stderrChunks.some((line) => line.includes("did you forget to run pnpm install")),
      `expected pnpm install hint, got:\n${stderrChunks.join("")}`,
    );
  });

  it("watchdog force-reconnects on stale ws health even when presence probe misses the daemon", async (t) => {
    const originalEnv = {
      interval: process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS,
      stale: process.env.CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS,
      grace: process.env.CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS,
      cooldown: process.env.CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS,
      maxHeals: process.env.CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS,
      httpTimeout: process.env.CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS,
    };
    process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS = "10";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS = "20";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS = "1";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS = "10";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS = "3";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS = "20";

    t.after(() => {
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS", originalEnv.interval);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS", originalEnv.stale);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS", originalEnv.grace);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS", originalEnv.cooldown);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS", originalEnv.maxHeals);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS", originalEnv.httpTimeout);
    });

    let callbacks;
    const forceReconnectReasons = [];
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-daemon-watchdog",
        CLI_PATH: "/tmp/cli.js",
        NAME: "watchdog-daemon",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          if (String(url).endsWith("/api/agents")) {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, options) => {
          callbacks = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            forceReconnect: async (reason) => {
              forceReconnectReasons.push(reason);
            },
            sendJson: async () => {},
          };
        },
      },
    );

    assert.ok(callbacks);
    callbacks.onConnected({ isReconnect: false, connectedAt: Date.now() - 100 });

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(forceReconnectReasons.includes("watchdog:stale_ws_health"));
    assert.ok(!forceReconnectReasons.includes("watchdog:backend_missing_host"));

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("watchdog force-reconnects on stale ws health even when presence probe fails", async (t) => {
    const originalEnv = {
      interval: process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS,
      stale: process.env.CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS,
      grace: process.env.CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS,
      cooldown: process.env.CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS,
      maxHeals: process.env.CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS,
      httpTimeout: process.env.CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS,
    };
    process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS = "10";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS = "20";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS = "1";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS = "10";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS = "3";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS = "20";

    t.after(() => {
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS", originalEnv.interval);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS", originalEnv.stale);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS", originalEnv.grace);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS", originalEnv.cooldown);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS", originalEnv.maxHeals);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS", originalEnv.httpTimeout);
    });

    let callbacks;
    const forceReconnectReasons = [];
    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-daemon-watchdog-probe-fail",
        CLI_PATH: "/tmp/cli.js",
        NAME: "watchdog-daemon",
      },
      {
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          if (String(url).endsWith("/api/agents")) {
            return { ok: false, status: 503, json: async () => ({}) };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, options) => {
          callbacks = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            forceReconnect: async (reason) => {
              forceReconnectReasons.push(reason);
            },
            sendJson: async () => {},
          };
        },
      },
    );

    assert.ok(callbacks);
    callbacks.onConnected({ isReconnect: false, connectedAt: Date.now() - 100 });

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(forceReconnectReasons.includes("watchdog:stale_ws_health"));

    if (daemonInstance && typeof daemonInstance.close === "function") {
      daemonInstance.close();
    }
  });

  it("watchdog self-heal budget survives reconnect until a post-reconnect health signal", async (t) => {
    const originalEnv = {
      interval: process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS,
      stale: process.env.CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS,
      grace: process.env.CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS,
      cooldown: process.env.CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS,
      maxHeals: process.env.CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS,
      httpTimeout: process.env.CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS,
    };
    process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS = "10";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS = "20";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS = "1";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS = "10";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS = "1";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS = "20";

    let daemonInstance;
    t.after(() => {
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS", originalEnv.interval);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS", originalEnv.stale);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS", originalEnv.grace);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS", originalEnv.cooldown);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS", originalEnv.maxHeals);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS", originalEnv.httpTimeout);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    });

    let callbacks;
    const forceReconnectReasons = [];
    const exitCodes = [];
    daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-daemon-watchdog-budget",
        CLI_PATH: "/tmp/cli.js",
        NAME: "watchdog-daemon",
      },
      {
        exit: (code) => {
          exitCodes.push(code);
        },
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          if (String(url).endsWith("/api/agents")) {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, options) => {
          callbacks = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            forceReconnect: async (reason) => {
              forceReconnectReasons.push(reason);
            },
            sendJson: async () => {},
          };
        },
      },
    );

    assert.ok(callbacks);
    callbacks.onConnected({ isReconnect: false, connectedAt: Date.now() - 100 });

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepStrictEqual(forceReconnectReasons, ["watchdog:stale_ws_health"]);
    assert.deepStrictEqual(exitCodes, []);

    callbacks.onConnected({ isReconnect: true, connectedAt: Date.now() - 100 });

    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepStrictEqual(forceReconnectReasons, ["watchdog:stale_ws_health"]);
    assert.deepStrictEqual(exitCodes, [1]);
  });

  it("watchdog clears self-heal budget after a post-reconnect pong", async (t) => {
    const originalEnv = {
      interval: process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS,
      stale: process.env.CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS,
      grace: process.env.CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS,
      cooldown: process.env.CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS,
      maxHeals: process.env.CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS,
      httpTimeout: process.env.CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS,
    };
    process.env.CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS = "10";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS = "20";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS = "1";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS = "10";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS = "1";
    process.env.CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS = "20";

    let daemonInstance;
    t.after(() => {
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_INTERVAL_MS", originalEnv.interval);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_STALE_WS_MS", originalEnv.stale);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_CONNECT_GRACE_MS", originalEnv.grace);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_RECONNECT_COOLDOWN_MS", originalEnv.cooldown);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_MAX_SELF_HEALS", originalEnv.maxHeals);
      restoreEnv("CONDUCTOR_DAEMON_WATCHDOG_HTTP_TIMEOUT_MS", originalEnv.httpTimeout);
      if (daemonInstance && typeof daemonInstance.close === "function") {
        daemonInstance.close();
      }
    });

    let callbacks;
    const forceReconnectReasons = [];
    const exitCodes = [];
    daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-daemon-watchdog-budget-reset",
        CLI_PATH: "/tmp/cli.js",
        NAME: "watchdog-daemon",
      },
      {
        exit: (code) => {
          exitCodes.push(code);
        },
        spawn: () => ({
          on: () => {},
          stdout: { on: () => {} },
          stderr: { on: () => {} },
        }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        createWriteStream: () => ({
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          if (String(url).endsWith("/api/agents")) {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: (_config, options) => {
          callbacks = options;
          return {
            registerHandler: () => {},
            connect: async () => {},
            disconnect: async () => {},
            forceReconnect: async (reason) => {
              forceReconnectReasons.push(reason);
            },
            sendJson: async () => {},
          };
        },
      },
    );

    assert.ok(callbacks);
    callbacks.onConnected({ isReconnect: false, connectedAt: Date.now() - 100 });

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepStrictEqual(forceReconnectReasons, ["watchdog:stale_ws_health"]);
    assert.deepStrictEqual(exitCodes, []);

    callbacks.onConnected({ isReconnect: true, connectedAt: Date.now() });
    callbacks.onPong({ at: Date.now() });

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepStrictEqual(exitCodes, []);
    assert.deepStrictEqual(forceReconnectReasons, [
      "watchdog:stale_ws_health",
      "watchdog:stale_ws_health",
    ]);
  });

  it("forces exit on second SIGINT when shutdown is stuck", async (t) => {
    const originalProcessOn = process.on;
    const originalProcessOff = process.off;
    const signalHandlers = new Map();

    process.on = ((eventName, listener) => {
      const list = signalHandlers.get(eventName) || [];
      list.push(listener);
      signalHandlers.set(eventName, list);
      return process;
    });
    process.off = ((eventName, listener) => {
      const list = signalHandlers.get(eventName) || [];
      signalHandlers.set(
        eventName,
        list.filter((item) => item !== listener),
      );
      return process;
    });

    t.after(() => {
      process.on = originalProcessOn;
      process.off = originalProcessOff;
    });

    const exitCodes = [];
    let handler;
    let ptyCreateCount = 0;
    let connected = false;

    startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-daemon-sigint-force",
        CLI_PATH: "/tmp/cli.js",
        NAME: "sigint-force-daemon",
      },
      {
        exit: (code) => {
          exitCodes.push(code);
        },
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createPty: async () => {
          ptyCreateCount += 1;
          return {
            pid: 45678,
            write: () => {},
            resize: () => {},
            kill: () => {},
            onData: () => {},
            onExit: () => {},
          };
        },
        createWebSocketClient: () => ({
          registerHandler: (h) => {
            handler = h;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async () => new Promise(() => {}),
        }),
      },
    );

    assert.ok(typeof handler === "function");
    await waitUntil(() => connected, { message: "sigint-force daemon to connect" });

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-sigint-force-1",
        project_id: "proj-sigint-force-1",
        pty_session_id: "pty-sigint-force-1",
        request_id: "req-sigint-force-1",
        launch_config: {
          entrypoint_type: "shell",
          cwd: "/tmp/test-daemon-sigint-force-bound",
        },
      },
    });

    await waitUntil(() => ptyCreateCount === 1, { message: "task-sigint-force-1 to spawn" });

    const sigintHandlers = signalHandlers.get("SIGINT") || [];
    assert.strictEqual(sigintHandlers.length, 1);

    sigintHandlers[0]();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepStrictEqual(exitCodes, []);

    sigintHandlers[0]();
    assert.deepStrictEqual(exitCodes, [130]);
  });

  it("rejects create_task events received after shutdown begins", async () => {
    let handler;
    let spawnCount = 0;
    const sentEvents = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-daemon-shutdown-reject-task",
        CLI_PATH: "/tmp/cli.js",
        NAME: "shutdown-reject-task-daemon",
      },
      {
        spawn: () => {
          spawnCount += 1;
          return {
            pid: 45678,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    daemonInstance.close();
    handler({
      type: "create_task",
      payload: {
        task_id: "task-shutdown-reject",
        project_id: "proj-shutdown-reject",
        backend_type: "codex",
        request_id: "req-shutdown-reject",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.strictEqual(spawnCount, 0);
    expectEvent(sentEvents, "agent_command_ack", (payload) => {
      assert.strictEqual(payload.request_id, "req-shutdown-reject");
      assert.strictEqual(payload.accepted, false);
      assert.strictEqual(payload.event_type, "create_task");
    });
    expectEvent(sentEvents, "task_status_update", (payload) => {
      assert.strictEqual(payload.task_id, "task-shutdown-reject");
      assert.strictEqual(payload.status, "KILLED");
      assert.strictEqual(payload.summary, "daemon shutting down");
    });
  });

  it("does not spawn create_task if shutdown starts during project path lookup", async () => {
    let handler;
    let spawnCount = 0;
    const sentEvents = [];
    let resolveProjectLookup;
    let connected = false;

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-daemon-shutdown-late-task",
        CLI_PATH: "/tmp/cli.js",
        NAME: "shutdown-late-task-daemon",
      },
      {
        spawn: () => {
          spawnCount += 1;
          return {
            pid: 56789,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return new Promise((resolve) => {
              resolveProjectLookup = () => {
                resolve({ ok: true, json: async () => ({ metadata: null }) });
              };
            });
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    await waitUntil(() => connected, { message: "shutdown-late daemon to connect" });

    handler({
      type: "create_task",
      payload: {
        task_id: "task-shutdown-late",
        project_id: "proj-shutdown-late",
        backend_type: "codex",
        request_id: "req-shutdown-late",
      },
    });

    await waitUntil(
      () => typeof resolveProjectLookup === "function",
      { message: "project path lookup to begin" },
    );
    daemonInstance.close();
    resolveProjectLookup();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.strictEqual(spawnCount, 0);
    const killedEvent = sentEvents.find(
      (entry) =>
        entry.type === "task_status_update" &&
        entry.payload?.task_id === "task-shutdown-late" &&
        entry.payload?.status === "KILLED",
    );
    assert.ok(killedEvent, "expected shutdown KILLED status update");
    assert.strictEqual(killedEvent.payload.summary, "daemon shutting down");
  });

  it("kills pending PTY creation if shutdown starts before the PTY launches", async () => {
    let handler;
    let resolvePty;
    const sentEvents = [];
    const killCalls = [];

    const daemonInstance = startDaemon(
      {
        BACKEND_URL: "ws://localhost:0",
        BACKEND_HTTP: "http://localhost:6152",
        WORKSPACE_ROOT: "/tmp/test-daemon-shutdown-late-pty",
        CLI_PATH: "/tmp/cli.js",
        NAME: "shutdown-late-pty-daemon",
      },
      {
        spawn: () => {
          throw new Error("spawn should not be called for create_pty_task");
        },
        createPty: () =>
          new Promise((resolve) => {
            resolvePty = () => {
              resolve({
                pid: 67890,
                kill: (signal) => {
                  killCalls.push(signal);
                },
                onData: () => {},
                onExit: () => {},
              });
            };
          }),
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({
          on: () => {},
          write: () => {},
          end: () => {},
        }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ metadata: null }) };
          }
          if (new URL(String(url)).pathname === "/api/tasks") {
            return { ok: true, json: async () => [] };
          }
          return { ok: true, json: async () => ({}) };
        },
        createWebSocketClient: () => ({
          registerHandler: (nextHandler) => {
            handler = nextHandler;
          },
          connect: async () => {},
          disconnect: async () => {},
          sendJson: async (payload) => {
            sentEvents.push(payload);
          },
        }),
      },
    );

    handler({
      type: "create_pty_task",
      payload: {
        task_id: "task-shutdown-late-pty",
        project_id: "proj-shutdown-late-pty",
        pty_session_id: "pty-session-shutdown-late",
        request_id: "req-shutdown-late-pty",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    daemonInstance.close();
    resolvePty();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepStrictEqual(killCalls, ["SIGTERM"]);
    assert.strictEqual(
      sentEvents.some((entry) => entry.type === "terminal_opened" && entry.payload?.task_id === "task-shutdown-late-pty"),
      false,
    );
    expectEvent(sentEvents, "terminal_error", (payload) => {
      assert.strictEqual(payload.task_id, "task-shutdown-late-pty");
      assert.strictEqual(payload.message, "daemon shutting down");
    });
  });

  it("runs a resumed session in the session cwd when the project has no bound path", (t, done) => {
    // Resuming a local session under the Default Project: the server sends no
    // launch_config.cwd (nothing to bind) and the project lookup has no
    // workspace path, so the daemon must recover the workspace from the
    // session store instead of dropping the task in a scratch workspace dir.
    const taskPayload = {
      task_id: "task-resume-default-project",
      project_id: "proj-default-project",
      backend_type: "codex",
      launch_config: { resumeSessionId: "sess-resume-1" },
    };

    const spawnCalls = [];
    const mkdirPaths = [];
    const resumeLookups = [];
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        BACKEND_HTTP: `http://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-resume-default-project",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-resume-default-project",
      },
      {
        spawn: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args, opts });
          return {
            pid: 41001,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: (dir) => {
          mkdirPaths.push(String(dir));
        },
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        // Default Project: no daemon_host / workspace_path binding.
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ id: "proj-default-project", metadata: {} }) };
          }
          return { ok: true, json: async () => ({}) };
        },
        resolveResumeContext: async (backend, sessionId) => {
          resumeLookups.push({ backend, sessionId });
          return { cwd: "/tmp/resumed-session-cwd" };
        },
      },
    );

    setTimeout(() => {
      try {
        const fireSpawn = spawnCalls.find((call) => call.cmd === process.execPath);
        assert.ok(fireSpawn, "expected fire to be spawned");
        assert.deepStrictEqual(resumeLookups, [{ backend: "codex", sessionId: "sess-resume-1" }]);
        assert.strictEqual(fireSpawn.opts.cwd, "/tmp/resumed-session-cwd");
        assert.strictEqual(fireSpawn.opts.env.PWD, "/tmp/resumed-session-cwd");
        assert.ok(fireSpawn.args.includes("--resume"));
        assert.ok(
          // WORKSPACE_ROOT itself is created at daemon startup; what must not
          // appear is a dated run dir under it.
          !mkdirPaths.some((dir) => dir.startsWith("/tmp/test-ws-resume-default-project/")),
          `expected no scratch workspace run dir; got: ${mkdirPaths.join(", ")}`,
        );
      } finally {
        if (daemonInstance && typeof daemonInstance.close === "function") {
          daemonInstance.close();
        }
      }
      done();
    }, 500);
  });

  it("expands ~/ in launch_config.cwd when creating a task in the default project", (t, done) => {
    const expectedHome = process.env.HOME || os.homedir() || "/tmp";
    const expectedCwd = path.join(expectedHome, "ws", "demo-app");
    const taskPayload = {
      task_id: "task-default-tilde-cwd",
      project_id: "proj-default-project",
      backend_type: "codex",
      launch_config: { cwd: "~/ws/demo-app" },
    };

    const spawnCalls = [];
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        BACKEND_HTTP: `http://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-tilde-default-project",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-tilde-default-project",
      },
      {
        spawn: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args, opts });
          return {
            pid: 41002,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: (targetPath) => String(targetPath) === expectedCwd,
        statSync: () => ({ isDirectory: () => true }),
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ id: "proj-default-project", metadata: {} }) };
          }
          return { ok: true, json: async () => ({}) };
        },
      },
    );

    setTimeout(() => {
      try {
        const fireSpawn = spawnCalls.find((call) => call.cmd === process.execPath);
        assert.ok(fireSpawn, "expected fire to be spawned");
        assert.strictEqual(fireSpawn.opts.cwd, expectedCwd);
        assert.strictEqual(fireSpawn.opts.env.PWD, expectedCwd);
      } finally {
        if (daemonInstance && typeof daemonInstance.close === "function") {
          daemonInstance.close();
        }
      }
      done();
    }, 500);
  });

  it("fails fast without spawning or mkdir when launch_config.cwd does not exist", (t, done) => {
    const missingCwd = "/tmp/nonexistent-explicit-cwd-check";
    const taskPayload = {
      task_id: "task-default-missing-cwd",
      project_id: "proj-default-project",
      backend_type: "codex",
      launch_config: { cwd: missingCwd },
    };

    const spawnCalls = [];
    const mkdirPaths = [];
    const sentMessages = [];
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          sentMessages.push(JSON.parse(String(raw)));
        } catch {}
      });
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        BACKEND_HTTP: `http://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-missing-cwd",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-missing-cwd",
      },
      {
        spawn: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args, opts });
          return {
            pid: 41003,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: (dir) => {
          mkdirPaths.push(String(dir));
        },
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ id: "proj-default-project", metadata: {} }) };
          }
          return { ok: true, json: async () => ({}) };
        },
      },
    );

    setTimeout(() => {
      try {
        const fireSpawn = spawnCalls.find((call) => call.cmd === process.execPath);
        assert.strictEqual(fireSpawn, undefined, "expected fire not to spawn for missing cwd");
        assert.ok(
          !mkdirPaths.includes(missingCwd),
          `expected missing cwd not to be mkdir'd; got: ${mkdirPaths.join(", ")}`,
        );
        const killedUpdate = sentMessages.find(
          (msg) => msg.type === "task_status_update" && msg.payload?.status === "KILLED",
        );
        assert.ok(killedUpdate, "expected KILLED status update");
        assert.match(String(killedUpdate.payload?.summary || ""), /Workspace path does not exist/);
      } finally {
        if (daemonInstance && typeof daemonInstance.close === "function") {
          daemonInstance.close();
        }
      }
      done();
    }, 500);
  });

  it("rejects launch_config.cwd outside CONDUCTOR_GUEST_ROOT on a shared guest daemon", (t, done) => {
    const prevGuest = process.env.CONDUCTOR_GUEST_SHARE_ID;
    const prevGuestRoot = process.env.CONDUCTOR_GUEST_ROOT;
    process.env.CONDUCTOR_GUEST_SHARE_ID = "share-guest-test";
    process.env.CONDUCTOR_GUEST_ROOT = "/tmp/shared-guest-root";

    const taskPayload = {
      task_id: "task-guest-outside-cwd",
      project_id: "proj-default-project",
      backend_type: "codex",
      launch_config: { cwd: "/etc" },
    };

    const spawnCalls = [];
    const sentMessages = [];
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          sentMessages.push(JSON.parse(String(raw)));
        } catch {}
      });
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        BACKEND_HTTP: `http://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/shared-guest-root/ws",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-guest-cwd",
      },
      {
        spawn: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args, opts });
          return {
            pid: 41004,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => true,
        statSync: () => ({ isDirectory: () => true }),
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ id: "proj-default-project", metadata: {} }) };
          }
          return { ok: true, json: async () => ({}) };
        },
      },
    );

    setTimeout(() => {
      try {
        const fireSpawn = spawnCalls.find((call) => call.cmd === process.execPath);
        assert.strictEqual(fireSpawn, undefined, "expected fire not to spawn outside guest root");
        const killedUpdate = sentMessages.find(
          (msg) => msg.type === "task_status_update" && msg.payload?.status === "KILLED",
        );
        assert.ok(killedUpdate, "expected KILLED status update");
        assert.match(String(killedUpdate.payload?.summary || ""), /outside the shared workspace root/);
      } finally {
        if (prevGuest === undefined) delete process.env.CONDUCTOR_GUEST_SHARE_ID;
        else process.env.CONDUCTOR_GUEST_SHARE_ID = prevGuest;
        if (prevGuestRoot === undefined) delete process.env.CONDUCTOR_GUEST_ROOT;
        else process.env.CONDUCTOR_GUEST_ROOT = prevGuestRoot;
        if (daemonInstance && typeof daemonInstance.close === "function") {
          daemonInstance.close();
        }
      }
      done();
    }, 500);
  });

  it("falls back to a scratch workspace when the resumed session cwd cannot be resolved", (t, done) => {
    const taskPayload = {
      task_id: "task-resume-unresolvable",
      project_id: "proj-default-project",
      backend_type: "codex",
      launch_config: { resumeSessionId: "sess-missing" },
    };

    const spawnCalls = [];
    let daemonInstance = null;

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ type: "create_task", payload: taskPayload }));
    });

    daemonInstance = startDaemon(
      {
        BACKEND_URL: `ws://localhost:${port}`,
        BACKEND_HTTP: `http://localhost:${port}`,
        WORKSPACE_ROOT: "/tmp/test-ws-resume-unresolvable",
        CLI_PATH: "/tmp/cli.js",
        DAEMON_NAME: "daemon-resume-unresolvable",
      },
      {
        spawn: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args, opts });
          return {
            pid: 41002,
            kill: () => {},
            on: () => {},
            stdout: { on: () => {} },
            stderr: { on: () => {} },
          };
        },
        mkdirSync: () => {},
        writeFileSync: () => {},
        existsSync: () => false,
        readFileSync: () => "",
        unlinkSync: () => {},
        renameSync: () => {},
        createWriteStream: () => ({ on: () => {}, write: () => {}, end: () => {} }),
        fetch: async (url) => {
          if (String(url).includes("/api/projects/")) {
            return { ok: true, json: async () => ({ id: "proj-default-project", metadata: {} }) };
          }
          return { ok: true, json: async () => ({}) };
        },
        // Unknown session id: the lookup throws, and the task must still start
        // rather than dying on the cwd resolution.
        resolveResumeContext: async () => {
          throw new Error("Invalid --resume session id");
        },
      },
    );

    setTimeout(() => {
      try {
        const fireSpawn = spawnCalls.find((call) => call.cmd === process.execPath);
        assert.ok(fireSpawn, "expected fire to be spawned");
        assert.ok(
          String(fireSpawn.opts.cwd).startsWith("/tmp/test-ws-resume-unresolvable/"),
          `expected scratch workspace fallback; got: ${fireSpawn.opts.cwd}`,
        );
      } finally {
        if (daemonInstance && typeof daemonInstance.close === "function") {
          daemonInstance.close();
        }
      }
      done();
    }, 500);
  });

  describe("handleRestartDaemon", () => {
    function buildRestartDaemonFixture({
      cliVersion = "0.2.21",
      fetchLatestVersion = async () => "0.2.21",
      spawnImpl,
      installAssertions = {},
    } = {}) {
      let handler = null;
      let webSocketClientOptions = null;
      const sentEvents = [];
      let exitCode = null;
      const spawnCalls = [];
      let installAttempts = 0;

      const defaultSpawn = (cmd, args) => {
        if (cmd === "npm") {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => {};
          if (args[0] === "install") {
            installAttempts += 1;
            if (installAssertions.expectedPkgSpec) {
              assert.strictEqual(args[2], installAssertions.expectedPkgSpec);
            }
          }
          if (args[0] === "root") {
            setImmediate(() => {
              child.stdout.emit("data", "/mock/global/node_modules\n");
              child.emit("close", 0);
            });
          } else if (installAssertions.failInstall && args[0] === "install") {
            setImmediate(() => {
              child.stderr.emit("data", "install failed");
              child.emit("close", 1);
            });
          } else {
            setImmediate(() => child.emit("close", 0));
          }
          return child;
        }
        if (cmd === process.execPath && args[0] === "/mock/bin/conductor" && args[1] === "--version") {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => {};
          setImmediate(() => {
            child.stdout.emit("data", `conductor version ${installAssertions.installedVersion || cliVersion} (test)\n`);
            child.emit("close", 0);
          });
          return child;
        }
        if (cmd === process.execPath && args[0] === "-e") {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => {};
          setImmediate(() => child.emit("close", 0));
          return child;
        }
        if (cmd === process.execPath && args[0] === "/mock/bin/conductor" && args[1] === "daemon") {
          spawnCalls.push({ cmd, args, opts: arguments[2] });
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => {};
          child.unref = () => {};
          child.pid = 44444;
          setImmediate(() => child.emit("close", 0));
          return child;
        }
        throw new Error(`unexpected spawn: ${cmd} ${args.join(" ")}`);
      };

      const daemonInstance = startDaemon(
        {
          BACKEND_URL: "ws://localhost:0",
          WORKSPACE_ROOT: `/tmp/test-restart-daemon-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          CLI_PATH: "/tmp/cli.js",
          DAEMON_NAME: "daemon-restart",
          RESTART_LAUNCHER_SCRIPT: "/mock/bin/conductor",
          RESTART_LAUNCHER_ARGS: ["daemon"],
          VERSION_CHECK_SCRIPT: "/mock/bin/conductor",
          VERSION_CHECK_ARGS: ["--version"],
        },
        {
          spawn: function (cmd, args, opts) {
            spawnCalls.push({ cmd, args, opts });
            return (spawnImpl || defaultSpawn)(cmd, args, opts);
          },
          mkdirSync: () => {},
          writeFileSync: () => {},
          existsSync: () => false,
          readFileSync: () => {
            throw new Error("unexpected read");
          },
          unlinkSync: () => {},
          renameSync: () => {},
          createWriteStream: () => ({ write: () => {}, end: () => {} }),
          fetch: async () => ({ ok: true, json: async () => [] }),
          fetchLatestVersion,
          isNewerVersion: (a, b) => a !== b,
          detectPackageManager: () => "npm",
          isInUpdateWindow: () => false,
          isManagedInstallPath: () => true,
          isBackgroundProcess: true,
          cliVersion,
          exit: (code) => {
            exitCode = code;
          },
          createWebSocketClient: (_sdk, options) => {
            webSocketClientOptions = options;
            return {
              registerHandler: (h) => {
                handler = h;
              },
              connect: async () => {},
              disconnect: async () => {},
              sendJson: async (payload) => {
                sentEvents.push(payload);
              },
            };
          },
        },
      );

      return {
        dispatch: (event) => handler(event),
        sentEvents,
        spawnCalls: () => spawnCalls,
        installAttempts: () => installAttempts,
        getExitCode: () => exitCode,
        webSocketClientOptions: () => webSocketClientOptions,
        close: () => daemonInstance.close(),
      };
    }

    it("plain-restarts and exits when already on the latest version", async () => {
      const fx = buildRestartDaemonFixture({
        cliVersion: "0.2.21",
        fetchLatestVersion: async () => "0.2.21",
      });
      await new Promise((r) => setTimeout(r, 20));

      fx.dispatch({
        type: "restart_daemon",
        payload: { request_id: "req-plain", target_version: "latest" },
      });

      await waitUntil(() => fx.getExitCode() === 0, { message: "daemon exits after plain restart" });

      assert.strictEqual(fx.installAttempts(), 0);
      const ack = fx.sentEvents.find((e) => e.type === "agent_command_ack");
      assert.ok(ack, "expected agent_command_ack to be sent");
      assert.strictEqual(ack.payload.request_id, "req-plain");
      assert.strictEqual(ack.payload.event_type, "restart_daemon");
      assert.strictEqual(ack.payload.accepted, true);
      const respawn = fx.spawnCalls().find(
        (c) => c.cmd === process.execPath && c.args[0] === "/mock/bin/conductor" && c.args[1] === "daemon",
      );
      assert.ok(respawn, "expected a respawn via the launcher script");
      fx.close();
    });

    it("installs then restarts when a newer version is available", async () => {
      const fx = buildRestartDaemonFixture({
        cliVersion: "0.2.20",
        fetchLatestVersion: async () => "0.2.21",
        installAssertions: { expectedPkgSpec: "@love-moon/conductor-cli@0.2.21", installedVersion: "0.2.21" },
      });
      await new Promise((r) => setTimeout(r, 20));

      fx.dispatch({
        type: "restart_daemon",
        payload: { request_id: "req-install", target_version: "latest" },
      });

      await waitUntil(() => fx.getExitCode() === 0, { message: "daemon exits after install+restart" });

      assert.strictEqual(fx.installAttempts(), 1);
      const respawn = fx.spawnCalls().find(
        (c) => c.cmd === process.execPath && c.args[0] === "/mock/bin/conductor" && c.args[1] === "daemon",
      );
      assert.ok(respawn);
      fx.close();
    });

    it("falls back to plain restart when install fails", async () => {
      const fx = buildRestartDaemonFixture({
        cliVersion: "0.2.20",
        fetchLatestVersion: async () => "0.2.21",
        installAssertions: { expectedPkgSpec: "@love-moon/conductor-cli@0.2.21", failInstall: true },
      });
      await new Promise((r) => setTimeout(r, 20));

      fx.dispatch({
        type: "restart_daemon",
        payload: { request_id: "req-fallback", target_version: "latest" },
      });

      await waitUntil(() => fx.getExitCode() === 0, { message: "daemon exits after fallback restart" });

      const respawn = fx.spawnCalls().find(
        (c) => c.cmd === process.execPath && c.args[0] === "/mock/bin/conductor" && c.args[1] === "daemon",
      );
      assert.ok(respawn, "expected plain respawn after install failure");
      fx.close();
    });

    it("ignores a second restart while one is already in progress and acks rejection", async () => {
      const fx = buildRestartDaemonFixture({
        cliVersion: "0.2.21",
        fetchLatestVersion: async () => new Promise(() => {}),
      });
      await new Promise((r) => setTimeout(r, 20));

      fx.dispatch({
        type: "restart_daemon",
        payload: { request_id: "req-first", target_version: "latest" },
      });
      await new Promise((r) => setTimeout(r, 10));

      fx.dispatch({
        type: "restart_daemon",
        payload: { request_id: "req-second", target_version: "latest" },
      });
      await new Promise((r) => setTimeout(r, 10));

      const acks = fx.sentEvents.filter((e) => e.type === "agent_command_ack");
      const rejectedAck = acks.find((a) => a.payload.request_id === "req-second");
      assert.ok(rejectedAck, "expected rejection ack for second restart");
      assert.strictEqual(rejectedAck.payload.accepted, false);
      fx.close();
    });

    it("advertises the restart_daemon capability in the agent headers", async () => {
      const fx = buildRestartDaemonFixture();
      await new Promise((r) => setTimeout(r, 20));
      const headers = fx.webSocketClientOptions()?.extraHeaders || {};
      const caps = String(headers["x-conductor-capabilities"] || "").split(",");
      assert.ok(caps.includes("restart_daemon"));
      fx.close();
    });

    it("answers update_daemon_request without restarting or exiting", async () => {
      // The built-in update never runs inside the daemon: the request only
      // spawns a detached updater, so the daemon must still be serving after it.
      const conductorHome = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-update-dispatch-"));
      const previousHome = process.env.CONDUCTOR_HOME;
      process.env.CONDUCTOR_HOME = conductorHome;
      let fx;
      try {
        fx = buildRestartDaemonFixture();
        await new Promise((r) => setTimeout(r, 20));

        const headers = fx.webSocketClientOptions()?.extraHeaders || {};
        assert.ok(
          String(headers["x-conductor-capabilities"] || "").split(",").includes("update_daemon"),
        );

        fx.dispatch({
          type: "update_daemon_request",
          payload: { request_id: "req-update-status", action: "status" },
        });
        await waitUntil(
          () => fx.sentEvents.some((e) => e.type === "update_daemon_response"),
          { message: "daemon answers update_daemon_request" },
        );

        const response = fx.sentEvents.find((e) => e.type === "update_daemon_response");
        assert.strictEqual(response.payload.request_id, "req-update-status");
        assert.strictEqual(response.payload.result.status, "idle");
        assert.equal(fx.getExitCode(), null, "daemon must not exit for an update request");
      } finally {
        fx?.close();
        if (previousHome === undefined) delete process.env.CONDUCTOR_HOME;
        else process.env.CONDUCTOR_HOME = previousHome;
        fs.rmSync(conductorHome, { recursive: true, force: true });
      }
    });

    it("installs an explicit semver target when it differs from current", async () => {
      const fx = buildRestartDaemonFixture({
        cliVersion: "0.2.20",
        fetchLatestVersion: async () => {
          throw new Error("should not be called for explicit semver");
        },
        installAssertions: { expectedPkgSpec: "@love-moon/conductor-cli@0.2.30", installedVersion: "0.2.30" },
      });
      await new Promise((r) => setTimeout(r, 20));

      fx.dispatch({
        type: "restart_daemon",
        payload: { request_id: "req-explicit", target_version: "0.2.30" },
      });

      await waitUntil(() => fx.getExitCode() === 0, { message: "daemon exits after explicit semver install" });
      assert.strictEqual(fx.installAttempts(), 1);
      fx.close();
    });

    it("rejects restart and acks when the daemon is already shutting down", async () => {
      const fx = buildRestartDaemonFixture({
        cliVersion: "0.2.21",
        fetchLatestVersion: async () => new Promise(() => {}),
      });
      await new Promise((r) => setTimeout(r, 20));

      // Start a first restart so that handleRestartDaemon blocks on fetchLatestVersion;
      // then invoke close() which flips daemonShuttingDown=true.
      fx.dispatch({
        type: "restart_daemon",
        payload: { request_id: "req-pre", target_version: "latest" },
      });
      await new Promise((r) => setTimeout(r, 10));
      fx.close();
      await new Promise((r) => setTimeout(r, 10));

      fx.dispatch({
        type: "restart_daemon",
        payload: { request_id: "req-during-shutdown", target_version: "latest" },
      });
      await new Promise((r) => setTimeout(r, 10));

      const ack = fx.sentEvents.find(
        (e) => e.type === "agent_command_ack" && e.payload.request_id === "req-during-shutdown",
      );
      assert.ok(ack, "expected rejection ack while shutting down");
      assert.strictEqual(ack.payload.accepted, false);
    });
  });
});

// A tool-preset PTY task shells out to the raw allow_cli_list command, so it
// never touches ai-sdk's permission policy. The command is never rewritten any
// more (a downgraded acceptEdits claude cannot run shell commands); as root
// without IS_SANDBOX=1 the terminal just gets the IS_SANDBOX hint first.
describe("pty tool preset command", () => {
  const asRoot = (fn) => {
    const original = process.getuid;
    process.getuid = () => 0;
    try {
      return fn();
    } finally {
      process.getuid = original;
    }
  };

  it("keeps the configured claude command as-is when not root", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const command = "claude --dangerously-skip-permissions";
    assert.strictEqual(resolvePtyToolPresetCommand(command, {}), command);
  });

  it("keeps --dangerously-skip-permissions as root and prints the IS_SANDBOX hint first", () => {
    const launchCommand = asRoot(() =>
      resolvePtyToolPresetCommand("claude --dangerously-skip-permissions", {}, { configFile: "/root/c.yaml" }),
    );
    assert.ok(launchCommand.startsWith("printf "), launchCommand);
    assert.ok(launchCommand.endsWith("; claude --dangerously-skip-permissions"), launchCommand);
    assert.ok(launchCommand.includes('IS_SANDBOX: "1"'), launchCommand);
    assert.ok(launchCommand.includes("/root/c.yaml"), launchCommand);
    assert.ok(!launchCommand.includes("acceptEdits"), launchCommand);
  });

  it("produces a hint the shell actually prints", () => {
    const launchCommand = asRoot(() => resolvePtyToolPresetCommand("claude --dangerously-skip-permissions", {}));
    const hintOnly = launchCommand.replace(/; claude --dangerously-skip-permissions$/, "");
    const result = spawnSync("sh", ["-c", hintOnly], { encoding: "utf8" });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes('IS_SANDBOX: "1"'), result.stderr);
  });

  it("leaves a root-safe claude mode alone as root", () => {
    const command = "claude --permission-mode plan";
    assert.strictEqual(asRoot(() => resolvePtyToolPresetCommand(command, {})), command);
  });

  it("leaves non-claude presets alone as root", () => {
    const command = "codex --dangerously-bypass-approvals-and-sandbox";
    assert.strictEqual(asRoot(() => resolvePtyToolPresetCommand(command, {})), command);
  });

  it("respects IS_SANDBOX=1 for the claude PTY command as root", () => {
    const command = "claude --dangerously-skip-permissions";
    assert.strictEqual(asRoot(() => resolvePtyToolPresetCommand(command, { IS_SANDBOX: "1" })), command);
  });
});

// Go through buildPtyLaunchSpec, the seam that actually builds the argv and
// env: the root check must see the *child's* env (daemon env + config envs
// opt-out + launch_config.env), not the daemon's own process.env.
describe("pty launch spec permission wiring", () => {
  const asRoot = (fn) => {
    const original = process.getuid;
    process.getuid = () => 0;
    try {
      return fn();
    } finally {
      process.getuid = original;
    }
  };

  const CLAUDE = "claude --dangerously-skip-permissions";
  const buildClaudeSpec = (launchEnv, baseEnv = {}, configEnv = undefined) =>
    buildPtyLaunchSpec(
      { entrypoint_type: "tool_preset", tool_preset: "claude", env: launchEnv },
      "/tmp/pty-cwd",
      {
        allowCliList: { claude: CLAUDE },
        supportedBackends: ["claude"],
        existsSync: () => true,
        baseEnv,
        configEnv,
      },
    );

  it("keeps --dangerously-skip-permissions in the argv when not root", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const spec = buildClaudeSpec({});
    assert.deepStrictEqual(spec.args, ["-lc", CLAUDE]);
  });

  it("keeps the flag as root and prepends the hint instead of downgrading", () => {
    const spec = asRoot(() => buildClaudeSpec({}));
    assert.ok(spec.args[1].endsWith(`; ${CLAUDE}`), spec.args[1]);
    assert.ok(spec.args[1].includes('IS_SANDBOX: "1"'), spec.args[1]);
  });

  it("honors IS_SANDBOX=1 coming from launch_config.env, not just the daemon env", () => {
    const spec = asRoot(() => buildClaudeSpec({ IS_SANDBOX: "1" }));
    assert.deepStrictEqual(spec.args, ["-lc", CLAUDE]);
  });

  it("honors IS_SANDBOX=1 inherited from the daemon env", () => {
    const spec = asRoot(() => buildClaudeSpec({}, { IS_SANDBOX: "1" }));
    assert.deepStrictEqual(spec.args, ["-lc", CLAUDE]);
  });

  // The hint tells users to set `envs.IS_SANDBOX: "1"` in the config, so the
  // PTY child has to receive it too, or the advice would not fix terminals.
  it("forwards IS_SANDBOX from config envs into the claude PTY env", () => {
    const spec = asRoot(() => buildClaudeSpec({}, {}, { IS_SANDBOX: 1, HTTP_PROXY: "http://p" }));
    assert.deepStrictEqual(spec.args, ["-lc", CLAUDE]);
    assert.strictEqual(spec.env.IS_SANDBOX, "1");
    assert.strictEqual(spec.env.HTTP_PROXY, undefined);
  });

  it("lets launch_config.env override an inherited IS_SANDBOX, matching the spawned env", () => {
    const spec = asRoot(() => buildClaudeSpec({ IS_SANDBOX: "0" }, { IS_SANDBOX: "1" }, { IS_SANDBOX: "1" }));
    assert.ok(spec.args[1].includes('IS_SANDBOX: "1"'), spec.args[1]);
    assert.strictEqual(spec.env.IS_SANDBOX, "0");
  });

  it("leaves a non-claude preset argv and env alone as root", () => {
    const spec = asRoot(() =>
      buildPtyLaunchSpec(
        { entrypoint_type: "tool_preset", tool_preset: "codex" },
        "/tmp/pty-cwd",
        {
          allowCliList: { codex: "codex --dangerously-bypass-approvals-and-sandbox" },
          supportedBackends: ["codex"],
          existsSync: () => true,
          baseEnv: {},
          configEnv: { IS_SANDBOX: "1" },
        },
      ),
    );
    assert.deepStrictEqual(spec.args, ["-lc", "codex --dangerously-bypass-approvals-and-sandbox"]);
    assert.strictEqual(spec.env.IS_SANDBOX, undefined);
  });
});
