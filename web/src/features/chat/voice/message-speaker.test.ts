import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const players = vi.hoisted(() => [] as Array<{ pushed: Uint8Array[]; idle: boolean; closed: boolean; suspended: boolean; onIdle: null | (() => void) }>);

vi.mock('./pcm-player', () => ({
  PcmStreamPlayer: class {
    pushed: Uint8Array[] = [];
    idle = true;
    closed = false;
    suspended = false;
    onIdle: null | (() => void) = null;
    constructor() {
      players.push(this);
    }
    unlock() {
      this.suspended = false;
    }
    pause() {
      this.suspended = true;
    }
    push(chunk: Uint8Array) {
      this.pushed.push(chunk);
      this.idle = false;
    }
    stop() {
      this.idle = true;
    }
    close() {
      this.closed = true;
    }
  },
}));
vi.mock('@/lib/auth/token-storage', () => ({ getStoredJwtToken: () => 'jwt-1' }));

const { onMessageSpeechStart, speakMessage, stopMessageSpeech, toggleMessageSpeech, togglePauseMessageSpeech, useMessageSpeakerStore } = await import('./message-speaker');

describe('message speaker', () => {
  const fetchSpy = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4])));

  beforeEach(() => {
    players.length = 0;
    fetchSpy.mockClear();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    stopMessageSpeech();
    vi.unstubAllGlobals();
  });

  it('synthesizes the whole message and plays it, then goes quiet', async () => {
    await speakMessage('m1', '**你好**，这是 `conductor` 的回复。');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/speech/synthesize');
    expect(JSON.parse(init.body as string)).toEqual({ text: '你好，这是 conductor 的回复。', format: 'pcm' });
    expect(players[0].pushed).toHaveLength(1);
    expect(useMessageSpeakerStore.getState()).toMatchObject({ messageId: 'm1', status: 'playing' });

    players[0].idle = true;
    players[0].onIdle?.();
    expect(useMessageSpeakerStore.getState()).toMatchObject({ messageId: null, status: 'idle' });
    expect(players[0].closed).toBe(true);
  });

  it('toggling the playing message stops it; another message replaces it', async () => {
    await speakMessage('m1', '第一条。');
    toggleMessageSpeech('m1', '第一条。');
    expect(useMessageSpeakerStore.getState().messageId).toBeNull();
    expect(players[0].closed).toBe(true);

    await speakMessage('m1', '第一条。');
    await speakMessage('m2', '第二条。');
    expect(players[1].closed).toBe(true);
    expect(useMessageSpeakerStore.getState().messageId).toBe('m2');
  });

  it('tells listeners (voice mode) when a message starts, and reads a long message whole', async () => {
    const listener = vi.fn();
    const unsubscribe = onMessageSpeechStart(listener);
    const long = '很长的一句话。'.repeat(3_000);
    await speakMessage('m1', long);
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    const texts = fetchSpy.mock.calls.map((call) => JSON.parse(String((call as unknown as [string, RequestInit])[1].body)).text as string);
    expect(texts.length).toBeGreaterThan(10);
    expect(texts.every((text) => text.length <= 1_500)).toBe(true);
    expect(texts.join('')).toBe(long);
  });

  it('pauses and resumes, and a chunk arriving while paused does not un-pause', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fetchSpy.mockImplementationOnce(async () => new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        await gate;
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
    })));
    const speaking = speakMessage('m1', '你好。');
    await vi.waitFor(() => expect(useMessageSpeakerStore.getState().status).toBe('playing'));

    togglePauseMessageSpeech();
    expect(useMessageSpeakerStore.getState().status).toBe('paused');
    expect(players[0].suspended).toBe(true);

    release();
    await speaking;
    expect(players[0].pushed).toHaveLength(2);
    expect(useMessageSpeakerStore.getState().status).toBe('paused');

    togglePauseMessageSpeech();
    expect(useMessageSpeakerStore.getState().status).toBe('playing');
    expect(players[0].suspended).toBe(false);
  });

  it('answers Bluetooth / car media keys through the Media Session API', async () => {
    const handlers = new Map<string, (() => void) | null>();
    const mediaSession = {
      metadata: null as unknown,
      playbackState: 'none',
      setActionHandler: (action: string, handler: (() => void) | null) => handlers.set(action, handler),
    };
    vi.stubGlobal('navigator', { ...navigator, mediaSession });
    vi.stubGlobal('MediaMetadata', class { constructor(readonly init: unknown) {} });
    vi.stubGlobal('Audio', class {
      loop = false;
      paused = true;
      onpause: null | (() => void) = null;
      async play() { this.paused = false; }
      pause() { this.paused = true; }
    });
    URL.createObjectURL = vi.fn(() => 'blob:silence');

    await speakMessage('m1', '你好。');
    expect(mediaSession.playbackState).toBe('playing');

    handlers.get('pause')?.();
    expect(useMessageSpeakerStore.getState().status).toBe('paused');
    expect(players[0].suspended).toBe(true);
    expect(mediaSession.playbackState).toBe('paused');

    handlers.get('play')?.();
    expect(useMessageSpeakerStore.getState().status).toBe('playing');
    expect(players[0].suspended).toBe(false);
    expect(mediaSession.playbackState).toBe('playing');

    handlers.get('stop')?.();
    expect(useMessageSpeakerStore.getState()).toMatchObject({ messageId: null, status: 'idle' });
    expect(mediaSession.playbackState).toBe('none');
    expect(handlers.get('pause')).toBeNull();
  });

  it('reports synthesis failures', async () => {
    fetchSpy.mockImplementationOnce(async () => new Response(JSON.stringify({ error: 'speech synthesis is not configured' }), { status: 503 }));
    await speakMessage('m1', '你好。');
    expect(useMessageSpeakerStore.getState()).toMatchObject({ messageId: null, status: 'idle', error: 'speech synthesis is not configured' });
  });
});
