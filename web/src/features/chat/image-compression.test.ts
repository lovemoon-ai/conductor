import { afterEach, describe, expect, it, vi } from 'vitest';

import { compressImageIfNeeded, isCompressibleImage } from './image-compression';

const makeFile = (name: string, type: string, sizeBytes: number): File => {
  const file = new File([new Uint8Array(1)], name, { type });
  // jsdom cannot allocate huge buffers; fake the reported size.
  Object.defineProperty(file, 'size', { value: sizeBytes });
  return file;
};

describe('isCompressibleImage', () => {
  it('accepts raster photo formats by type or extension', () => {
    expect(isCompressibleImage(makeFile('a.png', 'image/png', 1))).toBe(true);
    expect(isCompressibleImage(makeFile('a.jpg', 'image/jpeg', 1))).toBe(true);
    expect(isCompressibleImage(makeFile('a.webp', 'image/webp', 1))).toBe(true);
    expect(isCompressibleImage(makeFile('photo', 'image/jpeg', 1))).toBe(true);
  });

  it('excludes gif and non-images', () => {
    expect(isCompressibleImage(makeFile('a.gif', 'image/gif', 1))).toBe(false);
    expect(isCompressibleImage(makeFile('a.pdf', 'application/pdf', 1))).toBe(false);
    expect(isCompressibleImage(makeFile('a.md', 'text/markdown', 1))).toBe(false);
  });
});

describe('compressImageIfNeeded', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns the original for a non-image', async () => {
    const file = makeFile('spec.md', 'text/markdown', 5 * 1024 * 1024);
    expect(await compressImageIfNeeded(file)).toBe(file);
  });

  it('returns the original for a gif even when large', async () => {
    const file = makeFile('anim.gif', 'image/gif', 5 * 1024 * 1024);
    expect(await compressImageIfNeeded(file)).toBe(file);
  });

  it('leaves an image already under the target untouched', async () => {
    const bitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', bitmap);
    const file = makeFile('small.jpg', 'image/jpeg', 512 * 1024);

    expect(await compressImageIfNeeded(file)).toBe(file);
    // Never even attempts to decode when the file is already small enough.
    expect(bitmap).not.toHaveBeenCalled();
  });

  it('falls back to the original when browser encode APIs are unavailable', async () => {
    // jsdom has no real createImageBitmap/canvas encoder.
    vi.stubGlobal('createImageBitmap', undefined);
    const file = makeFile('big.jpg', 'image/jpeg', 4 * 1024 * 1024);
    expect(await compressImageIfNeeded(file)).toBe(file);
  });

  it('re-encodes an oversized image to a smaller webp file', async () => {
    const smallBytes = 800 * 1024;
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
      width: 4000,
      height: 3000,
      close: vi.fn(),
    })));
    // Stand in for a canvas whose encoder yields an under-target webp blob.
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ clearRect: vi.fn(), drawImage: vi.fn() }),
      toBlob: (cb: (blob: Blob) => void) => cb(new Blob([new Uint8Array(smallBytes)], { type: 'image/webp' })),
    };
    vi.stubGlobal('document', { createElement: () => canvas });
    vi.stubGlobal('HTMLCanvasElement', class {});

    const original = makeFile('photo.png', 'image/png', 6 * 1024 * 1024);
    const result = await compressImageIfNeeded(original);

    expect(result).not.toBe(original);
    expect(result.type).toBe('image/webp');
    expect(result.name).toBe('photo.webp');
    expect(result.size).toBeLessThanOrEqual(1024 * 1024);
  });

  it('keeps the original when re-encoding does not shrink it', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 100, height: 100, close: vi.fn() })));
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ clearRect: vi.fn(), drawImage: vi.fn() }),
      // Encoder returns something bigger than the source.
      toBlob: (cb: (blob: Blob) => void) => cb(new Blob([new Uint8Array(9 * 1024 * 1024)], { type: 'image/webp' })),
    };
    vi.stubGlobal('document', { createElement: () => canvas });
    vi.stubGlobal('HTMLCanvasElement', class {});

    const original = makeFile('photo.jpg', 'image/jpeg', 2 * 1024 * 1024);
    expect(await compressImageIfNeeded(original)).toBe(original);
  });

  describe('decode size on low-memory devices', () => {
    afterEach(() => vi.useRealTimers());

    // An <img> reporting a 4000x3000 photo; `load: false` never settles.
    const stubImage = ({ load = true } = {}) => {
      class FakeImage {
        naturalWidth = 4000;
        naturalHeight = 3000;
        onload: (() => void) | null = null;
        set src(_value: string) { if (load) queueMicrotask(() => this.onload?.()); }
      }
      vi.stubGlobal('Image', FakeImage);
      vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: vi.fn() });
    };
    const stubDevice = (deviceMemory: number | undefined, coarsePointer = false) => {
      vi.stubGlobal('navigator', { deviceMemory });
      vi.stubGlobal('matchMedia', () => ({ matches: coarsePointer }));
    };
    const stubEncoder = () => {
      const bitmap = vi.fn(async () => ({ width: 2048, height: 1536, close: vi.fn() }));
      vi.stubGlobal('createImageBitmap', bitmap);
      vi.stubGlobal('document', {
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: () => ({ clearRect: vi.fn(), drawImage: vi.fn() }),
          toBlob: (cb: (blob: Blob) => void) => cb(new Blob([new Uint8Array(500 * 1024)], { type: 'image/webp' })),
        }),
      });
      vi.stubGlobal('HTMLCanvasElement', class {});
      return bitmap;
    };
    const photo = () => makeFile('IMG_1.jpg', 'image/jpeg', 5 * 1024 * 1024);

    it('caps the decode to a 2048px long edge on a low-memory phone', async () => {
      // A full-size decode crashes such a tab, reloading the page and losing the pick.
      stubImage();
      stubDevice(2);
      const bitmap = stubEncoder();

      const result = await compressImageIfNeeded(photo());

      expect(bitmap).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resizeWidth: 2048 }));
      expect(result.type).toBe('image/webp');
    });

    it('treats a touch device without deviceMemory (iOS) as low-memory', async () => {
      stubImage();
      stubDevice(undefined, true);
      const bitmap = stubEncoder();

      await compressImageIfNeeded(photo());

      expect(bitmap).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resizeWidth: 2048 }));
    });

    it('keeps full resolution on a desktop so screenshots stay legible', async () => {
      stubImage();
      stubDevice(8);
      const bitmap = stubEncoder();

      await compressImageIfNeeded(photo());

      expect(bitmap).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ resizeWidth: expect.anything() }));
    });

    it('falls back to a plain decode when the size probe never settles', async () => {
      vi.useFakeTimers();
      stubImage({ load: false });
      stubDevice(2);
      const bitmap = stubEncoder();

      const pending = compressImageIfNeeded(photo());
      await vi.advanceTimersByTimeAsync(3000);
      const result = await pending;

      expect(bitmap).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ resizeWidth: expect.anything() }));
      expect(result.type).toBe('image/webp');
    });
  });
});
