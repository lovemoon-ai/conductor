/**
 * Bluetooth / car / headset / lock-screen media keys, via the Media Session API.
 * Browsers only route those keys to a page playing a media element, and speech
 * goes through Web Audio, so a silent looping <audio> holds the media focus.
 */
type MediaControlHandlers = { play: () => void; pause: () => void; stop: () => void };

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

const setHandlers = (handlers: MediaControlHandlers | null) => {
  for (const action of ACTIONS) {
    try {
      navigator.mediaSession.setActionHandler(action, handlers?.[action] ?? null);
    } catch {
      // Action not supported by this browser.
    }
  }
};

/** Call from a user gesture: starting the media element requires one. */
export const acquireMediaControls = (handlers: MediaControlHandlers) => {
  if (!supported()) return;
  if (!audio) {
    audio = new Audio(silentWavUrl());
    audio.loop = true;
  }
  const element = audio;
  // The OS can pause the element itself (phone call, Bluetooth disconnect).
  // A late event from our own pause is ignored once playback has resumed.
  element.onpause = () => {
    if (element.paused) handlers.pause();
  };
  navigator.mediaSession.metadata = new MediaMetadata({ title: 'Conductor', artist: 'Reading message aloud' });
  setHandlers(handlers);
  setMediaControlsState('playing');
};

export const setMediaControlsState = (state: 'playing' | 'paused') => {
  if (!audio || !supported()) return;
  navigator.mediaSession.playbackState = state;
  if (state === 'playing') void audio.play().catch(() => {});
  else audio.pause();
};

export const releaseMediaControls = () => {
  if (!audio || !supported()) return;
  audio.onpause = null;
  audio.pause();
  setHandlers(null);
  navigator.mediaSession.metadata = null;
  navigator.mediaSession.playbackState = 'none';
};
