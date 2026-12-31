import { mockPrismaQuery } from '@/__tests__/mock-prisma-query';
import { describe, it, expect, vi, beforeEach } from "vitest";
import { GET, POST, resetTaskListRateLimitForTests } from "@/app/api/tasks/route";
import { createMockRequest, createTestToken, extractJson } from "@/__tests__/helpers";
import * as authService from "@/lib/auth/service";

const countActiveScheduledMessagesForTasksMock = vi.hoisted(() => vi.fn());
const mergeRelatedTaskCardGroupMock = vi.hoisted(() => vi.fn());
const getGlobalAiBackendsMock = vi.hoisted(() => vi.fn());
const requestRemoteExecMock = vi.hoisted(() => vi.fn());
const resolveProjectAgentsRegistryMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/realtime/hub", () => ({
  realtimeHub: {
    broadcast: vi.fn(),
    bindTaskToAgent: vi.fn(),
    sendToAgent: vi.fn(),
    sendToAgentHost: vi.fn(),
    getTaskAgentHost: vi.fn(),
    getAgentsForUser: vi.fn().mockReturnValue([]),
    hasAgentHost: vi.fn().mockReturnValue(false),
    getAgentDisconnectAt: vi.fn().mockReturnValue(null),
    unbindTask: vi.fn(),
    notifyTaskStatus: vi.fn(),
    broadcastToUser: vi.fn(),
  },
}));

vi.mock("@/lib/realtime/remote-exec", () => ({
  requestRemoteExec: requestRemoteExecMock,
}));

vi.mock("@/lib/realtime/agent-outbox", () => ({
  enqueueAndAttemptAgentCommand: vi.fn(),
  enqueueAgentCommand: vi.fn(),
  isMissingAgentOutboxTableError: () => false,
}));

vi.mock("@/lib/tasks/scheduled-messages", () => ({
  countActiveScheduledMessagesForTasks: countActiveScheduledMessagesForTasksMock,
}));

vi.mock("@/lib/user-preferences", () => ({
  mergeRelatedTaskCardGroup: mergeRelatedTaskCardGroupMock,
  getGlobalAiBackends: getGlobalAiBackendsMock,
}));

vi.mock("@/lib/projects/daemon-binding", () => ({
  resolveProjectAgentsRegistry: resolveProjectAgentsRegistryMock,
}));

vi.mock("@/lib/subscription/service", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/subscription/service")>();
  return {
    ...mod,
    checkAndUpdateExpiredSubscription: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({
  db: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    task: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    ptySession: {
      create: vi.fn(),
    },
    project: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    defaultProject: {
      findUnique: vi.fn(),
    },
    daemonShare: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    message: {
      create: vi.fn(),
      findMany: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
    attachedTerminal: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  },
}));

const { db } = await import("@/lib/db");
const { realtimeHub } = await import("@/lib/realtime/hub");
const { enqueueAndAttemptAgentCommand } = await import("@/lib/realtime/agent-outbox");

const prismaError = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

let defaultProjectId: string | null = null;
const setDefaultProjectId = (projectId: string | null) => {
  defaultProjectId = projectId;
  mockPrismaQuery(db.defaultProject.findUnique).mockImplementation(async () =>
    defaultProjectId ? ({ projectId: defaultProjectId } as any) : null,
  );
};

describe("/api/tasks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetTaskListRateLimitForTests();
    defaultProjectId = null;
    vi.mocked(db.$transaction).mockImplementation(async (callback: any) =>
      typeof callback === "function"
        ? callback({
            task: db.task,
            ptySession: db.ptySession,
            message: db.message,
          })
        : Array.isArray(callback)
          ? Promise.all(callback)
          : callback,
    );
    vi.mocked(db.task.findMany).mockResolvedValue([]);
    vi.mocked(db.task.findFirst).mockResolvedValue(null);
    mergeRelatedTaskCardGroupMock.mockResolvedValue({
      version: 1,
      revision: 1,
      scopes: {},
    });
    countActiveScheduledMessagesForTasksMock.mockResolvedValue(new Map());
    resolveProjectAgentsRegistryMock.mockResolvedValue([]);
    vi.mocked(db.attachedTerminal.findMany).mockResolvedValue([]);
    vi.mocked(db.attachedTerminal.findUnique).mockResolvedValue(null);
    vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([]);
    vi.mocked(realtimeHub.hasAgentHost).mockReturnValue(false);
    vi.mocked(realtimeHub.getAgentDisconnectAt).mockReturnValue(null);
    vi.mocked(enqueueAndAttemptAgentCommand).mockResolvedValue({
      requestId: "req-1",
      delivered: false,
    } as any);
    vi.mocked(db.ptySession.create).mockResolvedValue({
      id: "pty-1",
      taskId: "task-pty-1",
      state: "pending",
      entrypointType: "tool_preset",
      toolPreset: "codex",
      commandJson: null,
      cwd: "/tmp/worktree",
      envJson: null,
      shell: "/bin/zsh",
      pid: null,
      cols: 120,
      rows: 40,
      lastOutputSeq: 0,
      startedAt: null,
      closedAt: null,
      createdAt: new Date("2024-01-01T00:00:00.000Z"),
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    } as any);
    vi.mocked(db.user.findUnique).mockResolvedValue({
      id: "user-1",
      email: "test@example.com",
      phone: null,
      subscriptionStatus: "ACTIVE",
      subscriptionTier: "PLUS",
      subscriptionEndsAt: new Date(Date.now() + 86400000),
      trialEndsAt: null,
      lastPaymentAt: null,
    } as any);
    vi.mocked(db.message.findMany).mockResolvedValue([]);
    vi.mocked(db.$queryRaw).mockResolvedValue([] as any);
    vi.mocked(db.task.update).mockResolvedValue({
      id: "task-updated",
      updatedAt: new Date("2024-01-03T00:00:00.000Z"),
    } as any);
    setDefaultProjectId(null);
  });

  describe("GET", () => {
    it("should return 401 when not authenticated", async () => {
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(null);

      const request = createMockRequest({});
      const response = await GET(request);
      const data = await extractJson(response);

      expect(response.status).toBe(401);
      expect(data.error).toBe("Unauthorized");
    });

    it("returns only the fields needed to reconcile one daemon", async () => {
      vi.spyOn(authService, "authenticateToken").mockResolvedValue({ id: "user-1", email: "test@example.com", phone: null });
      vi.mocked(db.task.findMany).mockResolvedValue([{
        id: "task-1",
        projectId: "proj-1",
        agentHost: "apex",
        status: "running",
        createdAt: new Date("2026-11-20T00:00:00.000Z"),
      }] as any);

      const response = await GET(createMockRequest({
        token: createTestToken("user-1"),
        url: "http://localhost:6152/api/tasks?view=reconcile&agent_host=apex",
      }));
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data).toEqual([{
        id: "task-1",
        project_id: "proj-1",
        agent_host: "apex",
        status: "running",
        created_at: "2026-11-20T00:00:00.000Z",
      }]);
      expect(db.task.findMany).toHaveBeenCalledWith({
        where: {
          project: { userId: "user-1" },
          agentHost: "apex",
          achievedAt: null,
        },
        select: {
          id: true,
          projectId: true,
          agentHost: true,
          status: true,
          createdAt: true,
        },
      });
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.attachedTerminal.findMany).not.toHaveBeenCalled();
      expect(countActiveScheduledMessagesForTasksMock).not.toHaveBeenCalled();
    });

    it("requires agent_host for the reconcile view", async () => {
      vi.spyOn(authService, "authenticateToken").mockResolvedValue({ id: "user-1", email: "test@example.com", phone: null });

      const response = await GET(createMockRequest({
        token: createTestToken("user-1"),
        url: "http://localhost:6152/api/tasks?view=reconcile",
      }));

      expect(response.status).toBe(400);
      expect(db.task.findMany).not.toHaveBeenCalled();
    });

    it("rate limits repeated full task lists without blocking browser or reconcile reads", async () => {
      vi.spyOn(authService, "authenticateToken").mockResolvedValue({ id: "user-1", email: "test@example.com", phone: null });
      const request = (url: string) => createMockRequest({
        token: createTestToken("user-1"),
        url,
        headers: { "x-real-ip": "203.0.113.10" },
      });

      const first = await GET(request("http://localhost:6152/api/tasks"));
      const second = await GET(request("http://localhost:6152/api/tasks"));
      const secondBody = await extractJson(second);
      const browser = await GET(request("http://localhost:6152/api/tasks?recover_stale=1"));
      const reconcile = await GET(request("http://localhost:6152/api/tasks?view=reconcile&agent_host=apex"));
      const filtered = await GET(request("http://localhost:6152/api/tasks?project_id=proj-1&project_scope=real"));

      expect(first.status).toBe(200);
      expect(second.status).toBe(429);
      expect(secondBody).toMatchObject({ error: "task_list_rate_limited" });
      expect(second.headers.get("Retry-After")).toBe("60");
      expect(browser.status).toBe(200);
      expect(reconcile.status).toBe(200);
      expect(filtered.status).toBe(200);
      expect(db.task.findMany).toHaveBeenCalledTimes(4);
    });

    it("keeps the reconcile view available when achieved_at is missing", async () => {
      vi.spyOn(authService, "authenticateToken").mockResolvedValue({ id: "user-1", email: "test@example.com", phone: null });
      vi.mocked(db.task.findMany)
        .mockRejectedValueOnce(
          prismaError("P2022", 'The column `tasks.achieved_at` does not exist in the current database.'),
        )
        .mockResolvedValueOnce([{
          id: "task-legacy",
          projectId: "proj-1",
          agentHost: "apex",
          status: "running",
          createdAt: new Date("2026-11-20T00:00:00.000Z"),
        }] as any);

      const response = await GET(createMockRequest({
        token: createTestToken("user-1"),
        url: "http://localhost:6152/api/tasks?view=reconcile&agent_host=apex",
      }));
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data).toEqual([expect.objectContaining({ id: "task-legacy" })]);
      const fallbackArgs = vi.mocked(db.task.findMany).mock.calls[1][0] as any;
      expect(fallbackArgs.where.achievedAt).toBeUndefined();
    });

    it("returns the metadata needed by optional workspace columns without presentation preferences", async () => {
      vi.spyOn(authService, "authenticateToken").mockResolvedValue({ id: "user-1", email: "test@example.com", phone: null });
      vi.mocked(db.task.findMany).mockResolvedValue([{
        id: "compact-task", projectId: "project-1", title: "Review workspace layout", status: "completed",
        taskType: "ai_task", agentHost: "dev-host", executionHost: "dev-host", backendType: "codex",
        metadata: JSON.stringify({ worktreeBranch: "feature/layout" }),
        createdAt: new Date("2026-09-17T08:00:00Z"), updatedAt: new Date("2026-09-17T09:00:00Z"),
      }] as any);
      vi.mocked(db.$queryRaw).mockResolvedValue([
        { task_id: "compact-task", role: "assistant", content: "Layout checked" },
      ] as any);
      const response = await GET(createMockRequest({ token: createTestToken("user-1") }));
      const data = await extractJson(response);
      expect(response.status).toBe(200);
      expect(data).toHaveLength(1);
      expect(data[0]).toMatchObject({
        id: "compact-task", project_id: "project-1", task_type: "ai_task", backend_type: "codex",
        agent_host: "dev-host", metadata: { worktreeBranch: "feature/layout" },
        last_assistant_message: "Layout checked", updated_at: "2026-09-17T09:00:00.000Z",
      });
    });

    it("should return user tasks when authenticated", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockTasks = [
        {
          id: "task-1",
          projectId: "proj-1",
          title: "Task 1",
          status: "pending",
          agentHost: null,
          executionHost: null,
          backendType: null,
          sessionId: null,
          sessionFilePath: null,
          metadata: JSON.stringify({ key: "value" }),
          ptySession: {
            id: "pty-1",
            taskId: "task-1",
            state: "exited",
            entrypointType: "shell",
            toolPreset: null,
            commandJson: null,
            cwd: "/tmp/worktree",
            envJson: null,
            shell: "/bin/zsh",
            pid: 1234,
            cols: 120,
            rows: 40,
            lastOutputSeq: 9,
            startedAt: new Date("2024-01-01T00:00:00.000Z"),
            closedAt: new Date("2024-01-01T00:05:00.000Z"),
            createdAt: new Date("2024-01-01T00:00:00.000Z"),
            updatedAt: new Date("2024-01-01T00:05:00.000Z"),
          },
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        },
      ];

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue(mockTasks as any);
      countActiveScheduledMessagesForTasksMock.mockResolvedValue(new Map([["task-1", 2]]));
      // Previews now come from a window-function raw query that returns only
      // the latest user + assistant row per task (shape: task_id/role/content).
      vi.mocked(db.$queryRaw).mockResolvedValue([
        { task_id: "task-1", role: "assistant", content: "Assistant reply" },
        { task_id: "task-1", role: "user", content: "User prompt" },
      ] as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({ token });
      const response = await GET(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data).toHaveLength(1);
      expect(data[0].id).toBe("task-1");
      expect(data[0].title).toBe("Task 1");
      expect(data[0].task_type).toBe("ai_task");
      expect(data[0].launch_config).toBeNull();
      expect(data[0].last_user_message).toBe("User prompt");
      expect(data[0].last_assistant_message).toBe("Assistant reply");
      expect(data[0].active_scheduled_message_count).toBe(2);
      expect(data[0].activeScheduledMessageCount).toBe(2);
      expect(countActiveScheduledMessagesForTasksMock).toHaveBeenCalledWith({
        userId: "user-1",
        taskIds: ["task-1"],
      });
      expect(data[0].pty_session).toEqual(
        expect.objectContaining({
          id: "pty-1",
          state: "exited",
          pid: 1234,
          last_output_seq: 9,
        }),
      );
    });

    it("falls back to a per-message scan when the raw preview query is rejected by the dialect", async () => {
      // Guards buildTaskMessagePreviews' fallback path: if $queryRaw throws
      // (e.g. Postgres uuid-vs-text on the IN list), previews must still be
      // populated from db.message.findMany rather than 500-ing the whole list.
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue([
        {
          id: "task-1",
          projectId: "proj-1",
          title: "Task 1",
          status: "pending",
          metadata: null,
          ptySession: null,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        },
      ] as any);
      vi.mocked(db.$queryRaw).mockRejectedValue(new Error("operator does not exist: uuid = text"));
      vi.mocked(db.message.findMany).mockResolvedValue([
        { taskId: "task-1", role: "assistant", content: "Fallback assistant" },
        { taskId: "task-1", role: "user", content: "Fallback user" },
      ] as any);

      const response = await GET(createMockRequest({ token: createTestToken("user-1") }));
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data[0].last_user_message).toBe("Fallback user");
      expect(data[0].last_assistant_message).toBe("Fallback assistant");
      expect(db.message.findMany).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it("sorts refreshed task lists by latest activity so mobile returns keep new-message tasks on top", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue([
        {
          id: "task-older-created",
          projectId: "proj-1",
          title: "Older but recently active",
          status: "running",
          agentHost: null,
          executionHost: null,
          backendType: null,
          sessionId: null,
          sessionFilePath: null,
          metadata: null,
          ptySession: null,
          createdAt: new Date("2024-01-01T00:00:00.000Z"),
          updatedAt: new Date("2024-01-01T00:10:00.000Z"),
        },
        {
          id: "task-newer-created",
          projectId: "proj-1",
          title: "Newer but idle",
          status: "running",
          agentHost: null,
          executionHost: null,
          backendType: null,
          sessionId: null,
          sessionFilePath: null,
          metadata: null,
          ptySession: null,
          createdAt: new Date("2024-01-01T00:05:00.000Z"),
          updatedAt: new Date("2024-01-01T00:05:00.000Z"),
        },
      ] as any);

      const token = createTestToken("user-1");
      const response = await GET(createMockRequest({ token }));
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.map((task: { id: string }) => task.id)).toEqual([
        "task-older-created",
        "task-newer-created",
      ]);
    });

    it("should filter by project_id when provided", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue([]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        token,
        url: "http://localhost:6152/api/tasks?project_id=proj-1",
      });
      await GET(request);

      // The filter honours the display-only `secondProjectId` override: tasks
      // natively in `proj-1` (not moved out) OR moved into it are included.
      expect(db.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [
              { projectId: "proj-1", secondProjectId: null },
              { secondProjectId: "proj-1" },
            ],
          }),
        })
      );
    });

    it("filters by project_ids when listing tasks across a merged cross-daemon group", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue([]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        token,
        url: "http://localhost:6152/api/tasks?project_ids=proj-a,proj-b",
      });
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(db.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [
              { projectId: { in: ["proj-a", "proj-b"] }, secondProjectId: null },
              { secondProjectId: { in: ["proj-a", "proj-b"] } },
            ],
          }),
        }),
      );
    });

    it("filters by the real projectId when project_scope=real", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue([]);

      const token = createTestToken("user-1");
      await GET(createMockRequest({
        token,
        url: "http://localhost:6152/api/tasks?project_id=proj-1&project_scope=real",
      }));
      await GET(createMockRequest({
        token,
        url: "http://localhost:6152/api/tasks?project_ids=proj-a,proj-b&project_scope=real",
      }));

      // The SDK's `list_tasks` and the project-delete impact count rely on
      // this: a task filed elsewhere is still listed under its real project,
      // and a task filed INTO the project is not.
      expect(db.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ projectId: "proj-1" }),
        }),
      );
      expect(db.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ projectId: { in: ["proj-a", "proj-b"] } }),
        }),
      );
      for (const [args] of vi.mocked(db.task.findMany).mock.calls as any[]) {
        expect(args?.where?.OR).toBeUndefined();
      }
    });

    it("rejects requests that combine project_id and project_ids", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue([]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        token,
        url: "http://localhost:6152/api/tasks?project_id=proj-a&project_ids=proj-b",
      });
      const response = await GET(request);

      expect(response.status).toBe(400);
      const body = await extractJson(response);
      expect(body.error).toBe("Specify either project_id or project_ids, not both");
      expect(db.task.findMany).not.toHaveBeenCalled();
    });

    it("falls back to legacy task reads when PTY schema columns are missing", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany)
        .mockRejectedValueOnce(
          prismaError("P2022", 'The column `tasks.task_type` does not exist in the current database.'),
        )
        .mockResolvedValueOnce([
          {
            id: "task-legacy-1",
            projectId: "proj-1",
            title: "Legacy Task",
            status: "running",
            agentHost: "daemon-a",
            executionHost: "daemon-a",
            backendType: "codex",
            sessionId: null,
            sessionFilePath: null,
            metadata: JSON.stringify({ source: "legacy" }),
            createdAt: new Date("2024-01-01T00:00:00.000Z"),
            updatedAt: new Date("2024-01-01T00:01:00.000Z"),
          },
        ] as any);

      const token = createTestToken("user-1");
      const response = await GET(createMockRequest({ token }));
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(db.task.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          select: expect.objectContaining({
            id: true,
            projectId: true,
            title: true,
            status: true,
            agentHost: true,
            executionHost: true,
            backendType: true,
            sessionId: true,
            sessionFilePath: true,
            metadata: true,
          }),
        }),
      );
      expect(data).toEqual([
        expect.objectContaining({
          id: "task-legacy-1",
          task_type: "ai_task",
          launch_config: null,
          pty_session: null,
        }),
      ]);
    });

    it("falls back to legacy task reads when the achieved_at column is missing", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany)
        .mockRejectedValueOnce(
          prismaError("P2022", 'The column `tasks.achieved_at` does not exist in the current database.'),
        )
        .mockResolvedValueOnce([
          {
            id: "task-preachieve-1",
            projectId: "proj-1",
            title: "Pre-migration Task",
            status: "running",
            agentHost: "daemon-a",
            executionHost: "daemon-a",
            backendType: "codex",
            sessionId: null,
            sessionFilePath: null,
            metadata: null,
            createdAt: new Date("2024-01-01T00:00:00.000Z"),
            updatedAt: new Date("2024-01-01T00:01:00.000Z"),
          },
        ] as any);

      const token = createTestToken("user-1");
      const response = await GET(createMockRequest({ token }));
      const data = await extractJson(response);

      // The endpoint must degrade gracefully instead of 500-ing on a
      // pre-migration DB, and the fallback query must NOT reference achieved_at.
      expect(response.status).toBe(200);
      const fallbackArgs = vi.mocked(db.task.findMany).mock.calls[1][0] as any;
      expect(fallbackArgs.where.achievedAt).toBeUndefined();
      expect(data).toEqual([
        expect.objectContaining({ id: "task-preachieve-1", achievedAt: null }),
      ]);
    });

    it("degrades a filtered list to a plain projectId filter when second_project_id is missing", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);

      // Simulate a DB that predates the second_project_id migration: any query
      // that references the column (OR filter WHERE, or the default column
      // SELECT) throws; only the plain projectId filter with a legacy select
      // succeeds.
      mockPrismaQuery(db.task.findMany).mockImplementation(async (args: any) => {
        const where = args?.where ?? {};
        const referencesSecondProjectInWhere = Array.isArray(where.OR);
        const selectsAllColumns = !args?.select; // include path selects second_project_id
        if (referencesSecondProjectInWhere || selectsAllColumns) {
          throw prismaError(
            "P2022",
            "The column `tasks.second_project_id` does not exist in the current database.",
          );
        }
        return [
          {
            id: "task-degraded-1",
            projectId: "proj-1",
            title: "Degraded Task",
            status: "running",
            agentHost: "daemon-a",
            executionHost: "daemon-a",
            backendType: "codex",
            sessionId: null,
            sessionFilePath: null,
            metadata: null,
            createdAt: new Date("2024-01-01T00:00:00.000Z"),
            updatedAt: new Date("2024-01-01T00:01:00.000Z"),
          },
        ] as any;
      });

      const token = createTestToken("user-1");
      const response = await GET(
        createMockRequest({
          token,
          url: "http://localhost:6152/api/tasks?project_id=proj-1",
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      // The degraded retry uses a plain projectId filter (no OR / secondProjectId).
      expect(db.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ projectId: "proj-1" }),
        }),
      );
      expect(data).toEqual([
        expect.objectContaining({ id: "task-degraded-1", second_project_id: null }),
      ]);
    });

    it("serves project_scope=real on a DB that predates second_project_id", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);

      // Same pre-migration simulation as the display-grouping degrade test. The
      // real-project path has no outer retry, so it must recover through the
      // legacy select tier of the PTY schema fallback.
      mockPrismaQuery(db.task.findMany).mockImplementation(async (args: any) => {
        const where = args?.where ?? {};
        if (Array.isArray(where.OR) || !args?.select) {
          throw prismaError(
            "P2022",
            "The column `tasks.second_project_id` does not exist in the current database.",
          );
        }
        return [
          {
            id: "task-real-legacy-1",
            projectId: "proj-1",
            title: "Legacy Task",
            status: "completed",
            agentHost: "daemon-a",
            executionHost: "daemon-a",
            backendType: "codex",
            sessionId: null,
            sessionFilePath: null,
            metadata: null,
            createdAt: new Date("2024-01-01T00:00:00.000Z"),
            updatedAt: new Date("2024-01-01T00:01:00.000Z"),
          },
        ] as any;
      });

      const token = createTestToken("user-1");
      const response = await GET(
        createMockRequest({
          token,
          url: "http://localhost:6152/api/tasks?project_id=proj-1&project_scope=real",
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data).toEqual([
        expect.objectContaining({ id: "task-real-legacy-1", second_project_id: null }),
      ]);
    });

    it("falls back to legacy task reads when issue relation columns are missing", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany)
        .mockRejectedValueOnce(
          prismaError("P2022", 'The column `tasks.issue_id` does not exist in the current database.'),
        )
        .mockResolvedValueOnce([
          {
            id: "task-legacy-issue-1",
            projectId: "proj-1",
            title: "Legacy Issue Task",
            status: "running",
            agentHost: "daemon-a",
            executionHost: "daemon-a",
            backendType: "codex",
            sessionId: null,
            sessionFilePath: null,
            metadata: JSON.stringify({ source: "legacy" }),
            createdAt: new Date("2024-01-01T00:00:00.000Z"),
            updatedAt: new Date("2024-01-01T00:01:00.000Z"),
          },
        ] as any);

      const response = await GET(createMockRequest({ token: createTestToken("user-1") }));
      const data = await extractJson(response);
      const legacyFindManyCall = vi.mocked(db.task.findMany).mock.calls[1]?.[0];

      expect(response.status).toBe(200);
      expect(legacyFindManyCall?.select).not.toHaveProperty("issueId");
      expect(data).toEqual([
        expect.objectContaining({
          id: "task-legacy-issue-1",
          issue_id: null,
          task_type: "ai_task",
          launch_config: null,
          pty_session: null,
        }),
      ]);
    });

    it("should allow access even when subscription status is expired", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.user.findUnique).mockResolvedValue({
        id: "user-1",
        subscriptionStatus: "EXPIRED",
        subscriptionTier: "FREE",
        subscriptionEndsAt: null,
        trialEndsAt: new Date(Date.now() - 1000),
      } as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({ token });
      const response = await GET(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data).toEqual([]);
    });

    it("should recover stale disconnected conductor-fire tasks when recover_stale=1", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const now = Date.now();
      const mockTasks = [
        {
          id: "task-fire-1",
          projectId: "proj-1",
          title: "Manual Fire Task",
          status: "running",
          agentHost: "conductor-fire-mac-123",
          executionHost: "conductor-fire-mac-123",
          backendType: null,
          sessionId: null,
          sessionFilePath: null,
          metadata: null,
          createdAt: new Date(now - 120_000),
          updatedAt: new Date(now - 120_000),
        },
      ];

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue(mockTasks as any);
      vi.mocked(db.task.update).mockResolvedValue({
        ...mockTasks[0],
        status: "killed",
      } as any);
      vi.mocked(realtimeHub.hasAgentHost).mockReturnValue(false);
      vi.mocked(realtimeHub.getAgentDisconnectAt).mockReturnValue(now - 120_000);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        token,
        url: "http://localhost:6152/api/tasks?recover_stale=1",
      });
      const response = await GET(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      // RFC 0029: defensive stale-recovery kills now carry the discriminator
      // so the restart route can choose reclaim vs. spawn.
      expect(db.task.update).toHaveBeenCalledWith({
        where: { id: "task-fire-1" },
        data: expect.objectContaining({
          status: "killed",
          executionHost: null,
          killedReason: "daemon_disconnected",
          killedAt: expect.any(Date),
        }),
      });
      expect(realtimeHub.broadcast).toHaveBeenCalledWith(
        "user-1",
        "proj-1",
        expect.objectContaining({
          type: "task_status_update",
          payload: expect.objectContaining({
            task_id: "task-fire-1",
            status: "killed",
          }),
        })
      );
      expect(data[0].status).toBe("killed");
    });

    it("should recover stale disconnected daemon tasks when recover_stale=1", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const now = Date.now();
      const mockTasks = [
        {
          id: "task-daemon-1",
          projectId: "proj-1",
          title: "Daemon Task",
          status: "running",
          agentHost: "daemon-a",
          executionHost: "daemon-a",
          backendType: null,
          sessionId: null,
          sessionFilePath: null,
          metadata: null,
          createdAt: new Date(now - 180_000),
          updatedAt: new Date(now - 180_000),
        },
      ];

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue(mockTasks as any);
      vi.mocked(db.task.update).mockResolvedValue({
        ...mockTasks[0],
        status: "killed",
      } as any);
      vi.mocked(realtimeHub.hasAgentHost).mockReturnValue(false);
      vi.mocked(realtimeHub.getAgentDisconnectAt).mockReturnValue(now - 180_000);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        token,
        url: "http://localhost:6152/api/tasks?recover_stale=1",
      });
      const response = await GET(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      // RFC 0029: daemon-side stale recovery tags killed_reason so reclaim
      // is available next time around.
      expect(db.task.update).toHaveBeenCalledWith({
        where: { id: "task-daemon-1" },
        data: expect.objectContaining({
          status: "killed",
          executionHost: null,
          killedReason: "daemon_disconnected",
          killedAt: expect.any(Date),
        }),
      });
      expect(realtimeHub.broadcast).toHaveBeenCalledWith(
        "user-1",
        "proj-1",
        expect.objectContaining({
          type: "task_status_update",
          payload: expect.objectContaining({
            task_id: "task-daemon-1",
            status: "killed",
          }),
        })
      );
      expect(data[0].status).toBe("killed");
    });

    it("should not kill a still-running task when the Web instance has no disconnectAt record (split-brain protection)", async () => {
      // Reproduces the regression where recover_stale=1 marked a healthy
      // Codex/fire session as `killed` purely because this Web instance had
      // no in-memory record of the agent — e.g. fresh Web boot, websocket
      // dropout, or another Web instance is the one actually holding the
      // agent socket. The agent's task.updatedAt is ancient relative to the
      // current Web process, so without the boot-time floor we would falsely
      // declare the task offline-since-updatedAt and kill it.
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const now = Date.now();
      const mockTasks = [
        {
          id: "task-fire-split-brain",
          projectId: "proj-1",
          title: "Healthy fire task on another instance",
          status: "running",
          agentHost: "conductor-fire-mac-789",
          executionHost: "conductor-fire-mac-789",
          backendType: null,
          sessionId: null,
          sessionFilePath: null,
          metadata: null,
          // Ancient timestamps — pretend the task has been running for hours.
          createdAt: new Date(now - 6 * 60 * 60_000),
          updatedAt: new Date(now - 6 * 60 * 60_000),
        },
      ];

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue(mockTasks as any);
      // No connection on this instance, and no disconnectAt either — exactly
      // the state right after a Web restart.
      vi.mocked(realtimeHub.hasAgentHost).mockReturnValue(false);
      vi.mocked(realtimeHub.getAgentDisconnectAt).mockReturnValue(null);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        token,
        url: "http://localhost:6152/api/tasks?recover_stale=1",
      });
      const response = await GET(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(db.task.update).not.toHaveBeenCalled();
      expect(data[0].status).toBe("running");
    });

    it("should not recover a task when execution host is connected fire", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const now = Date.now();
      const mockTasks = [
        {
          id: "task-fire-owned",
          projectId: "proj-1",
          title: "Fire Owned Task",
          status: "running",
          agentHost: "daemon-a",
          executionHost: "conductor-fire-host-1",
          metadata: null,
          createdAt: new Date(now - 300_000),
          updatedAt: new Date(now - 300_000),
        },
      ];

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.task.findMany).mockResolvedValue(mockTasks as any);
      vi.mocked(realtimeHub.getTaskAgentHost).mockReturnValue("conductor-fire-host-1");
      vi.mocked(realtimeHub.hasAgentHost).mockImplementation((host: string) => host === "conductor-fire-host-1");
      vi.mocked(realtimeHub.getAgentDisconnectAt).mockImplementation((host: string) =>
        host === "daemon-a" ? now - 300_000 : null,
      );

      const token = createTestToken("user-1");
      const request = createMockRequest({
        token,
        url: "http://localhost:6152/api/tasks?recover_stale=1",
      });
      const response = await GET(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(db.task.update).not.toHaveBeenCalled();
      expect(data[0].status).toBe("running");
    });
  });

  describe("POST", () => {
    it("should return 401 when not authenticated", async () => {
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(null);

      const request = createMockRequest({
        method: "POST",
        body: { project_id: "proj-1", title: "New Task" },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(401);
      expect(data.error).toBe("Unauthorized");
    });

    it("should return 400 when project_id is missing", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: { title: "New Task" },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(400);
      expect(data.error).toBe("project_id required");
    });

    it("should return 404 when project not found", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue(null);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: { project_id: "proj-1", title: "New Task" },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(404);
      expect(data.error).toBe("Project not found");
    });

    it("creates the task in a hidden project (fire and AIs create there from its directory)", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId("proj-default");
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-1",
        name: "Hidden",
        userId: "user-1",
        daemonHost: "daemon-1",
        workspacePath: "/work/hidden",
        hiddenAt: new Date("2026-01-01"),
      } as any);
      vi.mocked(db.task.create).mockResolvedValue({
        id: "task-hidden",
        projectId: "proj-1",
        title: "New Task",
        status: "pending",
        metadata: null,
        createdAt: new Date("2024-01-02"),
        updatedAt: new Date("2024-01-02"),
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-daemon", host: "daemon-1", supportedBackends: ["codex"], capabilities: [] },
      ] as any);
      vi.mocked(db.message.create).mockResolvedValue({ id: "msg-1", createdAt: new Date("2024-01-03") } as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: { project_id: "proj-1", title: "New Task" },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.id).toBe("task-hidden");
      expect(db.task.create).toHaveBeenCalled();
    });

    it("should return 409 with the linked task when the session is already resumed", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId("proj-1");
      vi.mocked(db.project.findFirst).mockResolvedValue({ id: "proj-1", name: "P", userId: "user-1" } as any);
      mockPrismaQuery(db.task.findFirst).mockImplementation(async (args: any) =>
        args?.where?.sessionId === "sess-1" ? ({ id: "task-linked" } as any) : null,
      );

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: { project_id: "proj-1", title: "Resume", backend_type: "codex", session_id: "sess-1" },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(409);
      expect(data).toEqual({ error: "session_already_linked", task_id: "task-linked" });
      expect(db.task.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { sessionId: "sess-1", project: { userId: "user-1" } },
      }));
      expect(db.task.create).not.toHaveBeenCalled();
    });

    it("should reject when project daemon conflicts with requested agent_host", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = {
        id: "proj-bound",
        name: "Bound Project",
        userId: "user-1",
        daemonHost: "daemon-1",
        workspacePath: "/repo/bound",
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-1", host: "daemon-1", supportedBackends: ["codex"], capabilities: [] },
      ] as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-bound",
          title: "New Task",
          agent_host: "daemon-2",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(409);
      expect(data.error).toContain("Project daemon");
      expect(db.task.create).not.toHaveBeenCalled();
    });

    it("should reject when project daemon is offline", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = {
        id: "proj-bound",
        name: "Bound Project",
        userId: "user-1",
        daemonHost: "daemon-1",
        workspacePath: "/repo/bound",
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([] as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-bound",
          title: "New Task",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(409);
      expect(data.error).toContain("offline");
      expect(db.task.create).not.toHaveBeenCalled();
    });

    it("should reject a backend unsupported by the bound project daemon", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = {
        id: "proj-bound",
        name: "Bound Project",
        userId: "user-1",
        daemonHost: "daemon-1",
        workspacePath: "/repo/bound",
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-1", host: "daemon-1", supportedBackends: ["codex"], capabilities: [] },
      ]);

      const token = createTestToken("user-1");
      const response = await POST(createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-bound",
          title: "Unsupported Backend",
          backend_type: "claude",
        },
      }));
      const data = await extractJson(response);

      expect(response.status).toBe(409);
      expect(data.error).toBe("Daemon daemon-1 does not support backend claude");
      expect(db.task.create).not.toHaveBeenCalled();
    });

    it("rejects with runtime_unavailable when the backend is unauthenticated on the daemon", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = {
        id: "proj-bound",
        name: "Bound Project",
        userId: "user-1",
        daemonHost: "daemon-1",
        workspacePath: "/repo/bound",
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      // Backend is advertised as supported, but reported as configured-but-broken
      // (a blocking health state, unlike the advisory `missing`).
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-1",
          host: "daemon-1",
          supportedBackends: ["claude"],
          runtimeHealth: { claude: "unauthenticated" },
          capabilities: [],
        },
      ] as any);

      const token = createTestToken("user-1");
      const response = await POST(createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-bound",
          title: "Unhealthy Backend",
          backend_type: "claude",
        },
      }));
      const data = await extractJson(response);

      expect(response.status).toBe(503);
      expect(data.error).toBe("runtime_unavailable");
      expect(data.reason).toBe("unauthenticated");
      expect(data.backend).toBe("claude");
      expect(data.recovery).toBeTruthy();
      expect(db.task.create).not.toHaveBeenCalled();
    });

    it.each(["claude", "web-kimi", "web-deepseek"])("creates a task for advertised backend %s with advisory missing health", async (backend) => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-1", name: "Project 1", userId: "user-1" };
      const mockTask = {
        id: "task-advisory",
        projectId: "proj-1",
        title: "Advisory Missing Backend",
        status: "pending",
        agentHost: null,
        executionHost: null,
        backendType: backend,
        sessionId: null,
        sessionFilePath: null,
        metadata: null,
        createdAt: new Date("2024-01-02"),
        updatedAt: new Date("2024-01-02"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "msg-advisory",
        createdAt: new Date("2024-01-03"),
      } as any);
      // Backend advertised as supported but only advisory `missing` — must not block.
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-daemon",
          host: "daemon-1",
          supportedBackends: [backend],
          runtimeHealth: { [backend]: "missing" },
          capabilities: [],
        },
      ]);

      const token = createTestToken("user-1");
      const response = await POST(createMockRequest({
        method: "POST",
        token,
        body: { project_id: "proj-1", title: "Advisory Missing Backend", backend_type: backend },
      }));

      // `missing` is advisory: creation proceeds past the preflight (200, not 503).
      expect(response.status).toBe(200);
      expect(db.task.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ backendType: backend }) }));
    });

    it("rejects an agent that is not registered in project settings", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-agents",
        name: "Agents Project",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
        repoRoot: "/repo/agents",
        worktreeBranch: "main",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "daemon-1",
          host: "daemon-a",
          supportedBackends: ["claude", "codex"],
          capabilities: [],
        },
      ] as any);
      resolveProjectAgentsRegistryMock.mockResolvedValue([
        {
          name: "feature-dev",
          doc: "personas/feature.md",
          description: null,
          backend: "claude",
        },
      ]);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-agents",
            title: "Unknown reviewer",
            agents: ["feature-dev", "not-registered"],
          },
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(400);
      expect(data.error).toContain('unknown agent "not-registered"');
      expect(resolveProjectAgentsRegistryMock).toHaveBeenCalledWith({
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
      });
      expect(db.task.create).not.toHaveBeenCalled();
    });

    it("uses registry doc paths and backend defaults for worker/reviewer tasks", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const makeTask = (params: {
        id: string;
        title: string;
        backendType: string;
      }) => ({
        id: params.id,
        projectId: "proj-agents",
        secondProjectId: null,
        issueId: null,
        title: params.title,
        taskType: "ai_task",
        status: "init",
        agentHost: "daemon-a",
        executionHost: "daemon-a",
        backendType: params.backendType,
        sessionId: null,
        sessionFilePath: null,
        launchConfig: null,
        metadata: null,
        createdAt: new Date("2026-07-28T00:00:00.000Z"),
        updatedAt: new Date("2026-07-28T00:00:00.000Z"),
      });

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-agents",
        name: "Agents Project",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
        repoRoot: "/repo/agents",
        worktreeBranch: "main",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "daemon-1",
          host: "daemon-a",
          supportedBackends: ["claude", "codex"],
          capabilities: [],
        },
      ] as any);
      resolveProjectAgentsRegistryMock.mockResolvedValue([
        {
          name: "feature-dev",
          doc: "personas/feature.md",
          description: "Builds features",
          backend: "claude",
        },
        {
          name: "code-reviewer",
          doc: "review-guides/code.md",
          description: "Reviews code",
          backend: "codex",
        },
      ]);
      vi.mocked(db.task.create)
        .mockResolvedValueOnce(
          makeTask({
            id: "task-worker",
            title: "Build with review",
            backendType: "claude",
          }) as any,
        )
        .mockResolvedValueOnce(
          makeTask({
            id: "task-reviewer",
            title: "Reviewer: code-reviewer",
            backendType: "codex",
          }) as any,
        );
      vi.mocked(db.message.create)
        .mockResolvedValueOnce({
          id: "message-worker",
          createdAt: new Date("2026-07-28T00:00:01.000Z"),
        } as any)
        .mockResolvedValueOnce({
          id: "message-reviewer",
          createdAt: new Date("2026-07-28T00:00:02.000Z"),
        } as any);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-agents",
            title: "Build with review",
            initial_content: "Implement the requested feature",
            agents: ["feature-dev", "code-reviewer"],
          },
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.id).toBe("task-worker");
      expect(data.reviewer_task_ids).toEqual(["task-reviewer"]);
      expect(db.task.create).toHaveBeenCalledTimes(2);

      const workerData = vi.mocked(db.task.create).mock.calls[0][0].data as any;
      const reviewerData = vi.mocked(db.task.create).mock.calls[1][0].data as any;
      expect(workerData.backendType).toBe("claude");
      expect(reviewerData.backendType).toBe("codex");
      expect(workerData.groupId).toEqual(expect.any(String));
      expect(reviewerData.groupId).toBe(workerData.groupId);
      expect(JSON.parse(workerData.metadata).initialContent).toContain(
        "Read and follow your agent doc: personas/feature.md",
      );
      expect(JSON.parse(workerData.metadata).initialContent).toContain(
        "Implement the requested feature",
      );
      expect(JSON.parse(reviewerData.metadata).initialContent).toContain(
        "Read and follow your agent doc: review-guides/code.md",
      );
    });

    // The prompt reaches the agent on BOTH paths. With no `agents` field there
    // is no group bootstrap to wrap it in, so it must arrive verbatim as the
    // task's opening message — that is what makes a single agent start working.
    it("delivers initial_content verbatim as the opening message without an agent group", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-agents",
        name: "Agents Project",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
        repoRoot: "/repo/agents",
        worktreeBranch: "main",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "daemon-1", host: "daemon-a", supportedBackends: ["claude"], capabilities: [] },
      ] as any);
      vi.mocked(db.task.create).mockResolvedValueOnce({
        id: "task-solo",
        projectId: "proj-agents",
        secondProjectId: null,
        issueId: null,
        title: "Solo",
        taskType: "ai_task",
        status: "init",
        agentHost: "daemon-a",
        executionHost: "daemon-a",
        backendType: "claude",
        sessionId: null,
        sessionFilePath: null,
        launchConfig: null,
        metadata: null,
        createdAt: new Date("2026-07-28T00:00:00.000Z"),
        updatedAt: new Date("2026-07-28T00:00:00.000Z"),
      } as any);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "message-solo",
        createdAt: new Date("2026-07-28T00:00:01.000Z"),
      } as any);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-agents",
            title: "Solo",
            backend_type: "claude",
            initial_content: "Add retries to the upload client.",
          },
        }),
      );

      expect(response.status).toBe(200);
      expect(db.task.create).toHaveBeenCalledTimes(1);

      const taskData = vi.mocked(db.task.create).mock.calls[0][0].data as any;
      const metadata = JSON.parse(taskData.metadata);
      expect(metadata.initialContent).toBe("Add retries to the upload client.");
      // No group => no "[conductor:agent] ..." bootstrap wrapper.
      expect(metadata.initialContent).not.toContain("[conductor:agent]");
      expect(JSON.parse(taskData.launchConfig).initialContent).toBe(
        "Add retries to the upload client.",
      );

      // And it is actually delivered as the first message, which is what makes
      // the agent start working rather than idling.
      expect(db.message.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            role: "user",
            content: "Add retries to the upload client.",
          }),
        }),
      );
    });

    // Regression: the group's `groupId` is an execution-time link the agents use
    // to find each other; the task LIST renders from per-user card groups in
    // user_preferences. Nothing used to bridge the two, so a multi-agent create
    // produced unrelated cards.
    it("collapses the whole agent group into one task card group", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const makeTask = (id: string, title: string) => ({
        id,
        projectId: "proj-agents",
        secondProjectId: null,
        issueId: null,
        title,
        taskType: "ai_task",
        status: "init",
        agentHost: "daemon-a",
        executionHost: "daemon-a",
        backendType: "claude",
        sessionId: null,
        sessionFilePath: null,
        launchConfig: null,
        metadata: null,
        createdAt: new Date("2026-07-28T00:00:00.000Z"),
        updatedAt: new Date("2026-07-28T00:00:00.000Z"),
      });

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-agents",
        name: "Agents Project",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
        repoRoot: "/repo/agents",
        worktreeBranch: "main",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "daemon-1", host: "daemon-a", supportedBackends: ["claude"], capabilities: [] },
      ] as any);
      resolveProjectAgentsRegistryMock.mockResolvedValue([
        { name: "feature-dev", doc: "personas/feature.md", description: "", backend: "claude" },
        { name: "code-reviewer", doc: "review-guides/code.md", description: "", backend: "claude" },
        { name: "qa", doc: "review-guides/qa.md", description: "", backend: "claude" },
      ]);
      vi.mocked(db.task.create)
        .mockResolvedValueOnce(makeTask("task-worker", "Build") as any)
        .mockResolvedValueOnce(makeTask("task-reviewer", "Reviewer: code-reviewer") as any)
        .mockResolvedValueOnce(makeTask("task-qa", "Reviewer: qa") as any);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "message-1",
        createdAt: new Date("2026-07-28T00:00:01.000Z"),
      } as any);
      const snapshot = { scopes: { "projects:all": [] }, updatedAt: "2026-07-28T00:00:02.000Z" };
      mergeRelatedTaskCardGroupMock.mockResolvedValue(snapshot);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-agents",
            title: "Build",
            initial_content: "Do the thing",
            agents: ["feature-dev", "code-reviewer", "qa"],
          },
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      // Every reviewer is merged against the worker, so all three land in one card.
      expect(mergeRelatedTaskCardGroupMock).toHaveBeenCalledTimes(2);
      // Each tab is titled with its agent, so the strip reads
      // "feature-dev | code-reviewer | qa" rather than the default "1 | 2 | 3".
      expect(mergeRelatedTaskCardGroupMock).toHaveBeenNthCalledWith(
        1,
        "user-1",
        "task-worker",
        "task-reviewer",
        { source: "feature-dev", related: "code-reviewer" },
      );
      expect(mergeRelatedTaskCardGroupMock).toHaveBeenNthCalledWith(
        2,
        "user-1",
        "task-worker",
        "task-qa",
        { source: "feature-dev", related: "qa" },
      );
      // The client applies this directly; without it the grouping only shows up
      // after a full refetch.
      expect(data.task_card_groups_snapshot).toEqual(snapshot);
      expect(data.reviewer_task_ids).toEqual(["task-reviewer", "task-qa"]);
      expect(realtimeHub.broadcastToUser).toHaveBeenCalledWith(
        "user-1",
        expect.objectContaining({ type: "task_card_groups_update" }),
      );
    });

    it("still returns the created group when card grouping fails", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const makeTask = (id: string, title: string) => ({
        id,
        projectId: "proj-agents",
        secondProjectId: null,
        issueId: null,
        title,
        taskType: "ai_task",
        status: "init",
        agentHost: "daemon-a",
        executionHost: "daemon-a",
        backendType: "claude",
        sessionId: null,
        sessionFilePath: null,
        launchConfig: null,
        metadata: null,
        createdAt: new Date("2026-07-28T00:00:00.000Z"),
        updatedAt: new Date("2026-07-28T00:00:00.000Z"),
      });

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-agents",
        name: "Agents Project",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
        repoRoot: "/repo/agents",
        worktreeBranch: "main",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "daemon-1", host: "daemon-a", supportedBackends: ["claude"], capabilities: [] },
      ] as any);
      resolveProjectAgentsRegistryMock.mockResolvedValue([
        { name: "feature-dev", doc: "personas/feature.md", description: "", backend: "claude" },
        { name: "code-reviewer", doc: "review-guides/code.md", description: "", backend: "claude" },
      ]);
      vi.mocked(db.task.create)
        .mockResolvedValueOnce(makeTask("task-worker", "Build") as any)
        .mockResolvedValueOnce(makeTask("task-reviewer", "Reviewer: code-reviewer") as any);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "message-1",
        createdAt: new Date("2026-07-28T00:00:01.000Z"),
      } as any);
      mergeRelatedTaskCardGroupMock.mockRejectedValue(new Error("preferences unavailable"));

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-agents",
            title: "Build",
            agents: ["feature-dev", "code-reviewer"],
          },
        }),
      );
      const data = await extractJson(response);

      // Grouping is presentation state: the tasks exist and were dispatched, so
      // failing the POST here would only invite a duplicate group.
      expect(response.status).toBe(200);
      expect(data.id).toBe("task-worker");
      expect(data.reviewer_task_ids).toEqual(["task-reviewer"]);
      expect(data.task_card_groups_snapshot).toBeUndefined();
    });

    it("puts every group member in the same worktree when worktree is requested", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const makeTask = (params: { id: string; title: string; backendType: string }) => ({
        id: params.id,
        projectId: "proj-agents",
        secondProjectId: null,
        issueId: null,
        title: params.title,
        taskType: "ai_task",
        status: "init",
        agentHost: "daemon-a",
        executionHost: "daemon-a",
        backendType: params.backendType,
        sessionId: null,
        sessionFilePath: null,
        launchConfig: null,
        metadata: null,
        createdAt: new Date("2026-07-28T00:00:00.000Z"),
        updatedAt: new Date("2026-07-28T00:00:00.000Z"),
      });

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-agents",
        name: "Agents Project",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
        repoRoot: "/repo/agents",
        worktreeBranch: "main",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "daemon-1", host: "daemon-a", supportedBackends: ["claude", "codex"], capabilities: [] },
      ] as any);
      resolveProjectAgentsRegistryMock.mockResolvedValue([
        { name: "feature-dev", doc: "personas/feature.md", description: "Builds features", backend: "claude" },
        { name: "code-reviewer", doc: "review-guides/code.md", description: "Reviews code", backend: "codex" },
        { name: "qa", doc: "review-guides/qa.md", description: "QA", backend: "codex" },
      ]);
      vi.mocked(db.task.create)
        .mockResolvedValueOnce(makeTask({ id: "task-worker", title: "Build", backendType: "claude" }) as any)
        .mockResolvedValueOnce(makeTask({ id: "task-reviewer", title: "Reviewer: code-reviewer", backendType: "codex" }) as any)
        .mockResolvedValueOnce(makeTask({ id: "task-qa", title: "Reviewer: qa", backendType: "codex" }) as any);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "message-1",
        createdAt: new Date("2026-07-28T00:00:01.000Z"),
      } as any);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-agents",
            title: "Build",
            initial_content: "Implement the requested feature",
            agents: ["feature-dev", "code-reviewer", "qa"],
            launch_config: { worktree: true },
          },
        }),
      );

      expect(response.status).toBe(200);
      expect(db.task.create).toHaveBeenCalledTimes(3);

      const launchConfigs = vi
        .mocked(db.task.create)
        .mock.calls.map((call) => JSON.parse((call[0].data as any).launchConfig));

      for (const launchConfig of launchConfigs) {
        expect(launchConfig.worktree).toBe(true);
        // `cwd` would pin a member to the project root and defeat the worktree.
        expect(launchConfig.cwd).toBeUndefined();
      }
      // The daemon derives the worktree folder from worktreeBranch, so every
      // member must agree on it (and on the workspace it hangs under).
      const [worker, ...reviewers] = launchConfigs;
      expect(worker.worktreeBranch).toEqual(expect.any(String));
      // Only the worker owns the branch; reviewers must not run
      // `git worktree add -b` against it concurrently.
      expect(worker.worktreeReuseOnly).toBeUndefined();
      for (const reviewer of reviewers) {
        expect(reviewer.worktreeBranch).toBe(worker.worktreeBranch);
        expect(reviewer.projectWorkspacePath).toBe(worker.projectWorkspacePath);
        expect(reviewer.projectRelativePath).toBe(worker.projectRelativePath);
        expect(reviewer.projectRepoRoot).toBe(worker.projectRepoRoot);
        expect(reviewer.worktreeReuseOnly).toBe(true);
      }
    });

    it("puts every group member at the project root when worktree is not requested", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const makeTask = (params: { id: string; title: string }) => ({
        id: params.id,
        projectId: "proj-agents",
        secondProjectId: null,
        issueId: null,
        title: params.title,
        taskType: "ai_task",
        status: "init",
        agentHost: "daemon-a",
        executionHost: "daemon-a",
        backendType: "claude",
        sessionId: null,
        sessionFilePath: null,
        launchConfig: null,
        metadata: null,
        createdAt: new Date("2026-07-28T00:00:00.000Z"),
        updatedAt: new Date("2026-07-28T00:00:00.000Z"),
      });

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-agents",
        name: "Agents Project",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
        repoRoot: "/repo/agents",
        worktreeBranch: "main",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "daemon-1", host: "daemon-a", supportedBackends: ["claude"], capabilities: [] },
      ] as any);
      resolveProjectAgentsRegistryMock.mockResolvedValue([
        { name: "feature-dev", doc: "personas/feature.md", description: "Builds features", backend: "claude" },
        { name: "code-reviewer", doc: "review-guides/code.md", description: "Reviews code", backend: "claude" },
      ]);
      vi.mocked(db.task.create)
        .mockResolvedValueOnce(makeTask({ id: "task-worker", title: "Build" }) as any)
        .mockResolvedValueOnce(makeTask({ id: "task-reviewer", title: "Reviewer: code-reviewer" }) as any);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "message-1",
        createdAt: new Date("2026-07-28T00:00:01.000Z"),
      } as any);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-agents",
            title: "Build",
            initial_content: "Implement the requested feature",
            agents: ["feature-dev", "code-reviewer"],
          },
        }),
      );

      expect(response.status).toBe(200);
      expect(db.task.create).toHaveBeenCalledTimes(2);

      const launchConfigs = vi
        .mocked(db.task.create)
        .mock.calls.map((call) => JSON.parse((call[0].data as any).launchConfig));
      for (const launchConfig of launchConfigs) {
        expect(launchConfig.cwd).toBe("/repo/agents");
        expect(launchConfig.worktree).toBeUndefined();
      }
    });

    it("returns 409 instead of creating an ungrouped task when group_id is missing", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-agents",
        name: "Agents Project",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
        repoRoot: "/repo/agents",
        worktreeBranch: "main",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "daemon-1",
          host: "daemon-a",
          supportedBackends: ["codex"],
          capabilities: ["project_agents_registry"],
        },
      ] as any);
      resolveProjectAgentsRegistryMock.mockResolvedValue([
        {
          name: "feature-dev",
          doc: "personas/feature.md",
          description: null,
          backend: "codex",
        },
      ]);
      vi.mocked(db.task.create).mockRejectedValue(
        prismaError(
          "P2022",
          "The column `tasks.group_id` does not exist in the current database.",
        ),
      );

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-agents",
            title: "Grouped task",
            agents: ["feature-dev"],
          },
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(409);
      expect(data.error).toContain("latest database migration");
      expect(db.task.create).toHaveBeenCalledTimes(1);
      expect(db.message.create).not.toHaveBeenCalled();
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
    });

    it("rejects an agent backend that the selected daemon does not advertise", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.project.findFirst).mockResolvedValue({
        id: "proj-agents",
        name: "Agents Project",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/repo/agents",
        repoRoot: "/repo/agents",
        worktreeBranch: "main",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "daemon-1",
          host: "daemon-a",
          supportedBackends: ["codex"],
          capabilities: ["project_agents_registry"],
        },
      ] as any);
      resolveProjectAgentsRegistryMock.mockResolvedValue([
        {
          name: "feature-dev",
          doc: "personas/feature.md",
          description: null,
          backend: "codex",
        },
        {
          name: "code-reviewer",
          doc: "personas/review.md",
          description: null,
          backend: "claude",
        },
      ]);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-agents",
            title: "Grouped task",
            agents: ["feature-dev", "code-reviewer"],
          },
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(400);
      expect(data.error).toContain('agent "code-reviewer" requires backend "claude"');
      expect(data.error).toContain('daemon "daemon-a"');
      expect(db.task.create).not.toHaveBeenCalled();
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
    });

    it("should allow free user to create app task when only manual fire task is active", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-mixed", name: "Project Mixed", userId: "user-1" };
      const mockTask = {
        id: "task-free-app",
        projectId: "proj-mixed",
        title: "Allowed App Task",
        status: "pending",
        agentHost: "daemon-1",
        metadata: null,
        createdAt: new Date("2024-01-07"),
        updatedAt: new Date("2024-01-07"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      vi.mocked(db.user.findUnique).mockResolvedValue({
        id: "user-1",
        subscriptionTier: "FREE",
      } as any);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.findMany).mockResolvedValue([
        { status: "running", agentHost: "conductor-fire-mac-1" },
      ] as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-daemon", host: "daemon-1", supportedBackends: ["codex"], capabilities: [] },
      ]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-mixed",
          title: "Allowed App Task",
          agentHost: "daemon-1",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.id).toBe("task-free-app");
      expect(data.agent_host).toBe("daemon-1");
      expect(db.task.create).toHaveBeenCalled();
    });

    it("should create task when authenticated and project exists", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-1", name: "Project 1", userId: "user-1" };
      const mockTask = {
        id: "task-2",
        projectId: "proj-1",
        title: "New Task",
        status: "pending",
        agentHost: null,
        executionHost: null,
        backendType: null,
        sessionId: null,
        sessionFilePath: null,
        metadata: null,
        createdAt: new Date("2024-01-02"),
        updatedAt: new Date("2024-01-02"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-daemon", host: "daemon-1", supportedBackends: ["codex"], capabilities: [] },
      ]);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "msg-1",
        createdAt: new Date("2024-01-03"),
      } as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: { project_id: "proj-1", title: "New Task" },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.id).toBe("task-2");
      expect(data.title).toBe("New Task");
    });

    it("should create an app task and group it with parent_task_id", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-1", name: "Project 1", userId: "user-1" };
      const mockTask = {
        id: "task-child",
        projectId: "proj-1",
        issueId: null,
        title: "Child Task",
        taskType: "ai_task",
        status: "init",
        agentHost: null,
        executionHost: null,
        backendType: "codex",
        sessionId: null,
        sessionFilePath: null,
        launchConfig: JSON.stringify({
          backendType: "codex",
          initialContent: "Implement the child task",
        }),
        metadata: JSON.stringify({
          backendType: "codex",
          initialContent: "Implement the child task",
        }),
        createdAt: new Date("2024-01-02"),
        updatedAt: new Date("2024-01-02"),
      };
      const taskCardGroupsSnapshot = {
        version: 1,
        revision: 2,
        scopes: {
          "projects:all": [{
            id: "group-1",
            taskIds: ["task-parent", "task-child"],
            labels: {},
          }],
        },
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.findFirst).mockResolvedValue({ id: "task-parent" } as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-daemon", host: "daemon-1", supportedBackends: ["codex"], capabilities: [] },
      ]);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "msg-child",
        createdAt: new Date("2024-01-03"),
      } as any);
      mergeRelatedTaskCardGroupMock.mockResolvedValue(taskCardGroupsSnapshot);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          projectId: "proj-1",
          title: "Child Task",
          initialContent: "Implement the child task",
          backendType: "codex",
          parentTaskId: "task-parent",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data).toMatchObject({
        id: "task-child",
        task_type: "ai_task",
        backend_type: "codex",
        grouping: {
          parent_task_id: "task-parent",
          grouped: true,
        },
      });
      expect(db.task.findFirst).toHaveBeenCalledWith({
        where: {
          id: "task-parent",
          achievedAt: null,
          project: { userId: "user-1" },
        },
        select: { id: true },
      });
      expect(db.task.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          projectId: "proj-1",
          taskType: "ai_task",
          backendType: "codex",
          agentHost: "daemon-1",
          executionHost: "daemon-1",
        }),
      });
      expect(db.message.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          role: "user",
          content: "Implement the child task",
        }),
        select: {
          id: true,
          createdAt: true,
        },
      });
      expect(mergeRelatedTaskCardGroupMock).toHaveBeenCalledWith(
        "user-1",
        "task-parent",
        "task-child",
      );
      expect(realtimeHub.broadcastToUser).toHaveBeenCalledWith(
        "user-1",
        expect.objectContaining({
          type: "task_card_groups_update",
          payload: expect.objectContaining({
            snapshot: taskCardGroupsSnapshot,
          }),
        }),
      );
    });

    it("should reject a parent task outside the authenticated user's scope", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-1", name: "Project 1", userId: "user-1" };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.findFirst).mockResolvedValue(null);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-1",
          title: "Child Task",
          parent_task_id: "another-user-task",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(404);
      expect(data.error).toBe("Parent task not found or is archived");
      expect(db.task.create).not.toHaveBeenCalled();
      expect(mergeRelatedTaskCardGroupMock).not.toHaveBeenCalled();
    });

    it("should reject an archived parent task before creating the child", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-1", name: "Project 1", userId: "user-1" };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.findFirst).mockResolvedValue(null);

      const token = createTestToken("user-1");
      const response = await POST(createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-1",
          title: "Child Task",
          parent_task_id: "archived-parent",
        },
      }));
      const data = await extractJson(response);

      expect(response.status).toBe(404);
      expect(data.error).toBe("Parent task not found or is archived");
      expect(db.task.findFirst).toHaveBeenCalledWith({
        where: {
          id: "archived-parent",
          achievedAt: null,
          project: { userId: "user-1" },
        },
        select: { id: true },
      });
      expect(db.task.create).not.toHaveBeenCalled();
    });

    it("should report partial success when parent grouping cannot be saved", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-1", name: "Project 1", userId: "user-1" };
      const mockTask = {
        id: "task-child",
        projectId: "proj-1",
        issueId: null,
        title: "Child Task",
        taskType: "ai_task",
        status: "init",
        agentHost: "daemon-1",
        executionHost: "daemon-1",
        backendType: "codex",
        sessionId: null,
        sessionFilePath: null,
        launchConfig: null,
        metadata: null,
        createdAt: new Date("2024-01-02"),
        updatedAt: new Date("2024-01-02"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.findFirst).mockResolvedValue({ id: "task-parent" } as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-daemon", host: "daemon-1", supportedBackends: ["codex"], capabilities: [] },
      ]);
      mergeRelatedTaskCardGroupMock.mockRejectedValue(new Error("preferences unavailable"));

      const token = createTestToken("user-1");
      const response = await POST(createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-1",
          title: "Child Task",
          backend_type: "codex",
          parent_task_id: "task-parent",
        },
      }));
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data).toMatchObject({
        id: "task-child",
        grouping: {
          parent_task_id: "task-parent",
          grouped: false,
          warning: "Task was created, but parent task grouping could not be saved",
        },
      });
      expect(db.task.create).toHaveBeenCalled();
      expect(realtimeHub.broadcastToUser).not.toHaveBeenCalled();
    });

    it("should default manual fire tasks to running when created by a fire host", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-fire", name: "Project Fire", userId: "user-1" };
      const mockTask = {
        id: "task-fire-running",
        projectId: "proj-fire",
        title: "Manual Fire Task",
        status: "running",
        agentHost: "conductor-fire-host-1",
        executionHost: "conductor-fire-host-1",
        metadata: null,
        createdAt: new Date("2024-01-02"),
        updatedAt: new Date("2024-01-02"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-fire",
          title: "Manual Fire Task",
          agent_host: "conductor-fire-host-1",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.status).toBe("running");
      expect(db.task.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: "running",
            agentHost: "conductor-fire-host-1",
            executionHost: "conductor-fire-host-1",
          }),
        })
      );
    });

    it("should allow fire host to create tasks on daemon-bound projects", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = {
        id: "proj-daemon",
        name: "Daemon Project",
        userId: "user-1",
        daemonHost: "my-daemon",
        workspacePath: "/home/user/project",
      };
      const mockTask = {
        id: "task-fire-daemon",
        projectId: "proj-daemon",
        title: "Fire on Daemon Project",
        status: "running",
        agentHost: "conductor-fire-host-1",
        executionHost: "conductor-fire-host-1",
        metadata: null,
        createdAt: new Date("2024-01-02"),
        updatedAt: new Date("2024-01-02"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-fire", host: "conductor-fire-host-1", supportedBackends: ["codex"], capabilities: [] },
      ] as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-daemon",
          title: "Fire on Daemon Project",
          agent_host: "conductor-fire-host-1",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.status).toBe("running");
      expect(db.task.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            agentHost: "conductor-fire-host-1",
            executionHost: "conductor-fire-host-1",
          }),
        })
      );
      // Fire host should NOT trigger create_task outbox command
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
      // But the task should still be bound in realtime hub
      expect(realtimeHub.bindTaskToAgent).toHaveBeenCalledWith("task-fire-daemon", "conductor-fire-host-1", "user-1");
    });

    it("should accept camelCase fields and map metadata", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-2", name: "Project 2", userId: "user-1" };
      const mockTask = {
        id: "task-3",
        projectId: "proj-2",
        title: "Camel Task",
        status: "pending",
        agentHost: "daemon-1",
        executionHost: "daemon-1",
        backendType: null,
        sessionId: null,
        sessionFilePath: null,
        metadata: JSON.stringify({ backendType: "codex", initialContent: "hello" }),
        createdAt: new Date("2024-01-03"),
        updatedAt: new Date("2024-01-03"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-daemon", host: "daemon-1", supportedBackends: ["codex"], capabilities: [] },
      ]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          projectId: "proj-2",
          title: "Camel Task",
          agentHost: "daemon-1",
          backendType: "codex",
          initialContent: "hello",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.id).toBe("task-3");
      expect(data.agent_host).toBe("daemon-1");
      expect(db.task.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "task-3" },
          data: expect.objectContaining({
            updatedAt: expect.any(Date),
          }),
        }),
      );
      expect(db.task.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            projectId: "proj-2",
            agentHost: "daemon-1",
          }),
        })
      );
    });

    it("should persist task session binding fields when provided", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-session", name: "Project Session", userId: "user-1" };
      const mockTask = {
        id: "task-session-1",
        projectId: "proj-session",
        title: "Session Task",
        status: "pending",
        taskType: "ai_task",
        agentHost: "daemon-1",
        executionHost: "daemon-1",
        backendType: "codex",
        sessionId: "session-1",
        sessionFilePath: "/tmp/session-1.jsonl",
        launchConfig: JSON.stringify({
          backendType: "codex",
          resumeSessionId: "session-1",
          sessionFilePath: "/tmp/session-1.jsonl",
        }),
        metadata: null,
        createdAt: new Date("2024-01-08"),
        updatedAt: new Date("2024-01-08"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-daemon", host: "daemon-1", supportedBackends: ["codex"], capabilities: [] },
      ]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-session",
          title: "Session Task",
          backend_type: "codex",
          session_id: "session-1",
          session_file_path: "/tmp/session-1.jsonl",
          agent_host: "daemon-1",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(db.task.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            backendType: "codex",
            sessionId: "session-1",
            sessionFilePath: "/tmp/session-1.jsonl",
          }),
        })
      );
      expect(data.backend_type).toBe("codex");
      expect(data.session_id).toBe("session-1");
      expect(data.session_file_path).toBe("/tmp/session-1.jsonl");
      expect(data.task_type).toBe("ai_task");
      expect(data.launch_config).toEqual({
        backendType: "codex",
        resumeSessionId: "session-1",
        sessionFilePath: "/tmp/session-1.jsonl",
      });
    });

    it("forces ai task launch config to use the project workspace and worktree branch", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = {
        id: "proj-bound",
        name: "Bound Project",
        userId: "user-1",
        daemonHost: "daemon-1",
        workspacePath: "/repo/bound",
        worktreeBranch: "main",
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(null);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-1",
          host: "daemon-1",
          supportedBackends: ["codex"],
          capabilities: [],
        },
      ]);
      mockPrismaQuery(db.task.create).mockImplementation(async ({ data }: any) => ({
        id: "task-bound-1",
        projectId: data.projectId,
        title: data.title,
        status: data.status,
        agentHost: data.agentHost,
        executionHost: data.executionHost,
        backendType: data.backendType,
        sessionId: data.sessionId,
        sessionFilePath: data.sessionFilePath,
        launchConfig: data.launchConfig,
        metadata: data.metadata,
        createdAt: new Date("2024-01-03"),
        updatedAt: new Date("2024-01-03"),
      }) as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-bound",
          title: "Bound Task",
          backend_type: "codex",
          agent_host: "daemon-1",
          launch_config: {
            cwd: "/tmp/override",
            worktreeBranch: "feature-branch",
            backendType: "codex",
          },
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(JSON.parse(vi.mocked(db.task.create).mock.calls.at(-1)?.[0].data.launchConfig as string)).toEqual({
        backendType: "codex",
        cwd: "/repo/bound",
        worktreeBranch: "main",
      });
      expect(data.launch_config).toEqual({
        backendType: "codex",
        cwd: "/repo/bound",
        worktreeBranch: "main",
      });
    });

    it("builds task worktree launch config for git-backed ai tasks and forwards it to the daemon", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const createdAt = new Date("2024-01-03T00:00:00.000Z");
      const mockProject = {
        id: "proj-git",
        name: "Git Project",
        userId: "user-1",
        daemonHost: "daemon-1",
        workspacePath: "/repo/packages/app",
        repoRoot: "/repo",
        worktreeBranch: "main",
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(null);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-1",
          host: "daemon-1",
          supportedBackends: ["codex"],
          capabilities: [],
        },
      ]);
      mockPrismaQuery(db.task.create).mockImplementation(async ({ data }: any) => ({
        id: data.id,
        projectId: data.projectId,
        title: data.title,
        status: data.status,
        agentHost: data.agentHost,
        executionHost: data.executionHost,
        backendType: data.backendType,
        sessionId: data.sessionId,
        sessionFilePath: data.sessionFilePath,
        launchConfig: data.launchConfig,
        metadata: data.metadata,
        createdAt,
        updatedAt: createdAt,
      }) as any);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-git",
            title: "Isolated Task",
            backend_type: "codex",
            launch_config: {
              worktree: true,
            },
          },
        }),
      );
      const data = await extractJson(response);
      const createdLaunchConfig = JSON.parse(
        vi.mocked(db.task.create).mock.calls.at(-1)?.[0].data.launchConfig as string,
      );

      expect(response.status).toBe(200);
      expect(createdLaunchConfig).toEqual({
        backendType: "codex",
        worktree: true,
        worktreeId: expect.any(String),
        worktreeBranch: expect.stringMatching(/^[0-9a-f]{6}$/),
        worktreeBaseRef: "main",
        projectRepoRoot: "/repo",
        projectWorkspacePath: "/repo/packages/app",
        projectRelativePath: "packages/app",
      });
      expect(data.id).toBe(createdLaunchConfig.worktreeId);
      expect(data.launch_config).toEqual(createdLaunchConfig);
      expect(enqueueAndAttemptAgentCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "create_task",
          taskId: createdLaunchConfig.worktreeId,
          envelope: {
            type: "create_task",
            payload: expect.objectContaining({
              task_id: createdLaunchConfig.worktreeId,
              launch_config: createdLaunchConfig,
            }),
          },
        }),
        expect.any(Object),
      );
    });

    it("rejects worktree requests for projects without git metadata", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = {
        id: "proj-no-git",
        name: "Plain Project",
        userId: "user-1",
        daemonHost: "daemon-1",
        workspacePath: "/repo/plain",
        repoRoot: null,
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(null);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-1",
          host: "daemon-1",
          supportedBackends: ["codex"],
          capabilities: [],
        },
      ]);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-no-git",
            title: "Bad Worktree",
            launch_config: {
              worktree: true,
            },
          },
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(409);
      expect(data.error).toBe("Worktree requires a git-backed bound project");
      expect(db.task.create).not.toHaveBeenCalled();
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
    });

    it("rejects worktree requests for PTY tasks", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = {
        id: "proj-git-pty",
        name: "Git Project",
        userId: "user-1",
        daemonHost: "daemon-1",
        workspacePath: "/repo/app",
        repoRoot: "/repo",
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(null);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-1",
          host: "daemon-1",
          supportedBackends: ["codex"],
          capabilities: ["pty_task"],
        },
      ]);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-git-pty",
            title: "Bad PTY Worktree",
            task_type: "pty_task",
            agent_host: "daemon-1",
            launch_config: {
              entrypointType: "shell",
              worktree: true,
            },
          },
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(400);
      expect(data.error).toBe("PTY task does not support worktree");
      expect(db.task.create).not.toHaveBeenCalled();
      expect(db.ptySession.create).not.toHaveBeenCalled();
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
    });

    it("falls back to legacy ai_task creation when PTY task columns are missing", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-legacy", name: "Legacy Project", userId: "user-1" };
      const createdAt = new Date("2024-01-11T00:00:00.000Z");

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create)
        .mockRejectedValueOnce(
          prismaError("P2022", 'The column `tasks.launch_config` does not exist in the current database.'),
        )
        .mockResolvedValueOnce({
          id: "task-legacy-create-1",
          projectId: "proj-legacy",
          title: "Legacy Create",
          status: "unknown",
          agentHost: "daemon-a",
          executionHost: "daemon-a",
          backendType: "codex",
          sessionId: "session-legacy",
          sessionFilePath: "/tmp/session-legacy.jsonl",
          metadata: JSON.stringify({ initialContent: "hi" }),
          createdAt,
          updatedAt: createdAt,
        } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-1",
          host: "daemon-a",
          supportedBackends: ["codex"],
          capabilities: [],
        },
      ]);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "message-1",
        createdAt,
      } as any);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-legacy",
            title: "Legacy Create",
            backend_type: "codex",
            session_id: "session-legacy",
            session_file_path: "/tmp/session-legacy.jsonl",
            initial_content: "hi",
            agent_host: "daemon-a",
          },
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(db.task.create).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          data: expect.not.objectContaining({
            taskType: expect.anything(),
            launchConfig: expect.anything(),
          }),
          select: expect.objectContaining({
            id: true,
            projectId: true,
            title: true,
            status: true,
            agentHost: true,
            executionHost: true,
          }),
        }),
      );
      expect(data).toEqual(
        expect.objectContaining({
          id: "task-legacy-create-1",
          task_type: "ai_task",
          launch_config: null,
          pty_session: null,
        }),
      );
      expect(enqueueAndAttemptAgentCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "create_task",
        }),
        expect.any(Object),
      );
    });

    it("falls back to legacy ai_task creation when issue relation columns are missing", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-legacy", name: "Legacy Project", userId: "user-1" };
      const createdAt = new Date("2024-01-12T00:00:00.000Z");

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create)
        .mockRejectedValueOnce(
          prismaError("P2022", 'The column `tasks.issue_id` does not exist in the current database.'),
        )
        .mockResolvedValueOnce({
          id: "task-legacy-issue-create-1",
          projectId: "proj-legacy",
          title: "Legacy Issue Create",
          taskType: "ai_task",
          status: "unknown",
          agentHost: "daemon-a",
          executionHost: "daemon-a",
          backendType: "codex",
          sessionId: "session-legacy",
          sessionFilePath: "/tmp/session-legacy.jsonl",
          launchConfig: JSON.stringify({ backendType: "codex", initialContent: "hi", cwd: null }),
          metadata: JSON.stringify({ initialContent: "hi" }),
          createdAt,
          updatedAt: createdAt,
        } as any);
      vi.mocked(db.task.update)
        .mockRejectedValueOnce(
          prismaError("P2022", 'The column `tasks.issue_id` does not exist in the current database.'),
        )
        .mockResolvedValueOnce({
          updatedAt: createdAt,
        } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-1",
          host: "daemon-a",
          supportedBackends: ["codex"],
          capabilities: [],
        },
      ]);
      vi.mocked(db.message.create).mockResolvedValue({
        id: "message-issue-1",
        createdAt,
      } as any);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-legacy",
            title: "Legacy Issue Create",
            backend_type: "codex",
            session_id: "session-legacy",
            session_file_path: "/tmp/session-legacy.jsonl",
            initial_content: "hi",
            agent_host: "daemon-a",
          },
        }),
      );
      const data = await extractJson(response);
      const issueIdFallbackCreateCall = vi.mocked(db.task.create).mock.calls[1]?.[0];

      expect(response.status).toBe(200);
      // issueId-only fallback: PTY columns preserved, only issueId removed
      expect(issueIdFallbackCreateCall?.data).not.toHaveProperty("issueId");
      expect(issueIdFallbackCreateCall?.data).toHaveProperty("taskType", "ai_task");
      expect(issueIdFallbackCreateCall?.data).toHaveProperty("launchConfig");
      expect(data).toEqual(
        expect.objectContaining({
          id: "task-legacy-issue-create-1",
          issue_id: null,
          task_type: "ai_task",
        }),
      );
    });

    it("rejects invalid PTY terminal dimensions before creating the task", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-pty", name: "Project Pty", userId: "user-1" };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-pty-1",
          host: "daemon-1",
          supportedBackends: ["codex"],
          capabilities: ["pty_task"],
        },
      ]);

      const response = await POST(
        createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-pty",
            title: "Bad PTY",
            task_type: "pty_task",
            agent_host: "daemon-1",
            launch_config: {
              entrypointType: "tool_preset",
              toolPreset: "codex",
              cols: "-1",
            },
          },
        }),
      );
      const data = await extractJson(response);

      expect(response.status).toBe(400);
      expect(data.error).toContain("cols");
      expect(db.task.create).not.toHaveBeenCalled();
      expect(db.ptySession.create).not.toHaveBeenCalled();
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
    });

    it("uses a transaction for PTY task creation so ptySession failures do not dispatch partial state", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-pty", name: "Project Pty", userId: "user-1" };
      const createdAt = new Date("2024-01-09T00:00:00.000Z");

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-pty-1",
          host: "daemon-1",
          supportedBackends: ["codex"],
          capabilities: ["pty_task"],
        },
      ]);
      vi.mocked(db.$transaction).mockImplementationOnce(async (callback: any) =>
        callback({
          task: {
            create: vi.fn().mockResolvedValue({
              id: "task-pty-tx-1",
              projectId: "proj-pty",
              title: "Broken PTY",
              taskType: "pty_task",
              status: "unknown",
              agentHost: "daemon-1",
              executionHost: null,
              backendType: null,
              sessionId: null,
              sessionFilePath: null,
              launchConfig: JSON.stringify({
                entrypointType: "tool_preset",
                toolPreset: "codex",
              }),
              metadata: null,
              createdAt,
              updatedAt: createdAt,
            }),
          },
          ptySession: {
            create: vi.fn().mockRejectedValue(new Error("transient-pty-write-failure")),
          },
        }),
      );

      await expect(
        POST(
          createMockRequest({
            method: "POST",
            token: createTestToken("user-1"),
            body: {
              project_id: "proj-pty",
              title: "Broken PTY",
              task_type: "pty_task",
              agent_host: "daemon-1",
              launch_config: {
                entrypointType: "tool_preset",
                toolPreset: "codex",
              },
            },
          }),
        ),
      ).rejects.toThrow("transient-pty-write-failure");

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(realtimeHub.bindTaskToAgent).not.toHaveBeenCalled();
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
    });

    it("should enqueue create_pty_task for pty_task records", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-pty", name: "Project Pty", userId: "user-1" };
      const createdAt = new Date("2024-01-09T00:00:00.000Z");
      const mockTask = {
        id: "task-pty-1",
        projectId: "proj-pty",
        title: "Codex Terminal",
        taskType: "pty_task",
        status: "unknown",
        agentHost: "daemon-1",
        executionHost: null,
        backendType: null,
        sessionId: null,
        sessionFilePath: null,
        launchConfig: JSON.stringify({
          entrypointType: "tool_preset",
          toolPreset: "codex",
          cwd: "/tmp/worktree",
          cols: 120,
          rows: 40,
        }),
        metadata: null,
        createdAt,
        updatedAt: createdAt,
      };
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-pty-1",
          host: "daemon-1",
          supportedBackends: ["codex"],
          capabilities: ["pty_task"],
        },
      ]);
      vi.mocked(db.ptySession.create).mockResolvedValue({
        id: "pty-1",
        taskId: "task-pty-1",
        state: "pending",
        entrypointType: "tool_preset",
        toolPreset: "codex",
        commandJson: null,
        cwd: "/tmp/worktree",
        envJson: null,
        shell: null,
        pid: null,
        cols: 120,
        rows: 40,
        lastOutputSeq: 0,
        startedAt: null,
        closedAt: null,
        createdAt,
        updatedAt: createdAt,
      } as any);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-pty",
          title: "Codex Terminal",
          task_type: "pty_task",
          agent_host: "daemon-1",
          launch_config: {
            entrypointType: "tool_preset",
            toolPreset: "codex",
            cwd: "/tmp/worktree",
            cols: 120,
            rows: 40,
          },
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(db.task.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            taskType: "pty_task",
            executionHost: null,
            launchConfig: JSON.stringify({
              entrypointType: "tool_preset",
              toolPreset: "codex",
              cwd: "/tmp/worktree",
              cols: 120,
              rows: 40,
            }),
          }),
        }),
      );
      expect(db.ptySession.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          taskId: "task-pty-1",
          state: "pending",
          entrypointType: "tool_preset",
          toolPreset: "codex",
          cwd: "/tmp/worktree",
          cols: 120,
          rows: 40,
        }),
      });
      expect(db.message.create).not.toHaveBeenCalled();
      expect(realtimeHub.bindTaskToAgent).toHaveBeenCalledWith("task-pty-1", "daemon-1", "user-1");
      expect(enqueueAndAttemptAgentCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "user-1",
          agentHost: "daemon-1",
          taskId: "task-pty-1",
          eventType: "create_pty_task",
          envelope: {
            type: "create_pty_task",
            payload: expect.objectContaining({
              task_id: "task-pty-1",
              project_id: "proj-pty",
              title: "Codex Terminal",
              pty_session_id: "pty-1",
              launch_config: {
                entrypointType: "tool_preset",
                toolPreset: "codex",
                cwd: "/tmp/worktree",
                cols: 120,
                rows: 40,
              },
              request_id: expect.any(String),
            }),
          },
        }),
        expect.any(Object),
      );
      expect(data.task_type).toBe("pty_task");
      expect(data.launch_config).toEqual({
        entrypointType: "tool_preset",
        toolPreset: "codex",
        cwd: "/tmp/worktree",
        cols: 120,
        rows: 40,
      });
      expect(data.pty_session).toEqual(
        expect.objectContaining({
          id: "pty-1",
          task_id: "task-pty-1",
          state: "pending",
          tool_preset: "codex",
          cwd: "/tmp/worktree",
          cols: 120,
          rows: 40,
        }),
      );
    });

    it("sends a New Terminal on the default project to the chosen daemon without a cwd", async () => {
      // No cwd reaches the daemon, which then starts the shell in HOME.
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-default", name: "Default", userId: "user-1" };
      const createdAt = new Date("2024-01-09T00:00:00.000Z");
      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockImplementation((async ({ data }: any) => ({
        id: "task-term-1",
        status: "unknown",
        executionHost: null,
        backendType: null,
        sessionId: null,
        sessionFilePath: null,
        metadata: null,
        createdAt,
        updatedAt: createdAt,
        ...data,
      })) as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-a", host: "daemon-a", supportedBackends: [], capabilities: ["pty_task"] },
        { id: "agent-b", host: "daemon-b", supportedBackends: [], capabilities: ["pty_task"] },
      ]);
      vi.mocked(db.ptySession.create).mockResolvedValue({
        id: "pty-term-1",
        taskId: "task-term-1",
        state: "pending",
        entrypointType: "shell",
        cwd: null,
        createdAt,
        updatedAt: createdAt,
      } as any);

      const response = await POST(createMockRequest({
        method: "POST",
        token: createTestToken("user-1"),
        body: {
          project_id: "proj-default",
          title: "Orion",
          task_type: "pty_task",
          agent_host: "daemon-b",
          launch_config: { entrypointType: "shell" },
        },
      }));

      expect(response.status).toBe(200);
      expect(enqueueAndAttemptAgentCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          agentHost: "daemon-b",
          eventType: "create_pty_task",
          envelope: {
            type: "create_pty_task",
            payload: expect.objectContaining({
              project_id: "proj-default",
              title: "Orion",
              launch_config: { entrypointType: "shell" },
            }),
          },
        }),
        expect.any(Object),
      );
    });

    it("should reject pty_task when requested agent is not PTY-capable", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-pty", name: "Project Pty", userId: "user-1" };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-old",
          host: "daemon-old",
          supportedBackends: ["codex"],
          capabilities: [],
        },
      ]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-pty",
          title: "Unsupported Terminal",
          task_type: "pty_task",
          agent_host: "daemon-old",
          launch_config: {
            entrypointType: "tool_preset",
            toolPreset: "codex",
          },
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(409);
      expect(data.error).toContain("does not support");
      expect(db.task.create).not.toHaveBeenCalled();
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
    });

    it("should auto-select a PTY-capable daemon and ignore fire or old daemon hosts", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-pty-auto", name: "Project Pty Auto", userId: "user-1" };
      const createdAt = new Date("2024-01-10T00:00:00.000Z");
      const mockTask = {
        id: "task-pty-auto-1",
        projectId: "proj-pty-auto",
        title: "Auto PTY",
        taskType: "pty_task",
        status: "unknown",
        agentHost: "daemon-new",
        executionHost: null,
        backendType: null,
        sessionId: null,
        sessionFilePath: null,
        launchConfig: JSON.stringify({
          entrypointType: "tool_preset",
          toolPreset: "codex",
        }),
        metadata: null,
        createdAt,
        updatedAt: createdAt,
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(db.ptySession.create).mockResolvedValue({
        id: "pty-auto-1",
        taskId: "task-pty-auto-1",
        state: "pending",
        entrypointType: "tool_preset",
        toolPreset: "codex",
        commandJson: null,
        cwd: null,
        envJson: null,
        shell: null,
        pid: null,
        cols: null,
        rows: null,
        lastOutputSeq: 0,
        startedAt: null,
        closedAt: null,
        createdAt,
        updatedAt: createdAt,
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-fire",
          host: "conductor-fire-worker",
          supportedBackends: ["codex"],
          capabilities: ["pty_task"],
        },
        {
          id: "agent-old",
          host: "daemon-old",
          supportedBackends: ["codex"],
          capabilities: [],
        },
        {
          id: "agent-new",
          host: "daemon-new",
          supportedBackends: ["codex"],
          capabilities: ["pty_task"],
        },
      ]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-pty-auto",
          title: "Auto PTY",
          task_type: "pty_task",
          launch_config: {
            entrypointType: "tool_preset",
            toolPreset: "codex",
          },
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.agent_host).toBe("daemon-new");
      expect(db.task.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            agentHost: "daemon-new",
          }),
        }),
      );
    });

    it("should auto-assign an available daemon when agent_host is missing", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-3", name: "Project 3", userId: "user-1" };
      const mockTask = {
        id: "task-4",
        projectId: "proj-3",
        title: "Auto Task",
        status: "pending",
        agentHost: "daemon-1",
        executionHost: "daemon-1",
        backendType: null,
        sessionId: null,
        sessionFilePath: null,
        metadata: null,
        createdAt: new Date("2024-01-04"),
        updatedAt: new Date("2024-01-04"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-1", host: "daemon-1", supportedBackends: [], capabilities: [] },
      ]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: { project_id: "proj-3", title: "Auto Task" },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.agent_host).toBe("daemon-1");
      expect(db.task.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            agentHost: "daemon-1",
          }),
        })
      );
    });

    it("should prefer daemon host over conductor-fire host for auto-assignment", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-4", name: "Project 4", userId: "user-1" };
      const mockTask = {
        id: "task-5",
        projectId: "proj-4",
        title: "Daemon Preferred Task",
        status: "pending",
        agentHost: "daemon-1",
        executionHost: "daemon-1",
        backendType: null,
        sessionId: null,
        sessionFilePath: null,
        metadata: null,
        createdAt: new Date("2024-01-05"),
        updatedAt: new Date("2024-01-05"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-fire", host: "conductor-fire-unknown-host-123", supportedBackends: [], capabilities: [] },
        { id: "agent-daemon", host: "daemon-1", supportedBackends: ["codex", "claude"], capabilities: [] },
      ]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: { project_id: "proj-4", title: "Daemon Preferred Task" },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.agent_host).toBe("daemon-1");
      expect(db.task.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            agentHost: "daemon-1",
          }),
        })
      );
    });

    it("should reject an app task when only a fire host is connected", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-app-only", name: "App Task Project", userId: "user-1" };
      const mockTask = {
        id: "task-app-only",
        projectId: "proj-app-only",
        title: "App Task",
        status: "init",
        agentHost: null,
        executionHost: null,
        backendType: "codex",
        sessionId: null,
        sessionFilePath: null,
        metadata: JSON.stringify({ backendType: "codex" }),
        createdAt: new Date("2024-01-05"),
        updatedAt: new Date("2024-01-05"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        {
          id: "agent-fire",
          host: "conductor-fire-only-host",
          supportedBackends: ["codex"],
          capabilities: [],
        },
      ]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-app-only",
          title: "App Task",
          backendType: "codex",
        },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(409);
      expect(data.error).toBe("No app-task daemon is online");
      expect(db.task.create).not.toHaveBeenCalled();
      expect(realtimeHub.bindTaskToAgent).not.toHaveBeenCalled();
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
    });

    it("should prefer daemon supporting requested backend type", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-5", name: "Project 5", userId: "user-1" };
      const mockTask = {
        id: "task-6",
        projectId: "proj-5",
        title: "Backend Matched Task",
        status: "pending",
        agentHost: "daemon-claude",
        executionHost: "daemon-claude",
        backendType: null,
        sessionId: null,
        sessionFilePath: null,
        metadata: JSON.stringify({ backendType: "claude" }),
        createdAt: new Date("2024-01-06"),
        updatedAt: new Date("2024-01-06"),
      };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(db.task.create).mockResolvedValue(mockTask as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-codex", host: "daemon-codex", supportedBackends: ["codex"], capabilities: [] },
        { id: "agent-claude", host: "daemon-claude", supportedBackends: ["claude"], capabilities: [] },
      ]);

      const token = createTestToken("user-1");
      const request = createMockRequest({
        method: "POST",
        token,
        body: { project_id: "proj-5", title: "Backend Matched Task", backendType: "claude" },
      });
      const response = await POST(request);
      const data = await extractJson(response);

      expect(response.status).toBe(200);
      expect(data.agent_host).toBe("daemon-claude");
      expect(db.task.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            agentHost: "daemon-claude",
          }),
        })
      );
    });

    it("should reject a requested backend that no connected daemon supports", async () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      const mockProject = { id: "proj-5", name: "Project 5", userId: "user-1" };

      vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
      setDefaultProjectId(mockProject.id);
      vi.mocked(db.project.findFirst).mockResolvedValue(mockProject as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "agent-codex", host: "daemon-codex", supportedBackends: ["codex"], capabilities: [] },
      ]);

      const token = createTestToken("user-1");
      const response = await POST(createMockRequest({
        method: "POST",
        token,
        body: {
          project_id: "proj-5",
          title: "Unsupported Backend Task",
          backend_type: "claude",
        },
      }));
      const data = await extractJson(response);

      expect(response.status).toBe(409);
      expect(data.error).toBe("No connected daemon supports backend claude");
      expect(db.task.create).not.toHaveBeenCalled();
      expect(enqueueAndAttemptAgentCommand).not.toHaveBeenCalled();
    });

    it("refuses a caller-supplied remoteWorktree: only a global backend mints one", async () => {
      vi.spyOn(authService, "authenticateToken").mockResolvedValue({
        id: "user-1",
        email: "test@example.com",
        phone: null,
      });
      mockPrismaQuery(db.project.findFirst).mockResolvedValue({
        id: "proj-a",
        name: "conductor",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/Users/a/conductor",
        repoRoot: "/Users/a/conductor",
      } as any);
      vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
        { id: "a", host: "daemon-a", supportedBackends: ["claude"], capabilities: [] },
        { id: "b", host: "daemon-b", supportedBackends: ["claude"], capabilities: ["remote_exec", "remote_file"] },
      ] as any);
      for (const launchConfig of [
        { remoteWorktree: { host: "daemon-b" } },
        { remote_worktree: { host: "daemon-b", repoRoot: "/evil", workspacePath: "/evil", branch: "main" } },
        { remoteWorktree: "daemon-b" },
      ]) {
        const response = await POST(
          createMockRequest({
            method: "POST",
            token: createTestToken("user-1"),
            body: { project_id: "proj-a", title: "Fix", backend_type: "claude", launch_config: launchConfig },
          }),
        );
        expect(response.status).toBe(400);
        expect((await extractJson(response)).error).toMatch(/remoteWorktree is no longer supported/);
      }
      expect(db.task.create).not.toHaveBeenCalled();
    });

    describe("globalBackend (RFC 0041)", () => {
      const mockUser = { id: "user-1", email: "test@example.com", phone: null };
      // The project the user creates the task in: its code lives on daemon-b.
      const projectB = {
        id: "proj-b",
        name: "conductor",
        userId: "user-1",
        daemonHost: "daemon-b",
        workspacePath: "/home/b/conductor",
        repoRoot: "/home/b/conductor",
        worktreeBranch: "develop",
        lastCommit: "abc1234",
        gitRemoteUrl: "github.com/acme/conductor",
      };
      // The same repository bound on the AI daemon (daemon-a).
      const projectA = {
        id: "proj-a",
        name: "conductor",
        userId: "user-1",
        daemonHost: "daemon-a",
        workspacePath: "/Users/a/conductor",
        repoRoot: "/Users/a/conductor",
        worktreeBranch: "main",
        gitRemoteUrl: "github.com/acme/conductor",
      };
      const defaultProject = {
        id: "proj-default",
        name: "Default",
        userId: "user-1",
        daemonHost: null,
        workspacePath: null,
        repoRoot: null,
      };
      const bothOnline = [
        { id: "a", host: "daemon-a", supportedBackends: ["claude", "codex"], capabilities: ["global_backend_v1", "shared_ai_global_backend_v1"] },
        { id: "b", host: "daemon-b", supportedBackends: [], capabilities: ["remote_exec", "remote_file"] },
      ];
      let siblingProject: Record<string, unknown> | null = projectA;

      const postGlobal = (extra: Record<string, unknown> = {}) =>
        POST(
          createMockRequest({
            method: "POST",
            token: createTestToken("user-1"),
            body: {
              project_id: "proj-b",
              title: "Fix",
              initial_content: "Fix the flaky test",
              agent_host: "daemon-b",
              global_backend: { host: "daemon-a", backend: "claude" },
              ...extra,
            },
          }),
        );
      const createdData = () => vi.mocked(db.task.create).mock.calls[0][0].data as any;

      beforeEach(() => {
        siblingProject = projectA;
        setDefaultProjectId("proj-default");
        vi.spyOn(authService, "authenticateToken").mockResolvedValue(mockUser);
        vi.spyOn(authService, "ensureDefaultProject").mockResolvedValue(defaultProject as any);
        getGlobalAiBackendsMock.mockResolvedValue([{ host: "daemon-a", backend: "claude" }]);
        vi.mocked(db.daemonShare.findMany).mockResolvedValue([]);
        mockPrismaQuery(db.project.findFirst).mockImplementation(async ({ where }: any) =>
          where?.id === "proj-b" ? (projectB as any) : null,
        );
        mockPrismaQuery(db.project.findMany).mockImplementation(async ({ where }: any) =>
          where?.daemonHost === "daemon-a" && siblingProject ? [siblingProject as any] : [],
        );
        vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue(bothOnline as any);
        mockPrismaQuery(db.task.create).mockImplementation(async ({ data }: any) => ({
          ...data,
          secondProjectId: data.secondProjectId ?? null,
          issueId: null,
          taskType: "ai_task",
          createdAt: new Date("2026-09-26T00:00:00.000Z"),
          updatedAt: new Date("2026-09-26T00:00:00.000Z"),
        }) as any);
        vi.mocked(db.message.create).mockResolvedValue({
          id: "message-1",
          createdAt: new Date("2026-09-26T00:00:01.000Z"),
        } as any);
      });

      it("files the task on the AI daemon's copy of the project and shows it under the code's project", async () => {
        const response = await postGlobal({ launch_config: { worktree: true } });
        expect(response.status).toBe(200);

        const created = createdData();
        expect(created.projectId).toBe("proj-a");
        expect(created.secondProjectId).toBe("proj-b");
        expect(created.agentHost).toBe("daemon-a");
        expect(created.backendType).toBe("claude");
        const launchConfig = JSON.parse(created.launchConfig);
        // The worktree belongs on daemon-b; daemon-a must not create one locally.
        expect(launchConfig.worktree).toBeUndefined();
        expect(launchConfig.cwd).toBe("/Users/a/conductor");
        expect(launchConfig.remoteWorkspace).toBeUndefined();
        expect(launchConfig.remoteWorktree).toMatchObject({
          host: "daemon-b",
          projectId: "proj-b",
          repoRoot: "/home/b/conductor",
          workspacePath: "/home/b/conductor",
          baseRef: "develop",
        });
        expect(JSON.parse(created.metadata).globalBackend).toEqual({ host: "daemon-a", backend: "claude" });
        const firstMessage = vi.mocked(db.message.create).mock.calls[0][0].data as any;
        expect(firstMessage.content).toContain("[conductor:remote-worktree]");
        expect(firstMessage.content).toContain("Fix the flaky test");
      });

      it("works directly in the code's project directory when no worktree is requested", async () => {
        siblingProject = null;
        const response = await postGlobal();
        expect(response.status).toBe(200);

        const created = createdData();
        expect(created.projectId).toBe("proj-default");
        expect(created.secondProjectId).toBe("proj-b");
        expect(created.agentHost).toBe("daemon-a");
        const launchConfig = JSON.parse(created.launchConfig);
        expect(launchConfig.cwd).toBeUndefined();
        expect(launchConfig.remoteWorktree).toBeUndefined();
        expect(launchConfig.remoteWorkspace).toEqual({
          host: "daemon-b",
          projectId: "proj-b",
          repoRoot: "/home/b/conductor",
          workspacePath: "/home/b/conductor",
        });
        const firstMessage = vi.mocked(db.message.create).mock.calls[0][0].data as any;
        expect(firstMessage.content).toContain("[conductor:remote-workspace]");
        expect(firstMessage.content).not.toContain("git worktree add");
        expect(firstMessage.content).not.toContain("READ-ONLY copy");
      });

      it("runs a default-project task's AI on the global backend in a temporary workspace on the picked daemon", async () => {
        mockPrismaQuery(db.project.findFirst).mockImplementation(async ({ where }: any) =>
          where?.id === "proj-default" ? (defaultProject as any) : null,
        );
        requestRemoteExecMock.mockResolvedValueOnce({
          ok: true,
          action: "create_workspace",
          result: { workspace: "/home/b/ws/2026-12-31/09-25-00_remote_abcd1234" },
        });
        const response = await postGlobal({ project_id: "proj-default" });
        expect(response.status).toBe(200);
        expect(requestRemoteExecMock).toHaveBeenCalledWith(expect.objectContaining({
          agentHost: "daemon-b",
          action: "create_workspace",
        }));

        const created = createdData();
        expect(created.projectId).toBe("proj-default");
        expect(created.secondProjectId).toBeFalsy();
        expect(created.agentHost).toBe("daemon-a");
        const launchConfig = JSON.parse(created.launchConfig);
        expect(launchConfig.cwd).toBeUndefined();
        expect(launchConfig.remoteWorkspace).toEqual({
          host: "daemon-b",
          projectId: "proj-default",
          repoRoot: "/home/b/ws/2026-12-31/09-25-00_remote_abcd1234",
          workspacePath: "/home/b/ws/2026-12-31/09-25-00_remote_abcd1234",
        });
        expect(JSON.parse(created.metadata).globalBackend).toEqual({ host: "daemon-a", backend: "claude" });
      });

      it("runs a default-project global task in an explicit initial path on the picked daemon", async () => {
        mockPrismaQuery(db.project.findFirst).mockImplementation(async ({ where }: any) =>
          where?.id === "proj-default" ? (defaultProject as any) : null,
        );
        requestRemoteExecMock.mockResolvedValueOnce({
          ok: true,
          action: "exec",
          result: { workspace: "/home/b/ws/demo" },
        });
        const response = await postGlobal({
          project_id: "proj-default",
          launch_config: { cwd: "~/ws/demo" },
        });
        expect(response.status).toBe(200);
        expect(requestRemoteExecMock).toHaveBeenCalledWith(expect.objectContaining({
          agentHost: "daemon-b",
          args: expect.objectContaining({ command: "pwd", workspace: "~/ws/demo" }),
        }));

        const created = createdData();
        const launchConfig = JSON.parse(created.launchConfig);
        expect(launchConfig.cwd).toBeUndefined();
        expect(launchConfig.remoteWorkspace).toEqual({
          host: "daemon-b",
          projectId: "proj-default",
          repoRoot: "/home/b/ws/demo",
          workspacePath: "/home/b/ws/demo",
        });
      });

      it("validates and canonicalizes launch_config.cwd for a local default-project task", async () => {
        mockPrismaQuery(db.project.findFirst).mockImplementation(async ({ where }: any) =>
          where?.id === "proj-default" ? (defaultProject as any) : null,
        );
        vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
          { ...bothOnline[1], supportedBackends: ["codex"] },
        ] as any);
        requestRemoteExecMock.mockResolvedValueOnce({
          ok: true,
          action: "exec",
          result: { workspace: "/home/b/ws/demo" },
        });
        const response = await POST(createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-default",
            title: "Local default with cwd",
            agent_host: "daemon-b",
            backend_type: "codex",
            launch_config: { cwd: "~/ws/demo" },
          },
        }));
        expect(response.status).toBe(200);
        expect(requestRemoteExecMock).toHaveBeenCalledWith(expect.objectContaining({
          agentHost: "daemon-b",
          args: expect.objectContaining({ command: "pwd", workspace: "~/ws/demo" }),
        }));
        const created = createdData();
        expect(JSON.parse(created.launchConfig).cwd).toBe("/home/b/ws/demo");
      });

      it("rejects a relative or missing launch_config.cwd for a local default-project task", async () => {
        mockPrismaQuery(db.project.findFirst).mockImplementation(async ({ where }: any) =>
          where?.id === "proj-default" ? (defaultProject as any) : null,
        );
        vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
          { ...bothOnline[1], supportedBackends: ["codex"] },
        ] as any);

        const relativeResp = await POST(createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-default",
            title: "Relative cwd",
            agent_host: "daemon-b",
            backend_type: "codex",
            launch_config: { cwd: "ws/demo" },
          },
        }));
        expect(relativeResp.status).toBe(400);
        expect((await extractJson(relativeResp)).error).toMatch(/absolute path or start with ~/);
        expect(db.task.create).not.toHaveBeenCalled();

        requestRemoteExecMock.mockResolvedValueOnce({
          ok: false,
          reason: "remote_error",
          message: "workspace does not exist: /home/b/missing",
        });
        const missingResp = await POST(createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-default",
            title: "Missing cwd",
            agent_host: "daemon-b",
            backend_type: "codex",
            launch_config: { cwd: "/home/b/missing" },
          },
        }));
        expect(missingResp.status).toBe(400);
        expect((await extractJson(missingResp)).error).toBe("workspace does not exist: /home/b/missing");
        expect(db.task.create).not.toHaveBeenCalled();

        requestRemoteExecMock.mockResolvedValueOnce({
          ok: false,
          reason: "timeout",
          message: "daemon did not respond within 5000ms",
        });
        const timeoutResp = await POST(createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-default",
            title: "Timeout cwd",
            agent_host: "daemon-b",
            backend_type: "codex",
            launch_config: { cwd: "/home/b/slow" },
          },
        }));
        expect(timeoutResp.status).toBe(409);
        expect((await extractJson(timeoutResp)).error).toBe(
          "Could not validate working directory on daemon-b: daemon did not respond within 5000ms",
        );
        expect(db.task.create).not.toHaveBeenCalled();
      });

      it("forwards launch_config.cwd without remote_exec validation when the daemon lacks remote_exec", async () => {
        mockPrismaQuery(db.project.findFirst).mockImplementation(async ({ where }: any) =>
          where?.id === "proj-default" ? (defaultProject as any) : null,
        );
        vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
          { id: "b", host: "daemon-b", supportedBackends: ["codex"], capabilities: [] },
        ] as any);
        const response = await POST(createMockRequest({
          method: "POST",
          token: createTestToken("user-1"),
          body: {
            project_id: "proj-default",
            title: "No remote_exec",
            agent_host: "daemon-b",
            backend_type: "codex",
            launch_config: { cwd: "~/ws/demo" },
          },
        }));
        expect(response.status).toBe(200);
        expect(requestRemoteExecMock).not.toHaveBeenCalled();
        expect(JSON.parse(createdData().launchConfig).cwd).toBe("~/ws/demo");
      });

      it("rejects malformed launch_config before calling remote_exec for global_backend", async () => {
        mockPrismaQuery(db.project.findFirst).mockImplementation(async ({ where }: any) =>
          where?.id === "proj-default" ? (defaultProject as any) : null,
        );
        const response = await postGlobal({
          project_id: "proj-default",
          launch_config: "not-an-object",
        });
        expect(response.status).toBe(400);
        expect((await extractJson(response)).error).toBe("launch_config must be an object");
        expect(requestRemoteExecMock).not.toHaveBeenCalled();
      });

      it("refuses a bound project's global task aimed at another code daemon", async () => {
        const response = await postGlobal({ agent_host: "daemon-c" });
        expect(response.status).toBe(409);
        expect((await extractJson(response)).error).toBe(
          'Project "conductor" is bound to daemon-b; its code cannot be worked on from daemon-c',
        );
        expect(db.task.create).not.toHaveBeenCalled();
      });

      it("rejects a default-project global task when the code daemon cannot report its home", async () => {
        mockPrismaQuery(db.project.findFirst).mockImplementation(async ({ where }: any) =>
          where?.id === "proj-default" ? (defaultProject as any) : null,
        );
        requestRemoteExecMock.mockResolvedValueOnce({ ok: false, reason: "timeout", message: "daemon did not respond within 5000ms" });
        const response = await postGlobal({ project_id: "proj-default" });
        expect(response.status).toBe(409);
        expect((await extractJson(response)).error).toBe(
          "Could not resolve a working directory on daemon-b: daemon did not respond within 5000ms",
        );
        expect(db.task.create).not.toHaveBeenCalled();
      });

      it("treats a global backend on the project's own daemon as an ordinary local task", async () => {
        getGlobalAiBackendsMock.mockResolvedValue([{ host: "daemon-b", backend: "claude" }]);
        vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
          bothOnline[0],
          { ...bothOnline[1], supportedBackends: ["claude"] },
        ] as any);
        const response = await postGlobal({
          global_backend: { host: "daemon-b", backend: "claude" },
          launch_config: { worktree: true },
        });
        expect(response.status).toBe(200);
        const created = createdData();
        expect(created.projectId).toBe("proj-b");
        expect(created.secondProjectId).toBeUndefined();
        expect(created.agentHost).toBe("daemon-b");
        const launchConfig = JSON.parse(created.launchConfig);
        expect(launchConfig.worktree).toBe(true);
        expect(launchConfig.remoteWorktree).toBeUndefined();
        expect(launchConfig.remoteWorkspace).toBeUndefined();
      });

      it("rejects a backend that is not in the user's global AI backends", async () => {
        getGlobalAiBackendsMock.mockResolvedValue([{ host: "daemon-a", backend: "codex" }]);
        const response = await postGlobal();
        expect(response.status).toBe(409);
        expect((await extractJson(response)).error).toBe("claude @ daemon-a is not one of your global AI backends");
        expect(db.task.create).not.toHaveBeenCalled();
      });

      it("rejects when the code's daemon cannot be driven over conductor remote", async () => {
        vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
          bothOnline[0],
          { ...bothOnline[1], capabilities: ["remote_exec"] },
        ] as any);
        const response = await postGlobal();
        expect(response.status).toBe(409);
        expect((await extractJson(response)).error).toMatch(/does not support remote_file/);
        expect(db.task.create).not.toHaveBeenCalled();
      });

      it("rejects when the AI daemon is offline", async () => {
        vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([bothOnline[1]] as any);
        const response = await postGlobal();
        expect(response.status).toBe(409);
        expect(db.task.create).not.toHaveBeenCalled();
      });

      it("rejects an AI daemon whose CLI cannot drive another daemon yet", async () => {
        vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
          { ...bothOnline[0], capabilities: [] },
          bothOnline[1],
        ] as any);
        const response = await postGlobal();
        expect(response.status).toBe(409);
        expect((await extractJson(response)).error).toBe(
          "Upgrade the conductor CLI on daemon-a to use it as a global AI backend",
        );
        expect(db.task.create).not.toHaveBeenCalled();
      });

      it("allows a shared AI daemon but refuses shared code", async () => {
        mockPrismaQuery(db.daemonShare.findMany).mockImplementation(async ({ where }: any) =>
          where.guestHost.in.includes("daemon-a") ? [{ guestHost: "daemon-a" }] as any : [],
        );
        const allowed = await postGlobal();
        expect(allowed.status).toBe(200);
        expect(createdData().agentHost).toBe("daemon-a");

        vi.mocked(db.task.create).mockClear();
        vi.mocked(db.daemonShare.findMany).mockResolvedValue([{ guestHost: "daemon-b" }] as any);
        const refused = await postGlobal();
        expect(refused.status).toBe(403);
        expect((await extractJson(refused)).error).toContain("shared daemon for code");
        expect(db.task.create).not.toHaveBeenCalled();
      });

      it("rejects combining with remoteWorktree, agent groups, a mismatched backend, or a PTY task", async () => {
        let response = await postGlobal({ launch_config: { remoteWorktree: { host: "daemon-b" } } });
        expect(response.status).toBe(400);
        response = await postGlobal({ agents: ["feature-dev"] });
        expect(response.status).toBe(409);
        response = await postGlobal({ backend_type: "codex" });
        expect(response.status).toBe(400);
        response = await postGlobal({ task_type: "pty_task" });
        expect(response.status).toBe(400);
        response = await postGlobal({ global_backend: { host: "daemon-a" } });
        expect(response.status).toBe(400);
        expect(db.task.create).not.toHaveBeenCalled();
      });

      it("never trusts a caller-supplied remoteWorkspace", async () => {
        vi.mocked(realtimeHub.getAgentsForUser).mockReturnValue([
          bothOnline[0],
          { ...bothOnline[1], supportedBackends: ["claude"] },
        ] as any);
        const response = await postGlobal({
          global_backend: undefined,
          backend_type: "claude",
          launch_config: {
            remoteWorkspace: { host: "daemon-a", projectId: "x", repoRoot: "/evil", workspacePath: "/evil" },
          },
        });
        expect(response.status).toBe(200);
        const created = createdData();
        expect(created.agentHost).toBe("daemon-b");
        expect(JSON.parse(created.launchConfig).remoteWorkspace).toBeUndefined();
      });
    });
  });
});
