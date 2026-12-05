'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Message } from '@/shared/types';
import { resolveAppWebSocketUrl } from '@/features/realtime';
import { acquireMediaControls } from './media-controls';
import { MIC_SAMPLE_RATE, startMicCapture, type MicCapture } from './mic-capture';
import { onMessageSpeechStart, stopMessageSpeech } from './message-speaker';
import { PcmStreamPlayer } from './pcm-player';
import { isSpeakableReply, splitForSpeech, toSpeakableText } from './speakable-text';
import { TtsPrefetch } from './tts-prefetch';

/**
 * Tap-to-talk voice conversation for a task chat:
 * tap → record (Doubao streaming ASR, live text) → tap → send →
 * read each AI reply aloud (Doubao TTS) → idle until the next tap.
 * The end of a message is always the user's tap; pauses never send.
 * (Doubao still flags pauses as `endpoint`; hands-free clients such as
 * glasses can use that later.)
 * A Bluetooth / car play-pause key works like the mic button, except that
 * while a reply is spoken it pauses / continues it (a double press stops it
 * and records), and while the AI is working it answers "思考中". Key users
 * cannot see the screen, so the key beeps on start / send and speaks what it
 * could not do.
 */
export type VoicePhase = 'off' | 'starting' | 'recording' | 'recognizing' | 'waiting' | 'speaking' | 'idle';

const TTS_SAMPLE_RATE = 24_000;
const MAX_RECORDING_CHUNKS = 3_000; // 100 ms chunks: 5 minutes
const RECOGNIZE_TIMEOUT_MS = 15_000;
const TURN_START_TIMEOUT_MS = 30_000;
/** Replies synthesized ahead of playback (beyond the one playing). */
const PREFETCH_AHEAD = 2;
const THINKING_TEXT = '思考中';
const SEND_BLOCKED_TEXT = '当前不能发送';
const MIC_NOT_READY_TEXT = '麦克风未就绪';
/** A screen-off phone can hold the mic back; a key press must not wait forever. */
const KEY_MIC_START_TIMEOUT_MS = 8_000;
/** Two key presses this close while a reply is spoken: interrupt it and record. */
const DOUBLE_PRESS_MS = 500;

/** Short sine beep as 16-bit LE PCM at the TTS sample rate, faded to avoid clicks. */
const beep = (hz: number, ms = 120) => {
  const samples = Math.round((TTS_SAMPLE_RATE * ms) / 1000);
  const fade = TTS_SAMPLE_RATE / 100; // 10 ms
  const view = new DataView(new ArrayBuffer(samples * 2));
  for (let i = 0; i < samples; i += 1) {
    const gain = 0.3 * Math.min(1, i / fade, (samples - i) / fade);
    view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * hz * i) / TTS_SAMPLE_RATE) * gain * 32767), true);
  }
  return new Uint8Array(view.buffer);
};

type TtsPrefetchItem = { text: string; stream: TtsPrefetch | null };

type Recording = {
  ws: WebSocket;
  pending: ArrayBuffer[];
  open: boolean;
  chunks: number;
  finishing: boolean;
  /** Stopped with ✕: put the transcript into the composer instead of sending it. */
  edit: boolean;
  done: boolean;
  mic: MicCapture | null;
};

const speechSocketUrl = (userToken: string) => {
  const url = new URL(resolveAppWebSocketUrl(userToken));
  url.pathname = url.pathname.replace(/\/ws\/app$/, '/ws/speech');
  return url.toString();
};

export function useVoiceConversation(args: {
  taskId: string;
  messages: Message[];
  replyInProgress: boolean;
  userToken: string | null | undefined;
  /** Resolve `false` when the message was not sent (task not ready, etc.): voice mode then turns off. */
  onSend: (text: string) => Promise<boolean | void> | boolean | void;
  /** Recognition failed part-way: put what was heard into the composer so it is not lost. */
  onKeepText?: (text: string) => void;
  /** ✕ while recording: put the transcript into the composer to edit (defaults to `onKeepText`). */
  onEditText?: (text: string) => void;
  /** Sending is blocked (task stopped, restarting…): the media key must not start a recording. */
  sendBlocked?: boolean;
}) {
  const { taskId, messages, replyInProgress, userToken } = args;
  const [phase, setPhaseState] = useState<VoicePhase>('off');
  const [partial, setPartial] = useState('');
  const [error, setError] = useState('');
  const [recordingSince, setRecordingSince] = useState<number | null>(null);

  const phaseRef = useRef<VoicePhase>('off');
  const partialRef = useRef('');
  partialRef.current = partial;
  const playerRef = useRef<PcmStreamPlayer | null>(null);
  const recRef = useRef<Recording | null>(null);
  const seenRef = useRef(new Set<string>());
  // Replies waiting to be spoken; the first PREFETCH_AHEAD are already synthesizing.
  const speakQueueRef = useRef<TtsPrefetchItem[]>([]);
  const drainingRef = useRef(false);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const turnStartedRef = useRef(false);
  const mutedRef = useRef(false);
  const turnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Reply playback paused with the media key. */
  const pausedRef = useRef(false);
  const sayingRef = useRef(false);
  const releaseMediaKeysRef = useRef<() => void>(() => {});
  const mediaKeyRef = useRef<() => void>(() => {});
  /** When the media key last paused a reply: a press soon after is a double press. */
  const keyPausedAtRef = useRef(0);
  /** The next recording was started by the media key: keep the key working while it records. */
  const keyStartRef = useRef(false);
  const messagesRef = useRef(messages);
  const replyInProgressRef = useRef(replyInProgress);
  const sendBlockedRef = useRef(Boolean(args.sendBlocked));
  sendBlockedRef.current = Boolean(args.sendBlocked);
  const onSendRef = useRef(args.onSend);
  const onKeepTextRef = useRef(args.onKeepText);
  const onEditTextRef = useRef(args.onEditText ?? args.onKeepText);
  const stopRef = useRef<() => void>(() => {});
  // Mic level goes straight to subscribers (the level meter), not React state,
  // so 10 updates a second do not re-render the whole chat view.
  const levelListenersRef = useRef(new Set<(level: number) => void>());
  const emitLevel = useCallback((level: number) => {
    for (const listener of levelListenersRef.current) listener(level);
  }, []);
  messagesRef.current = messages;
  replyInProgressRef.current = replyInProgress;
  onSendRef.current = args.onSend;
  onKeepTextRef.current = args.onKeepText;
  onEditTextRef.current = args.onEditText ?? args.onKeepText;

  const setPhase = useCallback((next: VoicePhase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const clearTurnTimer = () => {
    if (turnTimerRef.current) clearTimeout(turnTimerRef.current);
    turnTimerRef.current = null;
  };

  /** Playback that is ending or interrupted must not leave the next reply silent. */
  const unpause = useCallback(() => {
    if (!pausedRef.current) return;
    pausedRef.current = false;
    void playerRef.current?.unlock().catch(() => {});
  }, []);

  const closeRecording = useCallback(() => {
    const rec = recRef.current;
    recRef.current = null;
    if (!rec) return;
    rec.done = true;
    rec.mic?.stop();
    rec.mic = null;
    if (rec.ws.readyState <= WebSocket.OPEN) rec.ws.close();
    setRecordingSince(null);
    emitLevel(0);
  }, [emitLevel]);

  /** Recording failed or was discarded: back to "tap to talk". */
  const toIdle = useCallback((message = '') => {
    closeRecording();
    if (message) setError(message);
    setPhase('idle');
  }, [closeRecording, setPhase]);

  /**
   * Recognition never finished (timeout, dropped connection, server error):
   * never lose or send a cut-off message — put what was heard into the
   * composer so the user can finish or fix it.
   */
  const keepHeard = useCallback((reason: string, heardText?: string) => {
    const heard = (heardText || partialRef.current).trim();
    setPartial('');
    if (heard && onKeepTextRef.current) {
      onKeepTextRef.current(heard);
      toIdle(`${reason} — what was heard is in the input box`);
    } else {
      toIdle(reason);
    }
  }, [toIdle]);

  /** Once the turn is over and everything has been read aloud, wait for the next tap. */
  const maybeFinishTurn = useCallback(() => {
    const current = phaseRef.current;
    if (current !== 'waiting' && current !== 'speaking') return;
    const player = playerRef.current;
    const quiet = speakQueueRef.current.length === 0 && !drainingRef.current && (!player || player.idle);
    if (!quiet) return;
    unpause();
    if (turnStartedRef.current && !replyInProgressRef.current) {
      clearTurnTimer();
      setPhase('idle');
    } else if (current === 'speaking') {
      setPhase('waiting');
    }
  }, [setPhase, unpause]);

  const prefetchQueue = useCallback(() => {
    const queue = speakQueueRef.current;
    for (let i = 0; i < Math.min(queue.length, PREFETCH_AHEAD); i += 1) {
      queue[i].stream ??= new TtsPrefetch(queue[i].text);
    }
  }, []);

  const clearSpeakQueue = useCallback(() => {
    for (const item of speakQueueRef.current) item.stream?.abort();
    speakQueueRef.current = [];
    ttsAbortRef.current?.abort();
  }, []);

  const speak = useCallback(async (item: TtsPrefetchItem) => {
    const stream = item.stream ?? new TtsPrefetch(item.text);
    ttsAbortRef.current = stream.controller;
    for await (const chunk of stream.read()) {
      if (phaseRef.current === 'off' || stream.controller.signal.aborted) break;
      playerRef.current?.push(chunk);
    }
  }, []);

  const drainSpeakQueue = useCallback(async () => {
    if (drainingRef.current) return;
    drainingRef.current = true;
    try {
      // Never talk over the user: replies arriving while recording wait until it is sent.
      while (speakQueueRef.current.length > 0 && (phaseRef.current === 'waiting' || phaseRef.current === 'speaking')) {
        const item = speakQueueRef.current.shift()!;
        item.stream ??= new TtsPrefetch(item.text);
        prefetchQueue(); // synthesize the next reply while this one plays
        setPhase('speaking');
        stopMessageSpeech(); // a message read aloud from its menu would talk over the reply
        try {
          await speak(item);
        } catch (err) {
          if ((err as Error)?.name !== 'AbortError') setError((err as Error).message);
        }
      }
    } finally {
      drainingRef.current = false;
      maybeFinishTurn();
    }
  }, [maybeFinishTurn, prefetchQueue, setPhase, speak]);

  const handleTranscript = useCallback(async (rec: Recording, text: string) => {
    if (recRef.current !== rec) return;
    closeRecording();
    if (phaseRef.current === 'off') return;
    if (rec.edit) {
      // ✕: hand the text to the composer to edit; the mic or send button continues from there.
      setPartial('');
      if (text.trim()) onEditTextRef.current?.(text.trim());
      setPhase('idle');
      return;
    }
    if (!text.trim()) {
      toIdle("Didn't catch anything — tap the mic and try again");
      return;
    }
    setPartial(text);
    setPhase('waiting');
    turnStartedRef.current = false;
    mutedRef.current = false;
    clearTurnTimer();
    turnTimerRef.current = setTimeout(() => {
      if (phaseRef.current === 'waiting' && !turnStartedRef.current) setPhase('idle');
    }, TURN_START_TIMEOUT_MS);
    try {
      const sent = await onSendRef.current(text.trim());
      if (sent === false) {
        // Blocked before reaching the server (stopped task, restart in
        // progress…). ChatView already shows why; waiting for a reply that
        // will never come would leave voice mode stuck.
        stopRef.current();
        setError('Not sent — the text is back in the input box');
        return;
      }
    } catch (err) {
      clearTurnTimer();
      toIdle(err instanceof Error ? err.message : 'Failed to send the message');
      return;
    }
    void drainSpeakQueue();
  }, [closeRecording, drainSpeakQueue, setPhase, toIdle]);

  /**
   * Second tap: stop the mic and ask for the final transcript, then send it —
   * or, with `edit` (✕), put it into the composer so it can be corrected first.
   */
  const finishRecording = useCallback((options?: { edit?: boolean }) => {
    const rec = recRef.current;
    if (!rec || rec.finishing) return;
    rec.finishing = true;
    rec.edit = Boolean(options?.edit);
    rec.mic?.stop();
    rec.mic = null;
    emitLevel(0);
    setPhase('recognizing');
    if (rec.open) rec.ws.send(JSON.stringify({ type: 'finish' }));
    setTimeout(() => {
      if (recRef.current === rec) keepHeard('Speech recognition timed out');
    }, RECOGNIZE_TIMEOUT_MS);
  }, [emitLevel, keepHeard, setPhase]);

  const startRecording = useCallback(async () => {
    if (!userToken) {
      setError('Sign in again to use voice mode');
      return;
    }
    closeRecording();
    const fromKey = keyStartRef.current;
    keyStartRef.current = false;
    setError('');
    setPartial('');
    setPhase('starting');
    const ws = new WebSocket(speechSocketUrl(userToken));
    ws.binaryType = 'arraybuffer';
    const rec: Recording = { ws, pending: [], open: false, chunks: 0, finishing: false, edit: false, done: false, mic: null };
    recRef.current = rec;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'start', payload: { sample_rate: MIC_SAMPLE_RATE, tts_prewarm: true } }));
      rec.open = true;
      for (const chunk of rec.pending.splice(0)) ws.send(chunk);
      if (rec.finishing) ws.send(JSON.stringify({ type: 'finish' }));
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string' || recRef.current !== rec) return;
      let envelope: { type?: string; payload?: { text?: string; message?: string; detail?: string } };
      try {
        envelope = JSON.parse(event.data);
      } catch {
        return;
      }
      const payload = envelope.payload ?? {};
      // `partial.endpoint` (a pause) is deliberately ignored: only the tap ends the message.
      if (envelope.type === 'partial' && typeof payload.text === 'string') setPartial(payload.text);
      else if (envelope.type === 'result') void handleTranscript(rec, payload.text ?? '');
      else if (envelope.type === 'error') {
        const heard = (payload.text || partialRef.current).trim();
        if (heard) keepHeard('Speech recognition failed', heard);
        else toIdle(payload.detail || payload.message || 'Speech recognition failed');
      }
    };
    ws.onclose = () => {
      if (recRef.current === rec && !rec.done) keepHeard('Speech connection closed');
    };

    let mic: MicCapture;
    try {
      // Opened per message and closed on send, so the mic is off while replies play.
      mic = await startMicCapture((pcm, rms) => {
        if (recRef.current !== rec || rec.finishing) return;
        emitLevel(Math.min(1, Math.sqrt(rms / 0.3)));
        if (rec.open) rec.ws.send(pcm);
        else rec.pending.push(pcm);
        rec.chunks += 1;
        if (rec.chunks >= MAX_RECORDING_CHUNKS) finishRecording();
      }, { avoidBluetooth: fromKey });
    } catch (err) {
      if (recRef.current === rec) toIdle(err instanceof Error ? err.message : 'Microphone unavailable');
      return;
    }
    if (recRef.current !== rec || rec.finishing) {
      mic.stop();
      return;
    }
    rec.mic = mic;
    setRecordingSince(Date.now());
    setPhase('recording');
  }, [closeRecording, emitLevel, finishRecording, handleTranscript, keepHeard, setPhase, toIdle, userToken]);

  const stop = useCallback(() => {
    clearTurnTimer();
    closeRecording();
    clearSpeakQueue();
    playerRef.current?.close();
    playerRef.current = null;
    pausedRef.current = false;
    releaseMediaKeysRef.current();
    releaseMediaKeysRef.current = () => {};
    setPartial('');
    setPhase('off');
  }, [clearSpeakQueue, closeRecording, setPhase]);
  stopRef.current = stop;

  /**
   * ✕ while recording: stop without sending. What was said goes into the input
   * box to edit (tap the mic again to keep talking); nothing heard yet → just stop.
   */
  const cancel = useCallback(() => {
    const rec = recRef.current;
    if (!rec || phaseRef.current === 'recognizing') return;
    if (partialRef.current.trim()) {
      finishRecording({ edit: true });
      return;
    }
    if (rec.open) rec.ws.send(JSON.stringify({ type: 'cancel' }));
    setPartial('');
    toIdle();
  }, [finishRecording, toIdle]);

  const subscribeLevel = useCallback((listener: (level: number) => void) => {
    levelListenersRef.current.add(listener);
    return () => {
      levelListenersRef.current.delete(listener);
    };
  }, []);

  /**
   * Mic button: off → enter voice mode and record; recording → send;
   * speaking → interrupt and record; idle/waiting → record.
   */
  const toggle = useCallback(() => {
    const current = phaseRef.current;
    if (current === 'starting' || current === 'recognizing') return;
    if (current === 'recording') {
      finishRecording();
      return;
    }
    if (current === 'off') {
      if (!userToken) {
        setError('Sign in again to use voice mode');
        return;
      }
      // Created inside the click so browsers allow playback later.
      const player = new PcmStreamPlayer(TTS_SAMPLE_RATE);
      void player.unlock().catch(() => {});
      player.onIdle = () => maybeFinishTurn();
      playerRef.current = player;
      seenRef.current = new Set(messagesRef.current.map((message) => message.id));
      clearSpeakQueue();
      turnStartedRef.current = false;
      mutedRef.current = false;
      releaseMediaKeysRef.current = acquireMediaControls({
        title: 'Voice conversation',
        press: () => mediaKeyRef.current(),
        interrupted: () => {
          if (phaseRef.current === 'speaking' && !pausedRef.current) mediaKeyRef.current();
        },
      });
    } else if (current === 'speaking') {
      mutedRef.current = true; // skip the rest of this turn's replies
      clearSpeakQueue();
      playerRef.current?.stop();
      unpause();
    }
    clearTurnTimer();
    stopMessageSpeech(); // a message being read aloud from its menu would talk over the mic
    void startRecording();
  }, [clearSpeakQueue, finishRecording, maybeFinishTurn, startRecording, unpause, userToken]);

  /** Spoken status for media-key users, unless something is already playing. */
  const sayAloud = async (text: string) => {
    const player = playerRef.current;
    const phase = phaseRef.current;
    if (!player || !player.idle || sayingRef.current || drainingRef.current) return;
    sayingRef.current = true;
    const stream = new TtsPrefetch(text);
    try {
      for await (const chunk of stream.read()) {
        // Something moved on meanwhile (a reply owns the player now, a recording started…).
        if (phaseRef.current !== phase || drainingRef.current || playerRef.current !== player) {
          stream.abort();
          break;
        }
        player.push(chunk);
      }
    } catch {
      // Best effort: the key press is only a status check.
    } finally {
      sayingRef.current = false;
    }
  };

  const recordFromKey = () => {
    if (sendBlockedRef.current) {
      void sayAloud(SEND_BLOCKED_TEXT);
      return;
    }
    keyStartRef.current = true;
    toggle();
    playerRef.current?.push(beep(880)); // after toggle: an interrupted reply's stop would cut it
    const rec = recRef.current;
    setTimeout(() => {
      if (rec && recRef.current === rec && phaseRef.current === 'starting') {
        toIdle('Microphone did not start');
        void sayAloud(MIC_NOT_READY_TEXT);
      }
    }, KEY_MIC_START_TIMEOUT_MS);
  };

  mediaKeyRef.current = () => {
    const player = playerRef.current;
    switch (phaseRef.current) {
      case 'idle':
        recordFromKey();
        return;
      case 'recording':
        toggle();
        player?.push(beep(660));
        return;
      case 'speaking':
        if (!player) return;
        if (pausedRef.current && Date.now() - keyPausedAtRef.current < DOUBLE_PRESS_MS) {
          recordFromKey();
          return;
        }
        if (!pausedRef.current) {
          pausedRef.current = true;
          keyPausedAtRef.current = Date.now();
          player.pause();
          return;
        }
        pausedRef.current = false;
        // Media keys are not user gestures; the browser may refuse to resume.
        player.unlock().catch((err: unknown) => {
          if (playerRef.current !== player || pausedRef.current) return;
          pausedRef.current = true;
          setError(err instanceof Error ? err.message : 'Could not resume playback');
        });
        return;
      case 'waiting':
        void sayAloud(THINKING_TEXT);
        return;
      default:
        // starting / recognizing: the previous press is still being handled.
    }
  };

  // Queue new AI replies for reading aloud.
  useEffect(() => {
    if (phaseRef.current === 'off') return;
    let queued = false;
    for (const message of messages) {
      if (seenRef.current.has(message.id)) continue;
      seenRef.current.add(message.id);
      // A new user message (typed or spoken) starts a new turn: un-mute after a ■ interrupt.
      if (message.role === 'user') mutedRef.current = false;
      if (mutedRef.current || !isSpeakableReply(message)) continue;
      // The whole reply is read, in request-sized pieces (prefetched ahead like separate replies).
      const segments = splitForSpeech(toSpeakableText(message.content));
      if (segments.length === 0) continue;
      for (const text of segments) speakQueueRef.current.push({ text, stream: null });
      turnStartedRef.current = true;
      queued = true;
    }
    if (!queued) return;
    prefetchQueue();
    if (phaseRef.current === 'idle') setPhase('waiting');
    void drainSpeakQueue();
  }, [drainSpeakQueue, messages, prefetchQueue, setPhase]);

  // Reading a message aloud from its menu interrupts the reply being spoken, like ■.
  useEffect(() => onMessageSpeechStart(() => {
    if (phaseRef.current !== 'speaking') return;
    mutedRef.current = true; // skip the rest of this turn's replies
    clearSpeakQueue();
    playerRef.current?.stop();
    unpause();
    maybeFinishTurn();
  }), [clearSpeakQueue, maybeFinishTurn, unpause]);

  useEffect(() => {
    if (replyInProgress) turnStartedRef.current = true;
    else maybeFinishTurn();
  }, [maybeFinishTurn, replyInProgress]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => () => stop(), [taskId]);

  return { phase, partial, error, toggle, stop, cancel, subscribeLevel, recordingSince };
}
