import { describe, expect, it } from 'vitest';
import {
  BrowserImageCompressionBackend,
  MediaCodec,
  MediaCompressionError,
  PHOTO_BUDGET_BYTES,
  PhotoBudgetTier,
  applyBt601Grayscale,
  bt601Luma,
  compressImageForRadio,
  computeDimensionTiers,
  computeStepDownSizes,
  flattenAlphaOnWhite,
  getDefaultBrowserBackend,
  hasNonDefaultJpegExifOrientation,
  hasNonDefaultWebpExifOrientation,
  resetDefaultBrowserBackendForTests,
  stripWebpMetadata,
  type Dimensions,
  type ImageCompressionBackend,
  type ImageDataLike,
} from '../../src/media/image-compressor.js';
import { ImageFormat, parseAndValidateImageDimensions } from '../../src/protocol/envelope.js';

function makeFakeWebp(byteLength: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(Math.max(12, byteLength)));
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  return out;
}

function makeFakePng(byteLength: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(Math.max(8, byteLength)));
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return out;
}

function makeFakeJpegWithExif(bodySize: number): Uint8Array<ArrayBuffer> {
  const exifPayload = new TextEncoder().encode('Exif\0\0GPS_PRIVATE_COORDS');
  const app1Len = exifPayload.length + 2;
  const app1 = new Uint8Array(2 + app1Len);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (app1Len >> 8) & 0xff;
  app1[3] = app1Len & 0xff;
  app1.set(exifPayload, 4);

  const soi = new Uint8Array([0xff, 0xd8]);
  const sof0 = new Uint8Array([0xff, 0xc0, 0x00, 0x0b, 8, 0, 96, 0, 128, 1, 1, 0x11, 0]);
  const sos = new Uint8Array([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0]);
  const scan = new Uint8Array(Math.max(32, bodySize)).fill(0x5a);
  const eoi = new Uint8Array([0xff, 0xd9]);

  const total = soi.length + app1.length + sof0.length + sos.length + scan.length + eoi.length;
  const out = new Uint8Array(new ArrayBuffer(total));
  let pos = 0;
  for (const part of [soi, app1, sof0, sos, scan, eoi]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function createMockBackend(config: {
  readonly srcWidth: number;
  readonly srcHeight: number;
  readonly canvasWebpMode: 'native' | 'webkit-png-fallback' | 'null';
  readonly wasmWebpThrows?: boolean;
  readonly sizeModel?: (dims: { width: number; height: number }, quality: number, isGray: boolean) => number;
  readonly onStepDown?: (steps: readonly Dimensions[]) => void;
  readonly onQualityTry?: (quality: number, dims: { width: number; height: number }) => void;
  readonly onWasmCall?: () => void;
  readonly onJpegCall?: () => void;
}): ImageCompressionBackend {
  return {
    async getSourceDimensions() {
      return { width: config.srcWidth, height: config.srcHeight };
    },
    async rasterizeStepDown(_source, stepSizes) {
      config.onStepDown?.(stepSizes);
      const last = stepSizes[stepSizes.length - 1]!;
      const data = new Uint8ClampedArray(last.width * last.height * 4);
      for (let i = 0; i < data.length; i += 4) {
        data[i] = 200;
        data[i + 1] = 100;
        data[i + 2] = 50;
        data[i + 3] = 255;
      }
      return { data, width: last.width, height: last.height };
    },
    async encodeCanvasWebp(imageData, quality) {
      config.onQualityTry?.(quality, { width: imageData.width, height: imageData.height });
      const isGray = imageData.data[0] === imageData.data[1] && imageData.data[1] === imageData.data[2];
      const size = config.sizeModel
        ? config.sizeModel({ width: imageData.width, height: imageData.height }, quality, isGray)
        : Math.round(imageData.width * imageData.height * (0.04 + quality * 0.25));

      if (config.canvasWebpMode === 'null') return null;
      if (config.canvasWebpMode === 'webkit-png-fallback') {
        return { type: 'image/png', bytes: makeFakePng(size * 2) };
      }
      return { type: 'image/webp', bytes: makeFakeWebp(size) };
    },
    async encodeWasmWebp(imageData, quality) {
      config.onWasmCall?.();
      if (config.wasmWebpThrows) {
        throw new Error('WASM WebP disabled by strict CSP');
      }
      const isGray = imageData.data[0] === imageData.data[1] && imageData.data[1] === imageData.data[2];
      const size = config.sizeModel
        ? config.sizeModel({ width: imageData.width, height: imageData.height }, quality, isGray)
        : Math.round(imageData.width * imageData.height * (0.04 + quality * 0.25));
      return makeFakeWebp(size);
    },
    async encodeCanvasJpeg(imageData, quality) {
      config.onJpegCall?.();
      const isGray = imageData.data[0] === imageData.data[1] && imageData.data[1] === imageData.data[2];
      const size = config.sizeModel
        ? config.sizeModel({ width: imageData.width, height: imageData.height }, quality, isGray)
        : Math.round(imageData.width * imageData.height * (0.05 + quality * 0.28));
      return makeFakeJpegWithExif(size);
    },
  };
}

describe('Image compressor & BT.601 grayscale pipeline', () => {
  it('computes exact BT.601 integer luminance (77*R + 150*G + 29*B) >> 8 directly on ImageData', () => {
    expect(bt601Luma(0, 0, 0)).toBe(0);
    expect(bt601Luma(255, 255, 255)).toBe(255); // (77+150+29)*255 >> 8 = 256*255 >> 8 = 255
    expect(bt601Luma(255, 0, 0)).toBe((77 * 255) >> 8); // 76
    expect(bt601Luma(0, 255, 0)).toBe((150 * 255) >> 8); // 149
    expect(bt601Luma(0, 0, 255)).toBe((29 * 255) >> 8); // 28

    const input: ImageDataLike = {
      width: 2,
      height: 1,
      data: new Uint8ClampedArray([200, 100, 50, 123, 10, 240, 80, 255]),
    };
    const gray = applyBt601Grayscale(input);

    const expected0 = (77 * 200 + 150 * 100 + 29 * 50) >> 8;
    const expected1 = (77 * 10 + 150 * 240 + 29 * 80) >> 8;
    expect(Array.from(gray.data)).toEqual([
      expected0,
      expected0,
      expected0,
      123,
      expected1,
      expected1,
      expected1,
      255,
    ]);
    // Ensure input was not mutated
    expect(input.data[0]).toBe(200);
  });

  it('respects portrait vs landscape tiers and caps initial step-down well below Safari 16.7 MP limit', () => {
    expect(computeDimensionTiers(4032, 3024)).toEqual([
      { width: 192, height: 144 },
      { width: 160, height: 120 },
      { width: 128, height: 96 },
    ]);
    expect(computeDimensionTiers(3024, 4032)).toEqual([
      { width: 144, height: 192 },
      { width: 120, height: 160 },
      { width: 96, height: 128 },
    ]);

    // 1:1 square source must NOT stretch into 192x144 (4:3 distortion)
    expect(computeDimensionTiers(1000, 1000)).toEqual([
      { width: 144, height: 144 },
      { width: 112, height: 112 },
      { width: 96, height: 96 },
    ]);

    // Tiny sources never upscale above source dimensions
    expect(computeDimensionTiers(100, 75)).toEqual([{ width: 80, height: 64 }]);
    expect(computeDimensionTiers(100, 75, PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO])).toEqual([
      { width: 80, height: 64 },
      { width: 96, height: 72 },
      { width: 80, height: 60 },
    ]);
    expect(computeDimensionTiers(60, 45)).toEqual([{ width: 48, height: 32 }]);
    expect(computeDimensionTiers(12, 10)).toEqual([{ width: 12, height: 10 }]);

    // Micro (<= 1,000 B) appends 96x72 and 80x60 fallback tiers for large photos
    expect(computeDimensionTiers(4032, 3024, PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO])).toEqual([
      { width: 192, height: 144 },
      { width: 160, height: 120 },
      { width: 128, height: 96 },
      { width: 96, height: 72 },
      { width: 80, height: 60 },
    ]);

    // 8000x6000 (48 MP) source MUST never allocate a canvas > 768px on long edge
    const steps = computeStepDownSizes(8000, 6000, 192, 144);
    for (const s of steps) {
      expect(s.width * s.height).toBeLessThan(16_700_000);
      expect(Math.max(s.width, s.height)).toBeLessThanOrEqual(768);
    }
    expect(steps[steps.length - 1]).toEqual({ width: 192, height: 144 });
  });

  it('runs 6-step binary quality search (0.12..0.85) within 1,500-3,500 B and steps down dimensions when needed', async () => {
    const triedQualities: number[] = [];
    const seenSteps: Dimensions[][] = [];

    // High-complexity model: 192x144 exceeds 3500 B even at q=0.12, 160x120 hits ~2800 B inside [1500, 3500]
    const backend = createMockBackend({
      srcWidth: 4032,
      srcHeight: 3024,
      canvasWebpMode: 'native',
      onStepDown: (steps) => seenSteps.push([...steps]),
      onQualityTry: (q) => triedQualities.push(q),
      sizeModel: (dims, quality) => {
        const pixels = dims.width * dims.height;
        return Math.round(pixels * (0.12 + quality * 0.14));
      },
    });

    const result = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend },
    );

    expect(result.codec).toBe(MediaCodec.WEBP_COLOR);
    expect(result.imageFormat).toBe(ImageFormat.WEBP);
    expect(result.width).toBe(160);
    expect(result.height).toBe(120);
    expect(result.byteLength).toBeGreaterThanOrEqual(1500);
    expect(result.byteLength).toBeLessThanOrEqual(3500);
    expect(result.quality).toBeGreaterThanOrEqual(0.12);
    expect(result.quality).toBeLessThanOrEqual(0.85);
    // Tier 1 (6 search + 1 floor = 7) + Tier 2 (6 search) = 13 tries
    expect(triedQualities.length).toBe(13);
    expect(seenSteps.length).toBe(2);
  });

  it('detects WebKit silent PNG fallback and lazy-loads WASM WebP, then falls back cleanly to stripped JPEG on WASM failure', async () => {
    let wasmCalls = 0;
    let jpegCalls = 0;

    // 1. WebKit PNG fallback -> WASM WebP succeeds (grayscale)
    const wasmFallbackBackend = createMockBackend({
      srcWidth: 1200,
      srcHeight: 1600,
      canvasWebpMode: 'webkit-png-fallback',
      wasmWebpThrows: false,
      onWasmCall: () => wasmCalls++,
      onJpegCall: () => jpegCalls++,
    });

    const webpResult = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: wasmFallbackBackend, grayscale: true },
    );
    expect(webpResult.codec).toBe(MediaCodec.WEBP_GRAY);
    expect(webpResult.imageFormat).toBe(ImageFormat.WEBP);
    expect(webpResult.width).toBe(144);
    expect(webpResult.height).toBe(192);
    expect(webpResult.grayscale).toBe(true);
    expect(wasmCalls).toBe(6);
    expect(jpegCalls).toBe(0);

    // 2. WebKit PNG fallback + WASM failure -> Stripped JPEG fallback
    wasmCalls = 0;
    jpegCalls = 0;
    const jpegFallbackBackend = createMockBackend({
      srcWidth: 1600,
      srcHeight: 1200,
      canvasWebpMode: 'webkit-png-fallback',
      wasmWebpThrows: true,
      onWasmCall: () => wasmCalls++,
      onJpegCall: () => jpegCalls++,
    });

    const jpegResult = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: jpegFallbackBackend, grayscale: false },
    );
    expect(jpegResult.codec).toBe(MediaCodec.JPEG_COLOR);
    expect(jpegResult.imageFormat).toBe(ImageFormat.JPEG);
    expect(jpegResult.byteLength).toBeLessThanOrEqual(3500);
    expect(wasmCalls).toBe(1); // Only probed once before caching wasmWebpAvailable=false
    expect(jpegCalls).toBe(6);
    const jpegText = new TextDecoder('latin1').decode(jpegResult.bytes);
    expect(jpegText).not.toContain('Exif');
    expect(jpegText).not.toContain('GPS_PRIVATE_COORDS');
  });

  it('throws MediaCompressionError when even smallest grayscale tier cannot fit budget', async () => {
    const impossibleBackend = createMockBackend({
      srcWidth: 800,
      srcHeight: 600,
      canvasWebpMode: 'native',
      sizeModel: () => 9999,
    });

    await expect(
      compressImageForRadio(
        { data: new Uint8ClampedArray(16), width: 2, height: 2 },
        { backend: impossibleBackend, maxTargetBytes: 3500 },
      ),
    ).rejects.toThrow(MediaCompressionError);
  });

  it('never lets an under-minTargetBytes candidate overwrite an in-budget candidate when minTargetBytes is specified', async () => {
    const nonMonotonicBackend = createMockBackend({
      srcWidth: 1600,
      srcHeight: 1200,
      canvasWebpMode: 'native',
      sizeModel: (_dims, quality) => {
        // q ~ 0.485 -> 1,700 B (inside 1500..3500); higher q arbitrarily returns 1,400 B (< 1500)
        return quality < 0.55 ? 1700 : 1400;
      },
    });

    const result = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: nonMonotonicBackend, minTargetBytes: 1500, maxTargetBytes: 3500 },
    );
    expect(result.byteLength).toBe(1700);
  });

  it('stops inflating crisp low-entropy images up toward 3,500 B and supports Micro/Standard/Detail budget tiers', async () => {
    const triedQualities: number[] = [];
    // Low-entropy model: crisp 520 B at q=0.485, 700 B at q=0.6675, but inflates sharply to 3,400 B at q >= 0.75
    const lowEntropyBackend = createMockBackend({
      srcWidth: 1600,
      srcHeight: 1200,
      canvasWebpMode: 'native',
      onQualityTry: (q) => triedQualities.push(q),
      sizeModel: (_dims, quality) => (quality < 0.7 ? Math.round(300 + quality * 600) : 3400),
    });

    const crispResult = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: lowEntropyBackend, maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.DETAIL] },
    );
    expect(crispResult.byteLength).toBeLessThan(1000);
    expect(crispResult.quality).toBeGreaterThanOrEqual(0.65);
    expect(triedQualities.length).toBe(2); // Stops after step 1 (q=0.6675) without inflating to 3,400 B!

    // Verify Micro (<= 1,000 B), Standard (<= 2,000 B), and Detail (<= 3,500 B) tiers
    expect(PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO]).toBe(1000);
    expect(PHOTO_BUDGET_BYTES[PhotoBudgetTier.STANDARD]).toBe(2000);
    expect(PHOTO_BUDGET_BYTES[PhotoBudgetTier.DETAIL]).toBe(3500);

    const tieredBackend = createMockBackend({
      srcWidth: 1600,
      srcHeight: 1200,
      canvasWebpMode: 'native',
      sizeModel: (dims, quality) => Math.round(dims.width * dims.height * (0.04 + quality * 0.18)),
    });

    const micro = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: tieredBackend, maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO] },
    );
    const standard = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: tieredBackend, maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.STANDARD] },
    );
    const detail = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: tieredBackend, maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.DETAIL] },
    );

    expect(micro.byteLength).toBeLessThanOrEqual(1000);
    expect(standard.byteLength).toBeLessThanOrEqual(2000);
    expect(detail.byteLength).toBeLessThanOrEqual(3500);
  });

  it('flattens transparent RGBA pixels onto solid white (#ffffff) before encoding', async () => {
    const transparentInput: ImageDataLike = {
      width: 2,
      height: 1,
      // Pixel 0: fully transparent black; Pixel 1: 50% black
      data: new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 128]),
    };
    const flattened = flattenAlphaOnWhite(transparentInput);
    expect(Array.from(flattened.data)).toEqual([255, 255, 255, 255, 127, 127, 127, 255]);
    // Input remains unmutated
    expect(transparentInput.data[3]).toBe(0);

    let capturedForJpeg: ImageDataLike | null = null;
    const alphaBackend: ImageCompressionBackend = {
      async getSourceDimensions() {
        return { width: 2, height: 1 };
      },
      async rasterizeStepDown() {
        return {
          width: 2,
          height: 1,
          // Dark text pixel (10, 20, 30, 255) next to transparent pixel (0, 0, 0, 0)
          data: new Uint8ClampedArray([10, 20, 30, 255, 0, 0, 0, 0]),
        };
      },
      async encodeCanvasWebp() {
        return null;
      },
      async encodeWasmWebp() {
        throw new Error('WASM disabled');
      },
      async encodeCanvasJpeg(imageData) {
        capturedForJpeg = imageData;
        return makeFakeJpegWithExif(120);
      },
    };

    const res = await compressImageForRadio(transparentInput, {
      backend: alphaBackend,
      maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO],
    });
    expect(res.codec).toBe(MediaCodec.JPEG_COLOR);
    expect(capturedForJpeg).not.toBeNull();
    expect(Array.from(capturedForJpeg!.data)).toEqual([10, 20, 30, 255, 255, 255, 255, 255]);
  });

  it('fits Micro (<= 1,000 B) JPEG fallback using 96x72/80x60 tiers and runs grayscale binary search + updates smallestObserved', async () => {
    // 1. Micro JPEG fallback reaches 80x60 tier when 192x144..96x72 exceed 1,000 B
    const microJpegBackend = createMockBackend({
      srcWidth: 4032,
      srcHeight: 3024,
      canvasWebpMode: 'webkit-png-fallback',
      wasmWebpThrows: true,
      sizeModel: (dims, quality) => {
        // Stripped JPEG headers (~650 B) + pixel payload
        return Math.round(650 + dims.width * dims.height * (0.04 + quality * 0.12));
      },
    });
    const microRes = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: microJpegBackend, maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO] },
    );
    expect(microRes.codec).toBe(MediaCodec.JPEG_COLOR);
    expect(microRes.width).toBe(80);
    expect(microRes.height).toBe(60);
    expect(microRes.byteLength).toBeLessThanOrEqual(1000);

    // 2. Last-resort grayscale pass runs binary search (achieving crisp q > QUALITY_MIN instead of hardcoding 0.12)
    const graySearchBackend = createMockBackend({
      srcWidth: 1600,
      srcHeight: 1200,
      canvasWebpMode: 'native',
      sizeModel: (_dims, quality, isGray) => {
        if (!isGray) return 1200; // Color never fits <= 1000 B
        return quality <= 0.55 ? 880 : 1100;
      },
    });
    const grayFallbackRes = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: graySearchBackend, maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO] },
    );
    expect(grayFallbackRes.grayscale).toBe(true);
    expect(grayFallbackRes.codec).toBe(MediaCodec.WEBP_GRAY);
    expect(grayFallbackRes.quality).toBeGreaterThan(0.12);
    expect(grayFallbackRes.byteLength).toBe(880);

    // 3. On total failure, smallestObserved is updated from last-resort grayscale pass
    const failWithSmallerGrayBackend = createMockBackend({
      srcWidth: 1600,
      srcHeight: 1200,
      canvasWebpMode: 'native',
      sizeModel: (_dims, _quality, isGray) => (isGray ? 1050 : 1200),
    });
    await expect(
      compressImageForRadio(
        { data: new Uint8ClampedArray(16), width: 2, height: 2 },
        {
          backend: failWithSmallerGrayBackend,
          maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO],
        },
      ),
    ).rejects.toThrow(/smallest achieved: 1050 bytes/);
  });

  it('strips WebP RIFF EXIF, XMP , and ICCP chunks, clears VP8X metadata flags, and recomputes RIFF size', async () => {
    const enc = new TextEncoder();
    const makeChunk = (fourCc: string, payload: Uint8Array): Uint8Array => {
      const paddedLen = payload.length + (payload.length & 1);
      const chunk = new Uint8Array(8 + paddedLen);
      chunk.set(enc.encode(fourCc), 0);
      new DataView(chunk.buffer).setUint32(4, payload.length, true);
      chunk.set(payload, 8);
      return chunk;
    };

    // VP8X with ICCP (0x20) + ALPH (0x10) + EXIF (0x08) + XMP (0x04) = 0x3c
    const vp8xPayload = new Uint8Array(10);
    vp8xPayload[0] = 0x3c;
    vp8xPayload[4] = 159; // 160 - 1
    vp8xPayload[7] = 119; // 120 - 1

    const chunks = [
      makeChunk('VP8X', vp8xPayload),
      makeChunk('ICCP', enc.encode('sRGB!')), // odd length 5 bytes
      makeChunk('VP8 ', new Uint8Array([0x01, 0x02, 0x03, 0x04])),
      makeChunk('EXIF', enc.encode('Exif\0\0GPS_SECRET_55.95')),
      makeChunk('XMP ', enc.encode('<x:xmpmeta>DeviceSecret</x:xmpmeta>')),
    ];
    let bodySize = 4;
    for (const c of chunks) bodySize += c.length;
    const dirtyWebp = new Uint8Array(8 + bodySize);
    dirtyWebp.set(enc.encode('RIFF'), 0);
    new DataView(dirtyWebp.buffer).setUint32(4, bodySize, true);
    dirtyWebp.set(enc.encode('WEBP'), 8);
    let pos = 12;
    for (const c of chunks) {
      dirtyWebp.set(c, pos);
      pos += c.length;
    }

    const stripped = stripWebpMetadata(dirtyWebp);
    const decoded = new TextDecoder('latin1').decode(stripped);
    expect(decoded).not.toContain('GPS_SECRET');
    expect(decoded).not.toContain('DeviceSecret');
    expect(decoded).not.toContain('ICCP');
    expect(decoded).not.toContain('EXIF');
    expect(decoded).not.toContain('XMP ');
    expect(decoded).toContain('VP8X');
    expect(decoded).toContain('VP8 ');

    // VP8X flags cleared for ICCP/EXIF/XMP (0x2c), preserving ALPH (0x10)
    expect(stripped[20]).toBe(0x10);
    // RIFF header size recomputed accurately
    const riffSize = new DataView(stripped.buffer, stripped.byteOffset, stripped.byteLength).getUint32(4, true);
    expect(riffSize).toBe(stripped.length - 8);
    // Idempotent on second pass
    expect(stripWebpMetadata(stripped)).toBe(stripped);

    // Also stripped defensively inside compressImageForRadio
    const leakyWebpBackend: ImageCompressionBackend = {
      async getSourceDimensions() {
        return { width: 160, height: 120 };
      },
      async rasterizeStepDown() {
        return { width: 160, height: 120, data: new Uint8ClampedArray(160 * 120 * 4).fill(200) };
      },
      async encodeCanvasWebp() {
        return { type: 'image/webp', bytes: dirtyWebp };
      },
      async encodeWasmWebp() {
        return dirtyWebp;
      },
      async encodeCanvasJpeg() {
        return makeFakeJpegWithExif(100);
      },
    };
    const compressed = await compressImageForRadio(
      { width: 160, height: 120, data: new Uint8ClampedArray(160 * 120 * 4).fill(200) },
      { backend: leakyWebpBackend },
    );
    const compressedText = new TextDecoder('latin1').decode(compressed.bytes);
    expect(compressedText).not.toContain('GPS_SECRET');
    expect(compressedText).not.toContain('DeviceSecret');
  });

  it('decodes 48 MP Blob ONCE with { imageOrientation: "from-image" }, clears intermediate canvases, falls back to <img>+decode() before revokeObjectURL, and caches capability probes', async () => {
    const origCreateImageBitmap = globalThis.createImageBitmap;
    const origOffscreenCanvas = globalThis.OffscreenCanvas;
    const origImage = globalThis.Image;
    const origCreateObjectUrl = globalThis.URL.createObjectURL;
    const origRevokeObjectUrl = globalThis.URL.revokeObjectURL;

    interface RecordedCanvas {
      initialW: number;
      initialH: number;
      canvas: { width: number; height: number };
      fillRects: Array<[number, number, number, number]>;
    }
    const createdCanvases: RecordedCanvas[] = [];
    let createImageBitmapCalls = 0;
    let createImageBitmapOpts: unknown = null;
    let bmpClosedCount = 0;
    let webpProbeCalls = 0;
    let shouldRejectBitmap = false;
    const imgEvents: string[] = [];

    class MockOffscreenCanvas {
      width: number;
      height: number;
      private fillRects: Array<[number, number, number, number]> = [];

      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        createdCanvases.push({ initialW: w, initialH: h, canvas: this, fillRects: this.fillRects });
      }

      getContext() {
        const self = this;
        return {
          fillStyle: '',
          imageSmoothingEnabled: false,
          imageSmoothingQuality: 'low',
          fillRect(x: number, y: number, w: number, h: number) {
            self.fillRects.push([x, y, w, h]);
          },
          drawImage() {},
          putImageData() {},
          getImageData(_x: number, _y: number, w: number, h: number) {
            return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(200) };
          },
        };
      }

      async convertToBlob(opts: { type: string; quality: number }) {
        if (opts.type === 'image/webp') {
          webpProbeCalls++;
          // Simulate WebKit silent PNG fallback
          return new Blob([makeFakePng(5000)], { type: 'image/png' });
        }
        // Return JPEG whose size depends on canvas dimensions and quality
        const bodySize = Math.round(this.width * this.height * (0.04 + opts.quality * 0.14));
        return new Blob([makeFakeJpegWithExif(bodySize)], { type: 'image/jpeg' });
      }
    }

    try {
      resetDefaultBrowserBackendForTests();
      (globalThis as unknown as { OffscreenCanvas: typeof OffscreenCanvas }).OffscreenCanvas =
        MockOffscreenCanvas as unknown as typeof OffscreenCanvas;

      (globalThis as unknown as { createImageBitmap: typeof createImageBitmap }).createImageBitmap = (async (
        _blob: Blob,
        opts?: unknown,
      ) => {
        createImageBitmapCalls++;
        createImageBitmapOpts = opts;
        if (shouldRejectBitmap) {
          throw new Error('iOS createImageBitmap failure');
        }
        return {
          width: 8000,
          height: 6000,
          close() {
            bmpClosedCount++;
          },
        } as unknown as ImageBitmap;
      }) as typeof createImageBitmap;

      (globalThis.URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = () => {
        imgEvents.push('createObjectURL');
        return 'blob:mock-image';
      };
      (globalThis.URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = () => {
        imgEvents.push('revokeObjectURL');
      };

      class MockImage {
        naturalWidth = 1600;
        naturalHeight = 1200;
        width = 1600;
        height = 1200;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;

        set src(_v: string) {
          queueMicrotask(() => {
            imgEvents.push('onload');
            this.onload?.();
          });
        }

        async decode() {
          imgEvents.push('decode');
        }
      }
      (globalThis as unknown as { Image: typeof Image }).Image = MockImage as unknown as typeof Image;

      // Force WASM WebP unavailable by using a BrowserImageCompressionBackend whose capabilityState.wasmWebpAvailable = false
      // (testing default singleton behavior first with a 48 MP Blob across multiple tiers)
      const backend = new BrowserImageCompressionBackend();
      backend.capabilityState.wasmWebpAvailable = false;

      const fakeBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' });
      const res1 = await compressImageForRadio(fakeBlob, {
        backend,
        maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO],
      });

      expect(res1.codec).toBe(MediaCodec.JPEG_COLOR);
      expect(res1.byteLength).toBeLessThanOrEqual(1000);
      // 48 MP Blob was decoded ONCE even across multiple dimension tiers
      expect(createImageBitmapCalls).toBe(1);
      expect(createImageBitmapOpts).toEqual({ imageOrientation: 'from-image' });
      expect(bmpClosedCount).toBe(1);
      // Every allocated canvas never exceeded 768px and had backing store cleared (0x0)
      expect(createdCanvases.length).toBeGreaterThan(2);
      for (const c of createdCanvases) {
        expect(Math.max(c.initialW, c.initialH)).toBeLessThanOrEqual(768);
        expect(c.canvas.width).toBe(0);
        expect(c.canvas.height).toBe(0);
      }
      // Native WebP was probed ONCE on call #1
      expect(webpProbeCalls).toBe(1);

      // Call #2 on same backend (tier toggle): zero additional WebP PNG probes!
      webpProbeCalls = 0;
      createImageBitmapCalls = 0;
      const res2 = await compressImageForRadio(fakeBlob, {
        backend,
        grayscale: true,
        maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.STANDARD],
      });
      expect(res2.codec).toBe(MediaCodec.JPEG_GRAY);
      expect(webpProbeCalls).toBe(0);
      expect(createImageBitmapCalls).toBe(1);

      // Call #3: createImageBitmap rejects -> falls back to <img> and awaits decode() BEFORE revokeObjectURL
      shouldRejectBitmap = true;
      await compressImageForRadio(fakeBlob, {
        backend,
        maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.DETAIL],
      });
      expect(imgEvents).toEqual(['createObjectURL', 'onload', 'decode', 'revokeObjectURL']);

      // Call #4 & #5: default singleton backend (no explicit options.backend) caches capability probe across calls
      shouldRejectBitmap = false;
      webpProbeCalls = 0;
      const singleton = getDefaultBrowserBackend();
      singleton.capabilityState.wasmWebpAvailable = false;
      await compressImageForRadio(fakeBlob, {
        maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.DETAIL],
      });
      expect(webpProbeCalls).toBe(1);
      expect(singleton.capabilityState.nativeWebpAvailable).toBe(false);

      await compressImageForRadio(fakeBlob, {
        grayscale: true,
        maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.MICRO],
      });
      expect(webpProbeCalls).toBe(1); // No additional PNG probe on second call!
    } finally {
      resetDefaultBrowserBackendForTests();
      globalThis.createImageBitmap = origCreateImageBitmap;
      globalThis.OffscreenCanvas = origOffscreenCanvas;
      globalThis.Image = origImage;
      globalThis.URL.createObjectURL = origCreateObjectUrl;
      globalThis.URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('supports Original size mode: strips metadata passthrough when canonical & <= 32 KB, rejects non-1 EXIF orientation, and caps oversized photos cleanly', async () => {
    expect(PHOTO_BUDGET_BYTES[PhotoBudgetTier.ORIGINAL]).toBe(32_000);

    // Helper building valid JPEG with APP1 Exif orientation tag (LE TIFF IFD0) + SOF0 640x480 + COM + SOS + EOI
    const makeValidJpeg = (orientation: number, commentText: string, padLen = 200): Uint8Array<ArrayBuffer> => {
      const exifHdr = new TextEncoder().encode('Exif\0\0');
      const tiff = new Uint8Array([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00,
        0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00,
        orientation & 0xff, (orientation >> 8) & 0xff, 0x00, 0x00,
      ]);
      const app1Len = 2 + exifHdr.length + tiff.length;
      const app1 = new Uint8Array(2 + app1Len);
      app1[0] = 0xff;
      app1[1] = 0xe1;
      app1[2] = (app1Len >> 8) & 0xff;
      app1[3] = app1Len & 0xff;
      app1.set(exifHdr, 4);
      app1.set(tiff, 4 + exifHdr.length);

      const comBytes = new TextEncoder().encode(commentText);
      const comLen = 2 + comBytes.length;
      const com = new Uint8Array(2 + comLen);
      com[0] = 0xff;
      com[1] = 0xfe;
      com[2] = (comLen >> 8) & 0xff;
      com[3] = comLen & 0xff;
      com.set(comBytes, 4);

      // SOF0 640x480
      const sof0 = new Uint8Array([
        0xff, 0xc0, 0x00, 11, 8,
        (480 >> 8) & 0xff, 480 & 0xff,
        (640 >> 8) & 0xff, 640 & 0xff,
        1, 1, 0x11, 0,
      ]);
      const sosHdr = new Uint8Array([0xff, 0xda, 0x00, 8, 1, 1, 0, 0, 63, 0]);
      const scan = new Uint8Array(padLen).fill(0x55);
      const total = 2 + app1.length + com.length + sof0.length + sosHdr.length + scan.length + 2;
      const out = new Uint8Array(new ArrayBuffer(total));
      let pos = 0;
      out.set([0xff, 0xd8], pos);
      pos += 2;
      out.set(app1, pos);
      pos += app1.length;
      out.set(com, pos);
      pos += com.length;
      out.set(sof0, pos);
      pos += sof0.length;
      out.set(sosHdr, pos);
      pos += sosHdr.length;
      out.set(scan, pos);
      pos += scan.length;
      out.set([0xff, 0xd9], pos);
      return out;
    };

    const rawOrient1 = makeValidJpeg(1, 'SECRET_CAMERA_GPS');
    expect(hasNonDefaultJpegExifOrientation(rawOrient1)).toBe(false);
    const jpegBlob = new Blob([rawOrient1], { type: 'image/jpeg' });

    const passthrough = await compressImageForRadio(jpegBlob, {
      maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.ORIGINAL],
      preserveOriginalSize: true,
    });
    expect(passthrough.codec).toBe(MediaCodec.JPEG_COLOR);
    expect(passthrough.quality).toBe(1);
    expect(passthrough.width).toBe(640);
    expect(passthrough.height).toBe(480);
    expect(passthrough.byteLength).toBeLessThan(rawOrient1.length);
    expect(parseAndValidateImageDimensions(passthrough.bytes, ImageFormat.JPEG)).toEqual({
      width: 640,
      height: 480,
    });
    expect(new TextDecoder('latin1').decode(passthrough.bytes)).not.toContain('SECRET_CAMERA_GPS');

    const rawOrient6 = makeValidJpeg(6, 'ROTATED');
    expect(hasNonDefaultJpegExifOrientation(rawOrient6)).toBe(true);

    // WebP EXIF Orientation helper checks
    const cleanWebp = makeFakeWebp(12);
    expect(hasNonDefaultWebpExifOrientation(cleanWebp)).toBe(false);

    // Native resolution preservation when preserveOriginalSize=true and <= 1600px
    expect(computeDimensionTiers(400, 300, PHOTO_BUDGET_BYTES[PhotoBudgetTier.ORIGINAL], true)[0]).toEqual({
      width: 400,
      height: 300,
    });

    const mockOriginalBackend: ImageCompressionBackend = {
      async getSourceDimensions() {
        return { width: 400, height: 300 };
      },
      async rasterizeStepDown(_source, stepSizes) {
        const last = stepSizes[stepSizes.length - 1]!;
        return {
          data: new Uint8ClampedArray(last.width * last.height * 4),
          width: last.width,
          height: last.height,
        };
      },
      async encodeCanvasWebp(img, quality) {
        const pixels = img.width * img.height;
        // > 32 KB if pixels > 1_000_000, ~14 KB at 400x300 high quality
        const bytes = Math.max(400, Math.round((pixels / 8) * quality));
        return { type: 'image/webp', bytes: makeFakeWebp(bytes) };
      },
      async encodeWasmWebp(img, quality) {
        return makeFakeWebp(Math.max(400, Math.round((img.width * img.height * quality) / 8)));
      },
      async encodeCanvasJpeg(img, quality) {
        return new Uint8Array(Math.max(400, Math.round((img.width * img.height * quality) / 6)));
      },
    };

    const nativeRes = await compressImageForRadio(
      { data: new Uint8ClampedArray(400 * 300 * 4), width: 400, height: 300 },
      {
        backend: mockOriginalBackend,
        maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.ORIGINAL],
        preserveOriginalSize: true,
      },
    );
    expect(nativeRes.width).toBe(400);
    expect(nativeRes.height).toBe(300);
    expect(nativeRes.byteLength).toBeLessThanOrEqual(PHOTO_BUDGET_BYTES[PhotoBudgetTier.ORIGINAL]);

    // Oversized 4032x3024 source steps down until fitting <= 32,000 B
    const oversizedMockBackend: ImageCompressionBackend = {
      ...mockOriginalBackend,
      async getSourceDimensions() {
        return { width: 4032, height: 3024 };
      },
    };
    const cappedRes = await compressImageForRadio(
      { data: new Uint8ClampedArray(8 * 6 * 4), width: 4032, height: 3024 },
      {
        backend: oversizedMockBackend,
        maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.ORIGINAL],
        preserveOriginalSize: true,
      },
    );
    expect(cappedRes.width).toBeLessThanOrEqual(1600);
    expect(cappedRes.byteLength).toBeLessThanOrEqual(PHOTO_BUDGET_BYTES[PhotoBudgetTier.ORIGINAL]);
  });
});
