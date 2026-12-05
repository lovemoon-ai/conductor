import { afterEach, describe, expect, it, vi } from 'vitest';
import { startMicCapture } from './mic-capture';

const stubAudio = (devices: Array<{ kind: string; label: string; deviceId: string }>) => {
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [] }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices: async () => devices } });
  vi.stubGlobal('AudioContext', class {
    audioWorklet = { addModule: async () => {} };
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    close() {}
  });
  vi.stubGlobal('AudioWorkletNode', class { port = {}; connect() {} disconnect() {} });
  return getUserMedia;
};

const androidInputs = [
  { kind: 'audioinput', label: 'Default', deviceId: 'default' },
  { kind: 'audioinput', label: 'Bluetooth headset', deviceId: 'bt' },
  { kind: 'audioinput', label: 'Speakerphone', deviceId: 'phone' },
];

describe('startMicCapture', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('picks the phone mic over a Bluetooth one when asked', async () => {
    const getUserMedia = stubAudio(androidInputs);
    await startMicCapture(() => {}, { avoidBluetooth: true });
    expect(getUserMedia.mock.lastCall).toMatchObject([{ audio: { deviceId: { ideal: 'phone' } } }]);
  });

  it('keeps the default mic otherwise', async () => {
    const getUserMedia = stubAudio(androidInputs);
    await startMicCapture(() => {});
    expect(getUserMedia.mock.lastCall).not.toMatchObject([{ audio: { deviceId: expect.anything() } }]);

    const noBluetooth = stubAudio(androidInputs.filter((device) => device.deviceId !== 'bt'));
    await startMicCapture(() => {}, { avoidBluetooth: true });
    expect(noBluetooth.mock.lastCall).not.toMatchObject([{ audio: { deviceId: expect.anything() } }]);
  });
});
