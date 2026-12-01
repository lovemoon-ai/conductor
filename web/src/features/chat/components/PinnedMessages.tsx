'use client';

import { useEffect, useRef, useState } from 'react';
import type { Message } from '@/shared/types';

export function PinIcon({ className = 'size-4' }: { className?: string }) {
  return <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="m16 3 5 5-4 1-4 4v4l-3-3-6 6 6-6-3-3h4l4-4z" /></svg>;
}

type Props = {
  pins: Message[]; loading: boolean; error: string | null;
  onRefresh: () => void; onJump: (id: string) => void;
};

export function PinnedMessages(props: Props) {
  if (props.pins.length === 0) return null;
  return <PinnedMessagesMenu {...props} />;
}

function PinnedMessagesMenu({ pins, loading, error, onRefresh, onJump }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  return <div ref={root} className="relative">
    <button ref={trigger} type="button" aria-label={`Pinned messages (${pins.length})`} aria-expanded={open}
      title="Pinned messages" className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-muted hover:bg-border/35 hover:text-ink"
      onClick={() => { setOpen(!open); if (!open) onRefresh(); }}>
      <PinIcon />{pins.length > 0 ? <span className="text-xs">{pins.length}</span> : null}
    </button>
    {open ? <div role="region" aria-label="Pinned messages" className="absolute right-0 top-full z-50 mt-2 max-h-80 w-80 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-border bg-panel p-2 text-sm shadow-lg">
      <p className="px-2 py-1 font-medium text-ink">Pinned messages</p>
      {error ? <p role="alert" className="p-2 text-muted">{error} <button type="button" className="underline" onClick={onRefresh}>Retry</button></p>
        : loading ? <p className="p-2 text-muted">Loading…</p>
        : pins.length === 0 ? <p className="p-2 text-muted">No pinned messages. Use Pin in a message’s action menu to save it here.</p>
        : pins.map((message) => <button key={message.id} type="button" className="block w-full rounded-lg p-2 text-left hover:bg-border/35"
          onClick={() => { onJump(message.id); setOpen(false); }}>
          <span className="mb-1 block text-xs text-muted">{message.role === 'user' ? 'You' : 'AI'}{message.createdAt ? ` · ${new Date(message.createdAt).toLocaleString()}` : ''}</span>
          <span className="line-clamp-3 whitespace-pre-wrap break-words text-ink">{message.content || message.attachments?.map((file) => file.name).join(', ') || 'Attachment'}</span>
        </button>)}
    </div> : null}
  </div>;
}
