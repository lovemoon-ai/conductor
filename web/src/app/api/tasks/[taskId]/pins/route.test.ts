import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { GET, PATCH } from './route';
import { createMockRequest } from '@/__tests__/helpers';
vi.mock('@/lib/auth/middleware', () => ({ getActiveSubscriptionUser: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { task: { findFirst: vi.fn() }, message: { findMany: vi.fn(), updateMany: vi.fn() } } }));
const { getActiveSubscriptionUser } = await import('@/lib/auth/middleware');
const { db } = await import('@/lib/db');
const context = { params: Promise.resolve({ taskId: 't1' }) };
const request = (body?: unknown) => createMockRequest({ method: body === undefined ? 'GET' : 'PATCH', url: 'http://localhost/api/tasks/t1/pins', body });
describe('message pins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getActiveSubscriptionUser).mockResolvedValue({ id: 'u1' } as any);
    vi.mocked(db.task.findFirst).mockResolvedValue({ id: 't1' } as any);
    vi.mocked(db.message.findMany).mockResolvedValue([]);
    vi.mocked(db.message.updateMany).mockResolvedValue({ count: 1 });
  });
  it('lists pins across history scoped to the owner', async () => {
    expect((await GET(request(), context)).status).toBe(200);
    expect(db.task.findFirst).toHaveBeenCalledWith({ where: { id: 't1', project: { userId: 'u1' } }, select: { id: true } });
    expect(db.message.findMany).toHaveBeenCalledWith({ where: { taskId: 't1', pinned: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  });
  for (const pinned of [true, false]) it(`persists pinned=${pinned} only for the given task`, async () => {
    expect((await PATCH(request({ messageId: 'm1', pinned }), context)).status).toBe(200);
    expect(db.message.updateMany).toHaveBeenCalledWith({ where: { id: 'm1', taskId: 't1' }, data: { pinned } });
  });
  it('rejects foreign tasks before reading or writing pins', async () => {
    vi.mocked(db.task.findFirst).mockResolvedValue(null);
    expect((await GET(request(), context)).status).toBe(404);
    expect((await PATCH(request({ messageId: 'm1', pinned: true }), context)).status).toBe(404);
    expect(db.message.findMany).not.toHaveBeenCalled();
    expect(db.message.updateMany).not.toHaveBeenCalled();
  });
  it('rejects foreign or missing messages', async () => {
    vi.mocked(db.message.updateMany).mockResolvedValue({ count: 0 });
    expect((await PATCH(request({ messageId: 'foreign', pinned: true }), context)).status).toBe(404);
  });
  it('requires a boolean and message id', async () => {
    for (const body of [{ messageId: 'm1', pinned: 'true' }, { pinned: true }, { messageId: '', pinned: false }]) {
      expect((await PATCH(request(body), context)).status).toBe(400);
    }
    expect(db.message.updateMany).not.toHaveBeenCalled();
  });
  it('requires authentication', async () => {
    vi.mocked(getActiveSubscriptionUser).mockResolvedValue(NextResponse.json({}, { status: 401 }));
    expect((await GET(request(), context)).status).toBe(401);
    expect(db.task.findFirst).not.toHaveBeenCalled();
  });
});
