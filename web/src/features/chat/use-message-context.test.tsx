import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useMessageContext, type MessageContext } from './use-message-context';
const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/shared/api/client', () => ({ getApiClient: () => api }));
const page = (ids: string[], before = true, after = true): MessageContext => ({
  messages: ids.map((id) => ({ id, taskId: 't1', role: 'sdk', content: id })),
  pagination: { has_more_before: before, has_more_after: after, oldest_message_id: ids[0], newest_message_id: ids[ids.length - 1] },
});
describe('bounded history browsing', () => {
  beforeEach(() => api.get.mockReset());
  it('loads a context with one request without touching the live tail', async () => {
    api.get.mockResolvedValue(page(['m4999', 'm5000', 'm5001']));
    const { result } = renderHook(() => useMessageContext('t1'));
    await act(() => result.current.open('m5000'));
    expect(api.get).toHaveBeenCalledExactlyOnceWith('/tasks/t1/messages?pagination=1&limit=50&around_id=m5000');
    expect(result.current.window?.messages.map((message) => message.id)).toEqual(['m4999', 'm5000', 'm5001']);
  });
  it('pages both directions preserving the opposite cursor and removing duplicates', async () => {
    api.get.mockResolvedValueOnce(page(['m2', 'm3'])).mockResolvedValueOnce(page(['m1', 'm2'], false)).mockResolvedValueOnce(page(['m3', 'm4'], true, false));
    const { result } = renderHook(() => useMessageContext('t1'));
    await act(() => result.current.open('m2'));
    await act(() => result.current.older());
    expect(api.get).toHaveBeenLastCalledWith('/tasks/t1/messages?pagination=1&limit=50&before_id=m2');
    expect(result.current.window?.pagination).toEqual({ has_more_before: false, has_more_after: true, oldest_message_id: 'm1', newest_message_id: 'm3' });
    await act(() => result.current.newer());
    expect(api.get).toHaveBeenLastCalledWith('/tasks/t1/messages?pagination=1&limit=50&after_id=m3');
    expect(result.current.window?.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(result.current.window?.pagination.has_more_after).toBe(false);
  });
  it('ignores an earlier jump that resolves after a newer one', async () => {
    let resolveFirst!: (value: MessageContext) => void;
    api.get.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; })).mockResolvedValueOnce(page(['b']));
    const { result } = renderHook(() => useMessageContext('t1'));
    let first!: Promise<boolean>;
    act(() => { first = result.current.open('a'); });
    await act(() => result.current.open('b'));
    await act(async () => { resolveFirst(page(['a'])); await first; });
    expect(result.current.window?.messages[0].id).toBe('b');
  });
  it('does not reopen history after returning to the latest messages', async () => {
    let resolve!: (value: MessageContext) => void;
    api.get.mockReturnValue(new Promise((done) => { resolve = done; }));
    const { result } = renderHook(() => useMessageContext('t1'));
    let pending!: Promise<boolean>;
    act(() => { pending = result.current.open('a'); });
    act(() => result.current.close());
    await act(async () => { resolve(page(['a'])); await pending; });
    expect(result.current.window).toBeNull();
    expect(result.current.loading).toBe(false);
  });
  it('keeps the current context on paging errors and permits retry', async () => {
    api.get.mockResolvedValueOnce(page(['m2'])).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(page(['m1'], false));
    const { result } = renderHook(() => useMessageContext('t1'));
    await act(() => result.current.open('m2'));
    await act(() => result.current.older());
    expect(result.current.error).toContain('Failed to load');
    expect(result.current.window?.messages[0].id).toBe('m2');
    await act(() => result.current.older());
    expect(result.current.window?.messages[0].id).toBe('m1');
    expect(result.current.error).toBeNull();
  });
});
