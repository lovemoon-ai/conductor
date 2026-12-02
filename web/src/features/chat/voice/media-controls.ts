/**
 * Bluetooth / car / headset / lock-screen media keys, via the Media Session API.
 * Browsers only route those keys to a page playing a media element, and speech
 * goes through Web Audio, so a silent looping <audio> holds the media focus.
 * It keeps playing while speech is paused: a paused page loses the focus, and
 * the next key press goes to another app.
 */
export type MediaKeyHandlers = {
  /**
   * Play, pause or play/pause key. Car units disagree on which one they send
   * (and the OS may pick from a stale state), so every press means "the button
   * was pressed" and the owner decides what to do from its own state.
   */
  press: () => void;
  /** The OS paused the media element (phone call, Bluetooth disconnect). */
  interrupted?: () => void;
  stop?: () => void;
  title: string;
};

const ACTIONS = ['play', 'pause', 'stop'] as const;
// Android hides media controls for clips shorter than 5 seconds.
const SILENCE_SECONDS = 6;
const SILENCE_SAMPLE_RATE = 8_000;

let audio: HTMLAudioElement | null = null;

const supported = () => typeof navigator !== 'undefined' && 'mediaSession' in navigator;

const silentWavUrl = () => {
  const samples = SILENCE_SECONDS * SILENCE_SAMPLE_RATE;
  const view = new DataView(new ArrayBuffer(44 + samples));
  const writeTag = (offset: number, tag: string) => {
    for (let i = 0; i < tag.length; i += 1) view.setUint8(offset + i, tag.charCodeAt(i));
  };
  writeTag(0, 'RIFF');
  view.setUint32(4, 36 + samples, true);
  writeTag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SILENCE_SAMPLE_RATE, true);
  view.setUint32(28, SILENCE_SAMPLE_RATE, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true); // 8-bit
  writeTag(36, 'data');
  view.setUint32(40, samples, true);
  for (let i = 0; i < samples; i += 1) view.setUint8(44 + i, 128); // unsigned midpoint = silence
  return URL.createObjectURL(new Blob([view.buffer], { type: 'audio/wav' }));
};

/** Last acquirer owns the keys; releasing hands them back to the previous one. */
const owners: MediaKeyHandlers[] = [];

const playSilence = () => {
  if (audio?.paused) void audio.play().catch(() => {});
};

const apply = () => {
  if (!audio) return;
  const owner = owners.at(-1);
  const handlers: Record<(typeof ACTIONS)[number], (() => void) | null> = owner
    ? {
      play: () => { playSilence(); owner.press(); },
      pause: () => { playSilence(); owner.press(); },
      stop: owner.stop ?? null,
    }
    : { play: null, pause: null, stop: null };
  for (const action of ACTIONS) {
    try {
      navigator.mediaSession.setActionHandler(action, handlers[action]);
    } catch {
      // Action not supported by this browser.
    }
  }
  if (owner) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: 'Conductor', artist: owner.title });
    navigator.mediaSession.playbackState = 'playing';
    playSilence();
  } else {
    audio.pause();
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = 'none';
  }
};

/** Tests only: forget the element and every owner. */
export const resetMediaControls = () => {
  owners.length = 0;
  audio = null;
};

/**
 * Take over the media keys until the returned release is called.
 * Call from a user gesture: starting the media element requires one.
 */
export const acquireMediaControls = (handlers: MediaKeyHandlers): (() => void) => {
  if (!supported()) return () => {};
  if (!audio) {
    const element = new Audio(silentWavUrl());
    element.loop = true;
    // Ignore the late event of our own pause once something played again.
    element.onpause = () => {
      if (element.paused) owners.at(-1)?.interrupted?.();
    };
    audio = element;
  }
  owners.push(handlers);
  apply();
  return () => {
    const index = owners.indexOf(handlers);
    if (index < 0) return;
    owners.splice(index, 1);
    if (index === owners.length) apply();
  };
};
