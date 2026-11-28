import { useCallback, useEffect, useRef, useState } from 'react';
import { getApiClient } from '@/shared/api/client';
import type { Message } from '@/shared/types';

export function useMessagePins(taskId: string) {
  const [pins, setPins] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const revision = useRef(0);
  const path = `/tasks/${encodeURIComponent(taskId)}/pins`;
  const refresh = useCallback(async () => {
    if (busy.current) return;
    const requestRevision = ++revision.current;
    setLoading(true);
    setError(null);
    try {
      const messages = await getApiClient().get<Message[]>(path);
      if (revision.current === requestRevision) setPins(messages);
    } catch {
      if (revision.current === requestRevision) setError('Failed to load pinned messages. Try again.');
    } finally {
      if (revision.current === requestRevision) setLoading(false);
    }
  }, [path]);
  useEffect(() => { void refresh(); return () => { revision.current += 1; }; }, [refresh]);
  const toggle = useCallback(async (message: Message) => {
    if (busy.current || loading) return;
    busy.current = true;
    setPending(true);
    setError(null);
    const pinned = !pins.some((pin) => pin.id === message.id);
    try {
      await getApiClient().patch(path, { messageId: message.id, pinned });
      setPins((current) => pinned ? [...current, message] : current.filter((pin) => pin.id !== message.id));
    } catch { setError('Failed to save pin. Try again.'); }
    finally { busy.current = false; setPending(false); }
  }, [loading, path, pins]);
  return { pins, loading, pending, error, refresh, toggle };
}
