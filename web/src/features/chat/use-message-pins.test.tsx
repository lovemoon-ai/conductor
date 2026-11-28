import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useMessagePins } from './use-message-pins';
import type { Message } from '@/shared/types';
const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
vi.mock('@/shared/api/client', () => ({ getApiClient: () => api }));
const message = { id: 'm1', taskId: 't1', role: 'sdk', content: 'saved' } as Message;
describe('persistent message pins', () => {
  beforeEach(() => { api.get.mockReset().mockResolvedValue([]); api.patch.mockReset().mockResolvedValue({}); });
  it('loads saved pins when reopening a conversation', async () => {
    api.get.mockResolvedValue([message]);
    const { result } = renderHook(() => useMessagePins('t1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(api.get).toHaveBeenCalledWith('/tasks/t1/pins');
    expect(result.current.pins).toEqual([message]);
  });
  it('saves and removes a pin through the same API', async () => {
    const { result } = renderHook(() => useMessagePins('t1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(() => result.current.toggle(message));
    expect(api.patch).toHaveBeenLastCalledWith('/tasks/t1/pins', { messageId: 'm1', pinned: true });
    expect(result.current.pins).toEqual([message]);
    await act(() => result.current.toggle(message));
    expect(api.patch).toHaveBeenLastCalledWith('/tasks/t1/pins', { messageId: 'm1', pinned: false });
    expect(result.current.pins).toEqual([]);
  });
  it('keeps the bookmark if an unpin fails and permits retry', async () => {
    api.get.mockResolvedValue([message]); api.patch.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useMessagePins('t1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(() => result.current.toggle(message));
    expect(result.current.pins).toEqual([message]);
    expect(result.current.error).toContain('Failed to save');
    await act(() => result.current.toggle(message));
    expect(result.current.error).toBeNull();
    expect(result.current.pins).toEqual([]);
  });
});
