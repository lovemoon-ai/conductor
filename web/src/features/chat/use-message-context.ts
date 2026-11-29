import { useCallback, useEffect, useRef, useState } from 'react';
import { getApiClient } from '@/shared/api/client';
import type { Message } from '@/shared/types';

export interface MessageContext {
  messages: Message[];
  pagination: {
    has_more_before: boolean;
    has_more_after: boolean;
    oldest_message_id: string;
    newest_message_id: string;
  };
}

/** History browsing stays separate from the live tail and its pagination cursor. */
export function useMessageContext(taskId: string) {
  const [window, setWindow] = useState<MessageContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);
  const busy = useRef(false);
  const path = `/tasks/${encodeURIComponent(taskId)}/messages`;
  const cancel = useCallback(() => {
    revision.current += 1;
    busy.current = false;
    setLoading(false);
    setError(null);
  }, []);
  const close = useCallback(() => { cancel(); setWindow(null); }, [cancel]);
  useEffect(() => () => { revision.current += 1; }, [taskId]);
  const request = useCallback(async (cursor: string, id: string, append = false) => {
    const version = ++revision.current;
    busy.current = true;
    setLoading(true);
    setError(null);
    try {
      const query = new URLSearchParams({ pagination: '1', limit: '50', [cursor]: id });
      const page = await getApiClient().get<MessageContext>(`${path}?${query}`);
      if (revision.current !== version) return false;
      setWindow((current) => {
        if (!append || !current) return page;
        const older = cursor === 'before_id';
        const merged = older ? [...page.messages, ...current.messages] : [...current.messages, ...page.messages];
        return {
          messages: [...new Map(merged.map((message) => [message.id, message])).values()],
          pagination: older ? { ...current.pagination, has_more_before: page.pagination.has_more_before, oldest_message_id: page.pagination.oldest_message_id ?? current.pagination.oldest_message_id }
            : { ...current.pagination, has_more_after: page.pagination.has_more_after, newest_message_id: page.pagination.newest_message_id ?? current.pagination.newest_message_id },
        };
      });
      return true;
    } catch {
      if (revision.current === version) setError('Failed to load this message. Please try again.');
      return false;
    } finally {
      if (revision.current === version) { busy.current = false; setLoading(false); }
    }
  }, [path]);
  const open = useCallback((id: string) => request('around_id', id), [request]);
  const older = useCallback(async () => {
    if (!window?.pagination.has_more_before || busy.current) return;
    await request('before_id', window.pagination.oldest_message_id, true);
  }, [window, request]);
  const newer = useCallback(async () => {
    if (!window?.pagination.has_more_after || busy.current) return;
    await request('after_id', window.pagination.newest_message_id, true);
  }, [window, request]);
  return { window, loading, error, open, close, cancel, older, newer };
}
