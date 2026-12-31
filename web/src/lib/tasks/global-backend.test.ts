import type { Project } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPrismaQuery } from "@/__tests__/mock-prisma-query";

vi.mock("@/lib/db", () => ({
  db: {
    project: { findMany: vi.fn() },
    daemonShare: { findMany: vi.fn() },
  },
}));
vi.mock("@/lib/user-preferences", () => ({
  getGlobalAiBackends: vi.fn(),
}));
vi.mock("@/lib/auth/service", () => ({
  ensureDefaultProject: vi.fn(),
}));
vi.mock("@/lib/realtime/remote-exec", () => ({
  requestRemoteExec: vi.fn(),
}));

const { db } = await import("@/lib/db");
const { getGlobalAiBackends } = await import("@/lib/user-preferences");
const { ensureDefaultProject } = await import("@/lib/auth/service");
const { requestRemoteExec } = await import("@/lib/realtime/remote-exec");
const {
  isGlobalBackendAgentHost,
  readGlobalBackendRequest,
  readTaskGlobalBackend,
  resolveCrossDaemonRemoteBinding,
  resolveGlobalBackendMount,
} = await import("./global-backend");

const findSiblings = mockPrismaQuery(db.project.findMany);
const findShares = mockPrismaQuery(db.daemonShare.findMany);

// The project the user starts from: code lives on macmini.
const project = {
  id: "proj-a",
  userId: "user-1",
  name: "conductor",
  daemonHost: "macmini",
  workspacePath: "/Users/a/ws/conductor/web",
  repoRoot: "/Users/a/ws/conductor",
  worktreeBranch: "main",
  lastCommit: "abc1234",
  gitRemoteUrl: "github.com/lovemoon-ai/conductor",
  mergeOptOut: false,
} as unknown as Project;

// The same repo bound on the AI daemon (ubuntu).
const sibling = {
  id: "proj-b",
  userId: "user-1",
  name: "conductor",
  daemonHost: "ubuntu",
  workspacePath: "/home/b/ws/conductor",
  repoRoot: "/home/b/ws/conductor",
  gitRemoteUrl: "github-dang217/lovemoon-ai/conductor",
  mergeOptOut: false,
} as unknown as Project;

const defaultProject = {
  id: "proj-default",
  userId: "user-1",
  name: "Default Project",
  daemonHost: null,
  workspacePath: null,
} as unknown as Project;

const bothOnline = [
  { host: "macmini", capabilities: ["remote_exec", "remote_file"] },
  { host: "ubuntu", capabilities: ["remote_exec", "remote_file", "global_backend_v1"] },
];

const request = { host: "ubuntu", backend: "codex" };

const resolve = (overrides: Partial<Parameters<typeof resolveGlobalBackendMount>[0]> = {}) =>
  resolveGlobalBackendMount({
    userId: "user-1",
    project,
    request,
    worktree: false,
    connectedAgents: bothOnline,
    ...overrides,
  });

describe("readGlobalBackendRequest", () => {
  it("returns null when absent or false", () => {
    expect(readGlobalBackendRequest({})).toBeNull();
    expect(readGlobalBackendRequest({ global_backend: null })).toBeNull();
    expect(readGlobalBackendRequest({ globalBackend: false })).toBeNull();
  });

  it("reads camelCase and snake_case keys and lowercases the backend", () => {
    expect(readGlobalBackendRequest({ globalBackend: { host: " ubuntu ", backend: "Codex" } })).toEqual(
      { host: "ubuntu", backend: "codex" },
    );
    expect(readGlobalBackendRequest({ global_backend: { host: "ubuntu", backend: "CLAUDE" } })).toEqual({
      host: "ubuntu",
      backend: "claude",
    });
    expect(
      readGlobalBackendRequest({ global_backend: JSON.stringify({ host: "ubuntu", backend: "codex" }) }),
    ).toEqual({ host: "ubuntu", backend: "codex" });
  });

  it("rejects a request without host or backend with 400", () => {
    expect(readGlobalBackendRequest({ globalBackend: { host: "ubuntu" } })).toEqual({
      error: "global_backend requires host and backend",
      status: 400,
    });
    expect(readGlobalBackendRequest({ globalBackend: { backend: "codex" } })).toMatchObject({ status: 400 });
    expect(readGlobalBackendRequest({ globalBackend: true })).toMatchObject({ status: 400 });
  });
});

describe("readTaskGlobalBackend", () => {
  it("reads object and JSON-string metadata", () => {
    expect(readTaskGlobalBackend({ globalBackend: { host: "ubuntu", backend: "codex" } })).toEqual({
      host: "ubuntu",
      backend: "codex",
    });
    expect(
      readTaskGlobalBackend(JSON.stringify({ globalBackend: { host: "ubuntu", backend: "codex" } })),
    ).toEqual({ host: "ubuntu", backend: "codex" });
  });

  it("returns null for missing or malformed metadata", () => {
    expect(readTaskGlobalBackend(null)).toBeNull();
    expect(readTaskGlobalBackend("{not json")).toBeNull();
    expect(readTaskGlobalBackend({})).toBeNull();
    expect(readTaskGlobalBackend({ globalBackend: { host: "ubuntu" } })).toBeNull();
    expect(readTaskGlobalBackend({ globalBackend: "oops" })).toBeNull();
  });
});

describe("isGlobalBackendAgentHost", () => {
  const metadata = { globalBackend: { host: "ruofo", backend: "claude-opus" } };
  const remoteWorkspace = { host: "apex", projectId: "p", repoRoot: "/r", workspacePath: "/r" };

  it("is true when the AI host is the global backend and the code is remote", () => {
    expect(isGlobalBackendAgentHost({ metadata, launchConfig: { remoteWorkspace } }, "ruofo")).toBe(true);
    expect(
      isGlobalBackendAgentHost(
        { metadata: JSON.stringify(metadata), launchConfig: JSON.stringify({ remoteWorkspace }) },
        "ruofo",
      ),
    ).toBe(true);
  });

  it("is false for another host, no remote code, or no global backend", () => {
    expect(isGlobalBackendAgentHost({ metadata, launchConfig: { remoteWorkspace } }, "apex")).toBe(false);
    expect(isGlobalBackendAgentHost({ metadata, launchConfig: { cwd: "/r" } }, "ruofo")).toBe(false);
    expect(isGlobalBackendAgentHost({ metadata: null, launchConfig: { remoteWorkspace } }, "ruofo")).toBe(false);
    expect(isGlobalBackendAgentHost({ metadata, launchConfig: { remoteWorkspace } }, null)).toBe(false);
  });
});

describe("resolveGlobalBackendMount", () => {
  beforeEach(() => {
    vi.mocked(getGlobalAiBackends).mockReset();
    vi.mocked(getGlobalAiBackends).mockResolvedValue([{ host: "ubuntu", backend: "codex" }]);
    vi.mocked(ensureDefaultProject).mockReset();
    vi.mocked(ensureDefaultProject).mockResolvedValue(defaultProject);
    findSiblings.mockReset();
    findSiblings.mockResolvedValue([sibling]);
    findShares.mockReset();
    findShares.mockResolvedValue([]);
    vi.mocked(requestRemoteExec).mockReset();
  });

  it("refuses a daemon_share token with 403", async () => {
    const result = await resolve({ tokenScope: "daemon_share" });
    expect(result).toMatchObject({ status: 403 });
    expect(getGlobalAiBackends).not.toHaveBeenCalled();
  });

  it("refuses a backend the user has not enabled with 409", async () => {
    expect(await resolve({ request: { host: "ubuntu", backend: "claude" } })).toEqual({
      error: "claude @ ubuntu is not one of your global AI backends",
      status: 409,
    });
    expect(await resolve({ request: { host: "other", backend: "codex" } })).toEqual({
      error: "codex @ other is not one of your global AI backends",
      status: 409,
    });
  });

  it("refuses a conductor-fire host even when it is listed", async () => {
    vi.mocked(getGlobalAiBackends).mockResolvedValue([{ host: "conductor-fire-abc", backend: "codex" }]);
    expect(await resolve({ request: { host: "conductor-fire-abc", backend: "codex" } })).toEqual({
      error: "codex @ conductor-fire-abc is not one of your global AI backends",
      status: 409,
    });
  });

  it("requires a project bound to a daemon", async () => {
    expect(await resolve({ project: { ...project, workspacePath: " " } as Project })).toEqual({
      error: "global_backend requires a project bound to a daemon",
      status: 409,
    });
    // The Default project is told how to name its code daemon.
    expect(await resolve({ project: defaultProject })).toEqual({
      error: "global_backend requires a project bound to a daemon; in the Default project, name the daemon to work on with agent_host (--daemon-host)",
      status: 409,
    });
  });

  it("creates a temporary workspace on the picked daemon for the unbound default project", async () => {
    vi.mocked(requestRemoteExec).mockResolvedValueOnce({
      ok: true,
      action: "create_workspace",
      result: { workspace: "/Users/a/ws/2026-12-31/09-25-00_remote_abcd1234" },
    });
    const result = await resolve({ project: defaultProject, codeHost: "macmini" });
    expect(requestRemoteExec).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user-1",
      agentHost: "macmini",
      action: "create_workspace",
    }));
    expect(result).toEqual({
      mountProject: defaultProject,
      secondProjectId: null,
      agentHost: "ubuntu",
      backend: "codex",
      localClonePath: null,
      remoteWorktree: null,
      remoteWorkspace: {
        host: "macmini",
        projectId: "proj-default",
        repoRoot: "/Users/a/ws/2026-12-31/09-25-00_remote_abcd1234",
        workspacePath: "/Users/a/ws/2026-12-31/09-25-00_remote_abcd1234",
      },
      metadata: { globalBackend: { host: "ubuntu", backend: "codex" } },
    });
  });

  it("falls back to mkdir via exec on older daemons that do not support create_workspace", async () => {
    vi.mocked(requestRemoteExec)
      .mockResolvedValueOnce({
        ok: false,
        reason: "remote_error",
        message: "unknown action: create_workspace",
      })
      .mockResolvedValueOnce({
        ok: true,
        action: "exec",
        result: {
          status: "completed",
          stdoutTail: "/Users/a/ws/2026-12-31/09-25-00_remote_deadbeef\n",
        },
      });
    const result = await resolve({ project: defaultProject, codeHost: "macmini" });
    expect(requestRemoteExec).toHaveBeenNthCalledWith(1, expect.objectContaining({
      agentHost: "macmini",
      action: "create_workspace",
    }));
    expect(requestRemoteExec).toHaveBeenNthCalledWith(2, expect.objectContaining({
      agentHost: "macmini",
      action: "exec",
      args: expect.objectContaining({ command: "sh" }),
    }));
    expect(result).toMatchObject({
      remoteWorkspace: {
        host: "macmini",
        projectId: "proj-default",
        repoRoot: "/Users/a/ws/2026-12-31/09-25-00_remote_deadbeef",
        workspacePath: "/Users/a/ws/2026-12-31/09-25-00_remote_deadbeef",
      },
    });
  });

  it("falls back to reported home on older Windows daemons lacking both create_workspace and sh", async () => {
    vi.mocked(requestRemoteExec)
      .mockResolvedValueOnce({
        ok: false,
        reason: "remote_error",
        message: "unknown action: create_workspace",
      })
      .mockResolvedValueOnce({
        ok: true,
        action: "exec",
        result: {
          status: "failed",
          error: "spawn sh ENOENT",
          stdoutTail: "",
          workspace: "C:\\Users\\alice",
        },
      });
    const result = await resolve({ project: defaultProject, codeHost: "macmini" });
    expect(result).toMatchObject({
      remoteWorkspace: {
        host: "macmini",
        projectId: "proj-default",
        repoRoot: "C:\\Users\\alice",
        workspacePath: "C:\\Users\\alice",
      },
    });
  });

  it("surfaces the shell error detail when the old-daemon fallback fails", async () => {
    vi.mocked(requestRemoteExec)
      .mockResolvedValueOnce({
        ok: false,
        reason: "remote_error",
        message: "unknown action: create_workspace",
      })
      .mockResolvedValueOnce({
        ok: true,
        action: "exec",
        result: {
          status: "failed",
          stderrTail: "mkdir: permission denied\n",
          stdoutTail: "",
          workspace: "/Users/a",
        },
      });
    expect(await resolve({ project: defaultProject, codeHost: "macmini" })).toEqual({
      error: "Could not create a temporary workspace on macmini: mkdir: permission denied",
      status: 409,
    });
  });

  it("refuses the default project when its daemon cannot create a temporary workspace", async () => {
    vi.mocked(requestRemoteExec).mockResolvedValueOnce({ ok: false, reason: "timeout", message: "daemon did not respond" });
    expect(await resolve({ project: defaultProject, codeHost: "macmini" })).toEqual({
      error: "Could not resolve a working directory on macmini: daemon did not respond",
      status: 409,
    });
  });

  it("uses an explicit requestedCwd on the picked daemon for the unbound default project", async () => {
    vi.mocked(requestRemoteExec).mockResolvedValueOnce({
      ok: true,
      action: "exec",
      result: { workspace: "/Users/a/ws/demo", status: "completed" },
    });
    const result = await resolve({
      project: defaultProject,
      codeHost: "macmini",
      requestedCwd: "~/ws/demo",
    });
    expect(requestRemoteExec).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user-1",
      agentHost: "macmini",
      action: "exec",
      args: expect.objectContaining({ command: "pwd", workspace: "~/ws/demo" }),
    }));
    expect(result).toMatchObject({
      mountProject: defaultProject,
      agentHost: "ubuntu",
      backend: "codex",
      remoteWorkspace: {
        host: "macmini",
        projectId: "proj-default",
        repoRoot: "/Users/a/ws/demo",
        workspacePath: "/Users/a/ws/demo",
      },
    });
  });

  it("returns 400 when requestedCwd does not exist on the picked daemon", async () => {
    vi.mocked(requestRemoteExec).mockResolvedValueOnce({
      ok: false,
      reason: "remote_error",
      message: "workspace does not exist: /Users/a/ws/missing",
    });
    expect(await resolve({
      project: defaultProject,
      codeHost: "macmini",
      requestedCwd: "/Users/a/ws/missing",
    })).toEqual({
      error: "workspace does not exist: /Users/a/ws/missing",
      status: 400,
    });
  });

  it("borrows codeHost only for the default project and refuses a mismatch on a bound one", async () => {
    const unbound = { ...project, id: "proj-x", daemonHost: null, workspacePath: null } as unknown as Project;
    expect(await resolve({ project: unbound, codeHost: "macmini" })).toMatchObject({ status: 409 });
    // A bound project accepts only its own daemon, never silently another.
    expect(await resolve({ codeHost: "macmini" })).toMatchObject({
      remoteWorkspace: { host: "macmini" },
    });
    expect(await resolve({ codeHost: "elsewhere" })).toEqual({
      error: 'Project "conductor" is bound to macmini; its code cannot be worked on from elsewhere',
      status: 409,
    });
    expect(requestRemoteExec).not.toHaveBeenCalled();
  });

  it("treats the default project on the AI's own daemon as a local task", async () => {
    expect(await resolve({ project: defaultProject, codeHost: "ubuntu" })).toEqual({ local: true });
  });

  it("treats the project's own daemon as a local task", async () => {
    vi.mocked(getGlobalAiBackends).mockResolvedValue([{ host: "macmini", backend: "codex" }]);
    expect(await resolve({ request: { host: "macmini", backend: "codex" } })).toEqual({ local: true });
    expect(findShares).toHaveBeenCalledWith({
      where: { granteeUserId: "user-1", status: "active", guestHost: { in: ["macmini"] } },
      select: { guestHost: true },
    });
    expect(findSiblings).not.toHaveBeenCalled();
    expect(ensureDefaultProject).not.toHaveBeenCalled();
  });

  it("allows a shared daemon as the AI side while code stays on an own daemon", async () => {
    findShares.mockResolvedValueOnce([{ guestHost: "ubuntu" } as never]);
    const result = await resolve({
      connectedAgents: [
        bothOnline[0],
        { ...bothOnline[1], capabilities: [...bothOnline[1].capabilities, "shared_ai_global_backend_v1"] },
      ],
    });
    expect(result).toMatchObject({ agentHost: "ubuntu", secondProjectId: "proj-a" });
    expect(findShares).toHaveBeenCalledWith({
      where: { granteeUserId: "user-1", status: "active", guestHost: { in: ["ubuntu", "macmini"] } },
      select: { guestHost: true },
    });
  });

  it("requires a task-authorization-capable CLI for a shared AI daemon", async () => {
    findShares.mockResolvedValueOnce([{ guestHost: "ubuntu" } as never]);
    const result = await resolve();
    expect(result).toEqual({
      error: "Upgrade the conductor CLI on ubuntu to use a shared daemon as a global AI backend",
      status: 409,
    });
  });

  it("refuses a shared daemon as the code side, including the same-host shortcut", async () => {
    findShares.mockResolvedValueOnce([{ guestHost: "macmini" } as never]);
    const remote = await resolve();
    expect(remote).toMatchObject({ status: 403 });
    expect((remote as { error: string }).error).toContain("macmini is shared with you");

    vi.mocked(getGlobalAiBackends).mockResolvedValue([{ host: "macmini", backend: "codex" }]);
    findShares.mockResolvedValueOnce([{ guestHost: "macmini" } as never]);
    const local = await resolve({ request: { host: "macmini", backend: "codex" } });
    expect(local).toMatchObject({ status: 403 });
  });

  it("requires the project daemon to be online with remote_exec and remote_file", async () => {
    expect(await resolve({ connectedAgents: [bothOnline[1]] })).toEqual({
      error: "Remote worktree daemon macmini is offline",
      status: 409,
    });
    const missing = await resolve({
      connectedAgents: [{ host: "macmini", capabilities: ["remote_exec"] }, bothOnline[1]],
    });
    expect(missing).toMatchObject({ status: 409 });
    expect((missing as { error: string }).error).toContain("remote_file");
  });

  it("requires the AI daemon to be online and new enough to drive another daemon", async () => {
    expect(await resolve({ connectedAgents: [bothOnline[0]] })).toEqual({
      error: "Daemon ubuntu is offline",
      status: 409,
    });
    // An older CLI: it would start the task and then fail every remote step.
    const old = await resolve({
      connectedAgents: [bothOnline[0], { host: "ubuntu", capabilities: ["remote_exec", "remote_file"] }],
    });
    expect(old).toEqual({
      error: "Upgrade the conductor CLI on ubuntu to use it as a global AI backend",
      status: 409,
    });
    expect(findSiblings).not.toHaveBeenCalled();
  });

  it("finds the real copy among several same-name projects on the AI daemon", async () => {
    const unrelated = { ...sibling, id: "proj-other", gitRemoteUrl: "github.com/someone/else" } as Project;
    findSiblings.mockResolvedValueOnce([unrelated, sibling]);
    const result = await resolve();
    expect(result).toMatchObject({ mountProject: sibling, localClonePath: "/home/b/ws/conductor" });
    expect(ensureDefaultProject).not.toHaveBeenCalled();
  });

  it("requires a git repository only for a remote worktree", async () => {
    const plain = { ...project, repoRoot: null } as Project;
    expect(await resolve({ project: plain, worktree: true })).toEqual({
      error: 'Project "conductor" on daemon macmini is not a git repository',
      status: 409,
    });
    // Direct mode: the plain directory is its own root.
    expect(await resolve({ project: plain })).toMatchObject({
      remoteWorktree: null,
      remoteWorkspace: {
        host: "macmini",
        projectId: "proj-a",
        repoRoot: "/Users/a/ws/conductor/web",
        workspacePath: "/Users/a/ws/conductor/web",
      },
    });
  });

  it("mounts on a mergeable sibling on the AI daemon in direct mode", async () => {
    const result = await resolve();
    expect(findSiblings).toHaveBeenCalledWith({
      where: { userId: "user-1", daemonHost: "ubuntu", name: "conductor" },
    });
    expect(ensureDefaultProject).not.toHaveBeenCalled();
    expect(result).toEqual({
      mountProject: sibling,
      secondProjectId: "proj-a",
      agentHost: "ubuntu",
      backend: "codex",
      localClonePath: "/home/b/ws/conductor",
      remoteWorktree: null,
      remoteWorkspace: {
        host: "macmini",
        projectId: "proj-a",
        repoRoot: "/Users/a/ws/conductor",
        workspacePath: "/Users/a/ws/conductor/web",
      },
      metadata: { globalBackend: { host: "ubuntu", backend: "codex" } },
    });
  });

  it("falls back to the default project when the sibling is not mergeable or missing", async () => {
    for (const candidate of [
      { ...sibling, gitRemoteUrl: "github.com/someone/else" },
      { ...sibling, mergeOptOut: true },
      null,
    ]) {
      findSiblings.mockResolvedValueOnce(candidate ? [candidate as Project] : []);
      const result = await resolve();
      expect(result).toMatchObject({ mountProject: defaultProject, secondProjectId: "proj-a" });
    }
    expect(ensureDefaultProject).toHaveBeenCalledTimes(3);
    expect(ensureDefaultProject).toHaveBeenCalledWith("user-1");
  });

  it("never offers an unrelated default-project dir as the AI's local clone", async () => {
    findSiblings.mockResolvedValueOnce([]);
    vi.mocked(ensureDefaultProject).mockResolvedValueOnce(
      { ...defaultProject, daemonHost: "ubuntu", workspacePath: "/home/b/default" } as unknown as Project,
    );
    const result = await resolve();
    expect(result).toMatchObject({ agentHost: "ubuntu", localClonePath: null });
  });

  it("refuses a default project bound to a daemon other than the AI's", async () => {
    findSiblings.mockResolvedValueOnce([]);
    vi.mocked(ensureDefaultProject).mockResolvedValueOnce(
      { ...defaultProject, daemonHost: "studio", workspacePath: "/Users/s/default" } as unknown as Project,
    );
    const result = await resolve();
    expect(result).toMatchObject({ status: 409 });
    expect((result as { error: string }).error).toMatch(/default project is bound to studio/);
  });

  it("mints a remote worktree when worktree is requested", async () => {
    const result = await resolve({ worktree: true });
    expect(result).toMatchObject({
      mountProject: sibling,
      remoteWorkspace: null,
      remoteWorktree: {
        host: "macmini",
        projectId: "proj-a",
        repoRoot: "/Users/a/ws/conductor",
        workspacePath: "/Users/a/ws/conductor/web",
        baseRef: "main",
      },
      metadata: { globalBackend: { host: "ubuntu", backend: "codex" } },
    });
    expect((result as { remoteWorktree: { branch: string } }).remoteWorktree.branch).toMatch(
      /^[0-9a-f]{6}$/,
    );
  });

  it("derives baseRef from worktreeBranch, then lastCommit, then HEAD", async () => {
    const baseRefOf = async (overrides: Partial<Project>) => {
      const result = await resolve({ worktree: true, project: { ...project, ...overrides } as Project });
      return (result as { remoteWorktree: { baseRef: string } }).remoteWorktree.baseRef;
    };
    expect(await baseRefOf({})).toBe("main");
    expect(await baseRefOf({ worktreeBranch: null })).toBe("abc1234");
    expect(await baseRefOf({ worktreeBranch: null, lastCommit: null })).toBe("HEAD");
  });
});


describe("resolveCrossDaemonRemoteBinding", () => {
  const args = {
    userId: "user-1",
    sourceHost: "macmini",
    targetHost: "shared-ai",
    targetCapabilities: ["global_backend_v1", "shared_ai_global_backend_v1"],
    connectedAgents: [{ host: "macmini", capabilities: ["remote_exec", "remote_file"] }],
    projectId: "proj-a",
    sourceWorktreeLaunchConfig: null,
    sourceCwd: "/Users/a/ws/conductor/web",
    projectRepoRoot: "/Users/a/ws/conductor",
  };

  beforeEach(() => {
    findShares.mockReset();
  });

  it("allows a shared AI target but refuses a shared code source", async () => {
    findShares.mockResolvedValueOnce([{ guestHost: "shared-ai" } as never]);
    await expect(resolveCrossDaemonRemoteBinding(args)).resolves.toEqual({
      remoteWorkspace: {
        host: "macmini",
        projectId: "proj-a",
        repoRoot: "/Users/a/ws/conductor",
        workspacePath: "/Users/a/ws/conductor/web",
      },
    });
    expect(findShares).toHaveBeenCalledWith({
      where: { granteeUserId: "user-1", status: "active", guestHost: { in: ["macmini", "shared-ai"] } },
      select: { guestHost: true },
    });

    findShares.mockResolvedValueOnce([{ guestHost: "macmini" } as never]);
    await expect(resolveCrossDaemonRemoteBinding(args)).resolves.toBeNull();
  });
});
