'use client';

import { create } from 'zustand';
import { acquireMediaControls } from './media-controls';
import { PcmStreamPlayer } from './pcm-player';
import { splitForSpeech, toSpeakableText } from './speakable-text';
import { TtsPrefetch } from './tts-prefetch';

const TTS_SAMPLE_RATE = 24_000;

export type MessageSpeakerState = {
  /** Message being read aloud (or being prepared), null when quiet. */
  messageId: string | null;
  status: 'idle' | 'loading' | 'playing' | 'paused';
  error: string;
};

export const useMessageSpeakerStore = create<MessageSpeakerState>(() => ({
  messageId: null,
  status: 'idle',
  error: '',
}));

type Session = {
  messageId: string;
  player: PcmStreamPlayer;
  streams: TtsPrefetch[];
  cancelled: boolean;
  /** First audio chunk has arrived. */
  started: boolean;
  /** A resume is waiting on the browser; a pause meanwhile cancels it. */
  resuming: boolean;
  releaseMediaControls: () => void;
};

let current: Session | null = null;
const startListeners = new Set<() => void>();

/**
 * Called when a message starts being read aloud, so voice mode can stop its
 * own playback instead of talking over it.
 */
export const onMessageSpeechStart = (listener: () => void) => {
  startListeners.add(listener);
  return () => {
    startListeners.delete(listener);
  };
};
let errorTimer: ReturnType<typeof setTimeout> | null = null;

/** Errors show briefly in the voice status line, then clear. */
const showError = (error: string) => {
  if (errorTimer) clearTimeout(errorTimer);
  useMessageSpeakerStore.setState({ error });
  errorTimer = setTimeout(() => useMessageSpeakerStore.setState({ error: '' }), 5_000);
};

/** Stop whatever message is being read aloud. */
export const stopMessageSpeech = () => {
  const session = current;
  current = null;
  if (session) {
    session.cancelled = true;
    for (const stream of session.streams) stream?.abort();
    session.player.onIdle = null;
    session.player.close();
    session.releaseMediaControls();
  }
  useMessageSpeakerStore.setState({ messageId: null, status: 'idle' });
};

// Pausing while still loading holds the first chunk back too (e.g. Bluetooth
// disconnect before audio arrives must not start the phone speaker).
const pauseMessageSpeech = () => {
  const { status } = useMessageSpeakerStore.getState();
  if (!current) return;
  if (status === 'paused' && current.resuming) current.resuming = false;
  else if (status !== 'playing' && status !== 'loading') return;
  current.player.pause();
  useMessageSpeakerStore.setState({ status: 'paused' });
};

const resumeMessageSpeech = async () => {
  const session = current;
  if (!session || session.resuming || useMessageSpeakerStore.getState().status !== 'paused') return;
  session.resuming = true;
  try {
    // Media keys are not user gestures; the browser may refuse to resume.
    await session.player.unlock();
  } catch (error) {
    if (current === session && session.resuming) showError(error instanceof Error ? error.message : 'Could not resume playback');
    session.resuming = false;
    return;
  }
  if (current !== session || !session.resuming) return;
  session.resuming = false;
  useMessageSpeakerStore.setState({ status: session.started ? 'playing' : 'loading' });
};

/** Pause the message being read aloud, or continue it when paused. */
export const togglePauseMessageSpeech = () => {
  if (useMessageSpeakerStore.getState().status === 'paused' && !current?.resuming) void resumeMessageSpeech();
  else pauseMessageSpeech();
};

/**
 * Read one chat message aloud, independent of voice-conversation mode.
 * Call from a click handler (browsers only allow audio started by a gesture).
 * Starting a new message stops the previous one.
 */
export const speakMessage = async (messageId: string, markdown: string): Promise<void> => {
  stopMessageSpeech();
  // The whole message, however long: synthesized piece by piece, one piece ahead.
  const segments = splitForSpeech(toSpeakableText(markdown));
  if (segments.length === 0) {
    showError('Nothing to read aloud in this message');
    return;
  }
  for (const listener of startListeners) listener();
  const player = new PcmStreamPlayer(TTS_SAMPLE_RATE);
  void player.unlock().catch(() => {});
  const releaseMediaControls = acquireMediaControls({
    title: 'Reading message aloud',
    press: togglePauseMessageSpeech,
    interrupted: pauseMessageSpeech,
    stop: stopMessageSpeech,
  });
  const session: Session = { messageId, player, streams: [], cancelled: false, started: false, resuming: false, releaseMediaControls };
  current = session;
  useMessageSpeakerStore.setState({ messageId, status: 'loading', error: '' });

  const streamAt = (index: number) => {
    session.streams[index] ??= new TtsPrefetch(segments[index]);
    return session.streams[index];
  };

  try {
    for (let index = 0; index < segments.length; index += 1) {
      const stream = streamAt(index);
      if (index + 1 < segments.length) streamAt(index + 1); // synthesize ahead
      for await (const chunk of stream.read()) {
        if (session.cancelled) return;
        player.push(chunk);
        session.started = true;
        if (useMessageSpeakerStore.getState().status === 'loading') {
          useMessageSpeakerStore.setState({ status: 'playing' });
        }
      }
      if (session.cancelled) return;
    }
  } catch (error) {
    if (session.cancelled || (error as Error)?.name === 'AbortError') return;
    stopMessageSpeech();
    showError(error instanceof Error ? error.message : 'Speech synthesis failed');
    return;
  }

  // Everything is scheduled; finish once the last chunk has played.
  const finish = () => {
    if (current === session) stopMessageSpeech();
  };
  if (player.idle) finish();
  else player.onIdle = finish;
};

/** Play `messageId`, or stop it when it is already the one being read. */
export const toggleMessageSpeech = (messageId: string, markdown: string) => {
  if (useMessageSpeakerStore.getState().messageId === messageId) {
    stopMessageSpeech();
    return;
  }
  void speakMessage(messageId, markdown);
};
