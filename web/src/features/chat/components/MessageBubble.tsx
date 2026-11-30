'use client';

import Image from 'next/image';
import { PinIcon } from './PinnedMessages';
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Message } from '@/shared/types';
import { copyToClipboard } from '@/lib/clipboard';
import { MarkdownRenderer } from './MarkdownRenderer';
import { observeReplyTiming } from '../reply-latency';
import { toggleMessageSpeech, togglePauseMessageSpeech, useMessageSpeakerStore } from '../voice/message-speaker';
import { formatTurnUsage, placeMessageMeta, useMessageMetaStore, type MetaPlacement } from '../message-meta';

interface MessageBubbleProps {
  message: Message;
  onResend?: (content: string) => void;
  onSchedule?: (message: Message) => void;
  onTogglePin?: (message: Message) => void;
  pinned?: boolean;
  pinPending?: boolean;
}

const formatBytes = (value: number) => {
  if (!Number.isFinite(value) || value < 1024) {
    return `${Math.max(0, Math.round(value || 0))} B`;
  }
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(1)} KB`;
  }
  if (value < 1024 * 1024 * 1024) {
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
};

export const MessageBubble = memo(function MessageBubble({
  message,
  onResend,
  onSchedule,
  onTogglePin,
  pinned = false,
  pinPending = false,
}: MessageBubbleProps) {
  useLayoutEffect(() => {
    observeReplyTiming(message, 'committed');
  }, [message]);
  const isUser = message.role === 'user';
  const isActivity = message.role === 'sdk' && message.metadata?.synthetic === true && /^[\w-]+ session started\b/.test(message.content) && !message.attachments?.length;
  const [copyState, setCopyState] = useState<'idle' | 'copied'>('idle');
  const [isToolbarOpen, setIsToolbarOpen] = useState(false);
  const speakStatus = useMessageSpeakerStore((state) => (state.messageId === message.id ? state.status : 'idle'));
  const canSpeak = !isActivity && message.content.trim() !== '';
  // A tap shows the meta line on whichever side the placement rules pick; hover shows it too.
  const shownMeta = useMessageMetaStore((state) => state.shown[message.id]);
  const [hoverMeta, setHoverMeta] = useState<MetaPlacement>({ side: 'top', floating: false });
  const { side: metaSide, floating: metaFloating } = shownMeta ?? hoverMeta;
  // Attachment bytes are released from the Web server once the retention window
  // has elapsed, so an older message can reference a body that no longer exists.
  const [releasedAttachmentIds, setReleasedAttachmentIds] = useState<string[]>([]);
  const markAttachmentReleased = (attachmentId: string) => setReleasedAttachmentIds((current) => (
    current.includes(attachmentId) ? current : [...current, attachmentId]
  ));
  // Images surface a released body through `onError`; a file link has no such
  // signal, so probe it. Only an explicit 404 flips the chip — any other
  // outcome leaves the normal download untouched.
  const probeAttachment = async (attachmentId: string, downloadUrl: string) => {
    try {
      const response = await fetch(downloadUrl, { method: 'HEAD' });
      if (response.status === 404) markAttachmentReleased(attachmentId);
    } catch {
      // Offline or blocked probe: keep the link usable.
    }
  };
  const rootRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const lastTouchEndAtRef = useRef(0);

  const prefersTapTimestamp = () => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(hover: none), (pointer: coarse)').matches;
  };

  useEffect(() => () => useMessageMetaStore.getState().hide(message.id), [message.id]);

  const toggleMeta = () => {
    const store = useMessageMetaStore.getState();
    if (store.shown[message.id]) {
      store.hide(message.id);
    } else if (rootRef.current) {
      const { evict, ...placement } = placeMessageMeta(rootRef.current, message.id, store.shown);
      store.show(message.id, placement, evict);
    }
  };

  const formatTime = (dateStr?: string) => {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    return date.toLocaleString(undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const copyMessage = async () => {
    const copied = await copyToClipboard(message.content);
    if (copied) {
      setCopyState('copied');
      setIsToolbarOpen(false);
      window.setTimeout(() => setCopyState('idle'), 1500);
      return;
    }
    setCopyState('idle');
  };

  const resendMessage = () => {
    if (!message.content.trim()) {
      return;
    }
    onResend?.(message.content);
    setIsToolbarOpen(false);
  };

  const scheduleMessage = () => {
    if (!message.content.trim()) {
      return;
    }
    onSchedule?.(message);
    setIsToolbarOpen(false);
  };

  const closeToolbar = () => {
    setIsToolbarOpen(false);
  };

  useEffect(() => {
    if (!isToolbarOpen) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (rootRef.current?.contains(target) || toolbarRef.current?.contains(target))
      ) {
        return;
      }
      setIsToolbarOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsToolbarOpen(false);
      }
    };

    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isToolbarOpen]);

  const isInteractiveTarget = (target: EventTarget | null) => (
    target instanceof HTMLElement && Boolean(target.closest('a, button, audio, video, summary'))
  );

  const actionButtonClassName = 'inline-flex h-9 w-9 items-center justify-center rounded-xl text-ink transition-colors hover:bg-border/35 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent';
  // Each toolbar button gets a short single-word caption beneath it so the
  // action of every icon is legible at a glance.
  const actionLabelClassName = 'text-[10px] leading-none text-muted';
  const renderAction = (
    key: string,
    label: string,
    button: ReactNode,
  ) => (
    <div key={key} className="flex flex-col items-center gap-1">
      {button}
      <span className={actionLabelClassName}>{label}</span>
    </div>
  );

  const metaText = [formatTime(message.createdAt), ...formatTurnUsage(message.metadata)].filter(Boolean).join(' · ');
  // Sticky, so a bubble taller than the view still shows its line at the view's edge,
  // where it floats over the text as a pill.
  const metaLine = metaText ? (
    <div className={`pointer-events-none sticky z-20 h-0 ${metaSide === 'top' ? 'top-2' : 'bottom-2'}`}>
      <span
        data-message-meta={message.id}
        suppressHydrationWarning
        className={`absolute left-1.5 ${metaSide === 'top' ? '-top-2' : 'top-0'} flex items-center whitespace-nowrap bg-panel text-[10px] leading-none text-muted transition-opacity ${metaFloating ? 'h-4 rounded-full border border-border px-1.5 shadow-sm' : 'h-2 rounded-sm px-0.5'} ${shownMeta ? 'opacity-100' : 'opacity-0 group-hover/message:opacity-100'}`}
      >
        {metaText}
      </span>
    </div>
  ) : null;

  const toolbarActions = (
    <>
      {onTogglePin ? renderAction('pin', pinned ? 'Unpin' : 'Pin',
        <button type="button" aria-label={pinned ? 'Unpin message' : 'Pin message'} aria-pressed={pinned}
          disabled={pinPending || message.id.startsWith('temp-')} className={actionButtonClassName}
          onClick={() => { onTogglePin(message); setIsToolbarOpen(false); }}><PinIcon /></button>,
      ) : null}
      {onResend
        ? renderAction(
          'resend',
          'Resend',
          <button
            type="button"
            aria-label="Resend message"
            title="Resend message"
            disabled={!message.content.trim()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              resendMessage();
            }}
            className={actionButtonClassName}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 12a8 8 0 1 0 2.34-5.66" />
              <path d="M4 4v6h6" />
              <path d="M12 8v5l3 2" />
            </svg>
          </button>,
        )
        : null}
      {onSchedule
        ? renderAction(
          'schedule',
          'Schedule',
          <button
            type="button"
            data-testid="message-bubble-schedule-button"
            aria-label="Schedule message"
            title="Schedule message"
            disabled={!message.content.trim()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              scheduleMessage();
            }}
            className={actionButtonClassName}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v5l3 2" />
              <path d="M17.5 3.5l3 3" />
            </svg>
          </button>,
        )
        : null}
      {canSpeak
        ? renderAction(
          'speak',
          speakStatus === 'loading' ? 'Loading' : speakStatus === 'idle' ? 'Play' : 'Stop',
          <button
            type="button"
            data-testid="message-bubble-speak-button"
            data-speak-status={speakStatus}
            aria-label={speakStatus === 'idle' ? 'Read message aloud' : 'Stop reading aloud'}
            title={speakStatus === 'idle' ? 'Read message aloud' : 'Stop reading aloud'}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              toggleMessageSpeech(message.id, message.content);
            }}
            className={actionButtonClassName}
          >
            {speakStatus === 'idle' ? (
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M11 5 6 9H3v6h3l5 4V5z" />
                <path d="M15.5 8.5a5 5 0 0 1 0 7" />
                <path d="M18.5 5.5a9 9 0 0 1 0 13" />
              </svg>
            ) : speakStatus === 'loading' ? (
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 animate-spin" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <path d="M12 3a9 9 0 1 0 9 9" />
              </svg>
            ) : (
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-3.5" fill="currentColor">
                <rect x="5" y="5" width="14" height="14" rx="2" />
              </svg>
            )}
          </button>,
        )
        : null}
      {speakStatus === 'playing' || speakStatus === 'paused'
        ? renderAction(
          'pause',
          speakStatus === 'paused' ? 'Resume' : 'Pause',
          <button
            type="button"
            data-testid="message-bubble-pause-button"
            aria-label={speakStatus === 'paused' ? 'Resume reading aloud' : 'Pause reading aloud'}
            title={speakStatus === 'paused' ? 'Resume reading aloud' : 'Pause reading aloud'}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              togglePauseMessageSpeech();
            }}
            className={actionButtonClassName}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="currentColor">
              {speakStatus === 'paused'
                ? <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5z" />
                : <><rect x="6" y="4" width="4" height="16" rx="1" /><rect x="14" y="4" width="4" height="16" rx="1" /></>}
            </svg>
          </button>,
        )
        : null}
      {renderAction(
        'copy',
        copyState === 'copied' ? 'Copied' : 'Copy',
        <button
          type="button"
          aria-label={copyState === 'copied' ? 'Copied message' : 'Copy message'}
          title={copyState === 'copied' ? 'Copied message' : 'Copy message'}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void copyMessage();
          }}
          className={actionButtonClassName}
        >
          {copyState === 'copied' ? (
            <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          ) : (
            <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" />
              <rect x="2" y="2" width="13" height="13" rx="2" />
            </svg>
          )}
        </button>,
      )}
    </>
  );

  return (
    <div className="w-full">
      <div className="w-full">
        <div
          ref={rootRef}
          data-pinned={pinned || undefined}
          className="group/message relative overflow-visible pl-7"
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse' && !shownMeta && rootRef.current) {
              const { side, floating } = placeMessageMeta(rootRef.current, message.id, useMessageMetaStore.getState().shown);
              if (side !== hoverMeta.side || floating !== hoverMeta.floating) setHoverMeta({ side, floating });
            }
          }}
        >
          <span role="img" aria-label={isUser ? 'User' : 'Assistant'} className={`absolute left-0 top-1 flex size-5 items-center justify-center rounded ${isUser ? 'bg-border/60 text-muted' : 'bg-accent/10 text-accent'}`}>
            <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-3.5">
              {isUser ? <><circle cx="10" cy="6" r="3" /><path d="M4 17v-2a6 6 0 0 1 12 0v2" /></> : <><rect x="3" y="5" width="14" height="12" rx="3" /><path d="M10 2v3M6 10h2m4 0h2M7 14h6" /></>}
            </svg>
          </span>
          {pinned ? <span title="Pinned message" aria-label="Pinned message" className="absolute left-0 top-7 text-accent"><PinIcon className="size-3.5" /></span> : null}
          {metaSide === 'top' ? metaLine : null}
          <button type="button" aria-label="Message actions" onClick={() => setIsToolbarOpen(true)} className="absolute right-0 top-0 z-10 flex size-7 items-center justify-center rounded-md bg-panel text-muted opacity-70 hover:opacity-100 focus-visible:opacity-100 md:opacity-0 md:group-hover/message:opacity-100">⋯</button>
          <div
            className={`message-body w-full min-w-0 rounded-md border px-2 py-1 pr-7 ${isUser
                ? 'bg-[var(--surface-default)] border-transparent text-ink'
                : 'bg-transparent border-transparent text-ink'
              }`}
            role="button"
            tabIndex={0}
            aria-expanded={isToolbarOpen}
            onClick={(event) => {
              if (isInteractiveTarget(event.target)) {
                return;
              }
              if (prefersTapTimestamp()) {
                toggleMeta();
              }
            }}
            onDoubleClick={(event) => {
              if (isInteractiveTarget(event.target)) {
                return;
              }
              setIsToolbarOpen(true);
            }}
            onTouchEnd={(event) => {
              if (isInteractiveTarget(event.target)) {
                lastTouchEndAtRef.current = 0;
                return;
              }
              const now = Date.now();
              if (now - lastTouchEndAtRef.current <= 320) {
                lastTouchEndAtRef.current = 0;
                event.preventDefault();
                setIsToolbarOpen(true);
                return;
              }
              lastTouchEndAtRef.current = now;
            }}
            onKeyDown={(event) => {
              if (isInteractiveTarget(event.target)) return;
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setIsToolbarOpen(true);
              }
              if (event.key === 'Escape') {
                setIsToolbarOpen(false);
              }
            }}
          >
            {isActivity ? (
              <details className="text-xs text-muted">
                <summary className="cursor-pointer">Session activity</summary>
                <div className="mt-2 text-sm"><MarkdownRenderer content={message.content} /></div>
              </details>
            ) : isUser ? (
              <p className="whitespace-pre-wrap break-words text-ink">{message.content}</p>
            ) : (
              <div className="min-w-0">
                <MarkdownRenderer content={message.content} taskId={message.taskId} />
              </div>
            )}
            {message.attachments && message.attachments.length > 0 ? (
              <div className="mt-3 space-y-3">
                {message.attachments.map((attachment) => (
                  <div
                    key={attachment.id}
                    className="overflow-hidden rounded-xl border border-border bg-panel"
                  >
                    {attachment.kind === 'image' && !releasedAttachmentIds.includes(attachment.id) ? (
                      <a href={attachment.downloadUrl} target="_blank" rel="noreferrer" className="block">
                        <Image
                          src={attachment.downloadUrl}
                          alt={attachment.name}
                          width={1600}
                          height={900}
                          unoptimized
                          loader={({ src }) => src}
                          className="h-auto max-h-[28rem] w-full object-cover"
                          onError={() => markAttachmentReleased(attachment.id)}
                        />
                      </a>
                    ) : null}
                    {attachment.kind === 'image' && releasedAttachmentIds.includes(attachment.id) ? (
                      <div className="px-3 py-6 text-center text-xs text-muted">
                        Preview no longer available
                      </div>
                    ) : null}
                    {attachment.kind === 'video' ? (
                      <video
                        controls
                        preload="metadata"
                        aria-label={`Video attachment ${attachment.name}`}
                        className="max-h-[28rem] w-full bg-gray-950"
                        src={attachment.downloadUrl}
                      >
                        <track kind="captions" />
                      </video>
                    ) : null}
                    {attachment.kind === 'audio' ? (
                      <div className="p-3">
                        <audio
                          controls
                          aria-label={`Audio attachment ${attachment.name}`}
                          className="w-full"
                          src={attachment.downloadUrl}
                        >
                          <track kind="captions" />
                        </audio>
                      </div>
                    ) : null}
                    {attachment.kind === 'file' ? (
                      <a
                        href={attachment.downloadUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between gap-3 p-3 text-sm"
                        onClick={(event) => {
                          if (releasedAttachmentIds.includes(attachment.id)) {
                            event.preventDefault();
                            return;
                          }
                          void probeAttachment(attachment.id, attachment.downloadUrl);
                        }}
                      >
                        <span className="text-ink">{attachment.name}</span>
                        <span className="text-muted">
                          {releasedAttachmentIds.includes(attachment.id)
                            ? 'No longer available'
                            : formatBytes(attachment.sizeBytes)}
                        </span>
                      </a>
                    ) : null}
                    {attachment.kind !== 'file' ? (
                      <div className="flex items-center justify-between gap-3 px-3 py-2 text-xs text-muted">
                        <span className="truncate">{attachment.name}</span>
                        <span>{formatBytes(attachment.sizeBytes)}</span>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
          {metaSide === 'bottom' ? metaLine : null}
        </div>
      </div>

      {isToolbarOpen ? (
        <div role="dialog" aria-modal="true" aria-label="Message actions" className="fixed inset-0 z-50">
          <button
            type="button"
            className="absolute inset-0 bg-black/20"
            aria-label="Close message actions"
            onClick={closeToolbar}
          />
          <div
            ref={toolbarRef}
            className="absolute inset-x-0 bottom-0 rounded-t-3xl border border-border bg-[var(--surface-panel)] p-4 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mx-auto mb-4 h-1.5 w-12 rounded-full bg-border" />
            <div className="flex flex-wrap items-start justify-center gap-3">
              {toolbarActions}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
});
