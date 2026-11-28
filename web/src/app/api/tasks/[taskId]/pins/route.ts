import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getActiveSubscriptionUser } from '@/lib/auth/middleware';
import { db } from '@/lib/db';
import { buildMessageResponse } from '@/shared/utils/message-attachments';

const pinInput = z.object({ messageId: z.string().trim().min(1), pinned: z.boolean() });
type Context = { params: Promise<{ taskId: string }> };

async function authorize(request: NextRequest, context: Context) {
  const user = await getActiveSubscriptionUser(request);
  if (user instanceof Response) return user;
  const { taskId } = await context.params;
  const task = await db.task.findFirst({
    where: { id: taskId, project: { userId: user.id } }, select: { id: true },
  });
  return task ? taskId : NextResponse.json({ error: 'Not found' }, { status: 404 });
}

export async function GET(request: NextRequest, context: Context) {
  const taskId = await authorize(request, context);
  if (taskId instanceof Response) return taskId;
  const messages = await db.message.findMany({
    where: { taskId, pinned: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return NextResponse.json(messages.map(buildMessageResponse));
}

export async function PATCH(request: NextRequest, context: Context) {
  const taskId = await authorize(request, context);
  if (taskId instanceof Response) return taskId;
  const input = pinInput.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: 'Invalid pin input' }, { status: 400 });
  const { messageId, pinned } = input.data;
  const result = await db.message.updateMany({ where: { id: messageId, taskId }, data: { pinned } });
  if (!result.count) return NextResponse.json({ error: 'Message not found' }, { status: 404 });
  return NextResponse.json({ messageId, pinned });
}
