// SPDX-License-Identifier: GPL-3.0-or-later
import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SYNC_SETTINGS,
  type GyroChartData,
  type GyroEngineApi,
  type SyncPointResult,
  type SyncProgress,
} from '../contracts/types';
import {
  computeSyncLumaDimensions,
  rgbaToLuma,
  runBrowserAutoSync,
  selectSyncWindowSampleRanges,
} from './syncDecoder';

function makeSamples(
  count: number,
  stepTicks: number,
  syncEvery: number,
  startCts = 0
): Array<{ cts: number; is_sync: boolean }> {
  const samples: Array<{ cts: number; is_sync: boolean }> = [];
  for (let i = 0; i < count; i += 1) {
    samples.push({
      cts: startCts + i * stepTicks,
      is_sync: i % syncEvery === 0,
    });
  }
  return samples;
}

function createSyntheticMp4File(
  frameCount: number,
  fps = 30,
  keyframeInterval = 15,
  width = 160,
  height = 120
): File {
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width,
      height,
      frameRate: fps,
    },
    fastStart: 'in-memory',
  });

  // Minimal valid AVCDecoderConfigurationRecord (avcC) for Baseline 64x64 / 160x120.
  const avcDescription = new Uint8Array([
    0x01, 0x42, 0xc0, 0x1e, 0xff, 0xe1, 0x00, 0x08,
    0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x00, 0xa0, 0x47,
    0x01, 0x00, 0x04, 0x68, 0xce, 0x38, 0x80,
  ]);
  const frameDurationUs = Math.round(1_000_000 / fps);

  for (let i = 0; i < frameCount; i += 1) {
    const isKey = i % keyframeInterval === 0;
    const payload = new Uint8Array([0x00, 0x00, 0x00, 0x02, isKey ? 0x65 : 0x41, i & 0xff]);
    muxer.addVideoChunkRaw(
      payload,
      isKey ? 'key' : 'delta',
      i * frameDurationUs,
      frameDurationUs,
      i === 0 ? { decoderConfig: { codec: 'avc1.42c01e', description: avcDescription } } : undefined
    );
  }

  muxer.finalize();
  return new File([target.buffer], 'synthetic-sync.mp4', { type: 'video/mp4' });
}

function emptyChart(): GyroChartData {
  return {
    timestampsMs: new Float64Array(0),
    rawX: new Float32Array(0),
    rawY: new Float32Array(0),
    rawZ: new Float32Array(0),
    smoothX: new Float32Array(0),
    smoothY: new Float32Array(0),
    smoothZ: new Float32Array(0),
    spikeTimestampsMs: new Float64Array(0),
    syncOffsetsMs: [],
  };
}

function makeMockEngine(overrides: Partial<GyroEngineApi> = {}): GyroEngineApi {
  return {
    init: async () => {},
    loadTelemetryFromFile: async () => {
      throw new Error('not implemented');
    },
    loadExternalGyroFile: async () => {},
    searchLensProfiles: async () => [],
    selectLensProfile: async () => {},
    updateParams: async () => {
      throw new Error('not implemented');
    },
    computeFrameUniforms: async () => {
      throw new Error('not implemented');
    },
    exportGyroflowProjectJson: async () => '{}',
    ...overrides,
  };
}

const originalGlobals = {
  VideoDecoder: globalThis.VideoDecoder,
  EncodedVideoChunk: globalThis.EncodedVideoChunk,
  VideoFrame: globalThis.VideoFrame,
  OffscreenCanvas: globalThis.OffscreenCanvas,
};

afterEach(() => {
  globalThis.VideoDecoder = originalGlobals.VideoDecoder;
  globalThis.EncodedVideoChunk = originalGlobals.EncodedVideoChunk;
  globalThis.VideoFrame = originalGlobals.VideoFrame;
  globalThis.OffscreenCanvas = originalGlobals.OffscreenCanvas;
  vi.restoreAllMocks();
});

describe('computeSyncLumaDimensions', () => {
  it('returns even source dimensions for full resolution (targetHeight <= 0)', () => {
    expect(computeSyncLumaDimensions(3840, 2160, 0)).toEqual({ width: 3840, height: 2160 });
    expect(computeSyncLumaDimensions(1920, 1080, -1)).toEqual({ width: 1920, height: 1080 });
  });

  it('downscales 4K 16:9 to 720p preserving aspect ratio', () => {
    expect(computeSyncLumaDimensions(3840, 2160, 720)).toEqual({ width: 1280, height: 720 });
    expect(computeSyncLumaDimensions(3840, 2160, 1080)).toEqual({ width: 1920, height: 1080 });
  });

  it('handles portrait 9:16 video with even width and exact target height', () => {
    const dims = computeSyncLumaDimensions(1080, 1920, 720);
    expect(dims.height).toBe(720);
    expect(dims.width % 2).toBe(0);
    expect(dims.width).toBe(404);
  });

  it('forces odd source and target dimensions to even numbers >= 2', () => {
    expect(computeSyncLumaDimensions(1921, 1081, 0)).toEqual({ width: 1920, height: 1080 });
    const downscaled = computeSyncLumaDimensions(1001, 1501, 721);
    expect(downscaled.height).toBe(720);
    expect(downscaled.width % 2).toBe(0);
    expect(downscaled.width).toBeGreaterThanOrEqual(2);
    expect(computeSyncLumaDimensions(1, 1, 720)).toEqual({ width: 2, height: 2 });
    expect(computeSyncLumaDimensions(100, 10000, 100)).toEqual({ width: 2, height: 100 });
  });

  it('does not upscale when source height is smaller than or equal to targetHeight', () => {
    expect(computeSyncLumaDimensions(640, 480, 720)).toEqual({ width: 640, height: 480 });
    expect(computeSyncLumaDimensions(1280, 720, 720)).toEqual({ width: 1280, height: 720 });
  });
});

describe('rgbaToLuma', () => {
  it('computes exact BT.601/709 integer luma for black, white, and pure R/G/B', () => {
    const rgba = new Uint8ClampedArray([
      0, 0, 0, 255,       // black -> 0
      255, 255, 255, 255, // white -> 255
      255, 0, 0, 255,     // red -> (77 * 255) >> 8 = 76
      0, 255, 0, 255,     // green -> (150 * 255) >> 8 = 149
      0, 0, 255, 128,     // blue -> (29 * 255) >> 8 = 28 (alpha ignored)
    ]);

    const luma = rgbaToLuma(rgba, 5, 1);
    expect(luma).toBeInstanceOf(Uint8Array);
    expect(Array.from(luma)).toEqual([0, 255, 76, 149, 28]);
  });

  it('converts an arbitrary rectangle from Uint8Array', () => {
    const width = 3;
    const height = 2;
    const rgba = new Uint8Array([
      10, 20, 30, 255,
      40, 50, 60, 255,
      70, 80, 90, 255,
      100, 110, 120, 0,
      130, 140, 150, 200,
      200, 100, 50, 255,
    ]);

    const luma = rgbaToLuma(rgba, width, height);
    expect(luma.length).toBe(width * height);
    for (let i = 0; i < width * height; i += 1) {
      const p = i * 4;
      const expected = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2]) >> 8;
      expect(luma[i]).toBe(expected);
    }
  });

  it('handles empty dimensions and throws on truncated RGBA buffers', () => {
    expect(rgbaToLuma(new Uint8Array(0), 0, 0).length).toBe(0);
    expect(() => rgbaToLuma(new Uint8Array(4), 2, 2)).toThrow(RangeError);
  });
});

describe('selectSyncWindowSampleRanges', () => {
  it('rewinds to the last keyframe at or before startMs and ends before endMs', () => {
    // 100 samples at 100ms intervals (0..9900ms), keyframe every 10 samples (every 1000ms).
    const samples = makeSamples(100, 100, 10);
    const ranges = selectSyncWindowSampleRanges(samples, 0, 1000, [
      { startMs: 2300, endMs: 2800 },
    ]);

    expect(ranges).toEqual([
      {
        windowIndex: 0,
        keyIndex: 20, // 2000ms sync sample
        lastIndex: 27, // 2700ms (< 2800ms)
        startMs: 2300,
        endMs: 2800,
      },
    ]);
  });

  it('handles non-zero firstCts, high timescales, and B-frame CTS ordering', () => {
    // 90kHz timescale, 3000 ticks/frame (~33.333ms), firstCts = 90000
    const firstCts = 90000;
    const timescale = 90000;
    const samples = [
      { cts: firstCts + 0, is_sync: true },      // 0ms
      { cts: firstCts + 9000, is_sync: false },  // 100ms (B-ref)
      { cts: firstCts + 3000, is_sync: false },  // 33.33ms
      { cts: firstCts + 6000, is_sync: false },  // 66.67ms
      { cts: firstCts + 18000, is_sync: true },  // 200ms
      { cts: firstCts + 27000, is_sync: false }, // 300ms (B-ref >= endMs)
      { cts: firstCts + 21000, is_sync: false }, // 233.33ms (< endMs)
      { cts: firstCts + 24000, is_sync: false }, // 266.67ms (< endMs)
    ];

    const ranges = selectSyncWindowSampleRanges(samples, firstCts, timescale, [
      { startMs: 210, endMs: 280 },
    ]);

    expect(ranges).toEqual([
      {
        windowIndex: 0,
        keyIndex: 4, // 200ms sync
        lastIndex: 7, // 266.67ms appears after the 300ms B-ref in decode order
        startMs: 210,
        endMs: 280,
      },
    ]);
  });

  it('selects multiple disjoint windows and merges overlapping or duplicate windows', () => {
    const samples = makeSamples(100, 100, 10);
    const ranges = selectSyncWindowSampleRanges(samples, 0, 1000, [
      { startMs: 6200, endMs: 6700 }, // unsorted window 0
      { startMs: 1200, endMs: 1800 }, // window 1
      { startMs: 1500, endMs: 2200 }, // overlaps window 1
      { startMs: 1200, endMs: 1800 }, // duplicate of window 1
    ]);

    expect(ranges).toEqual([
      {
        windowIndex: 1,
        keyIndex: 10,
        lastIndex: 21,
        startMs: 1200,
        endMs: 2200,
      },
      {
        windowIndex: 0,
        keyIndex: 60,
        lastIndex: 66,
        startMs: 6200,
        endMs: 6700,
      },
    ]);
  });

  it('ignores empty, inverted, and out-of-range windows', () => {
    const samples = makeSamples(30, 100, 10); // 0..2900ms

    expect(selectSyncWindowSampleRanges([], 0, 1000, [{ startMs: 0, endMs: 1000 }])).toEqual([]);
    expect(selectSyncWindowSampleRanges(samples, 0, 1000, [])).toEqual([]);

    const ranges = selectSyncWindowSampleRanges(samples, 0, 1000, [
      { startMs: 1000, endMs: 1000 },   // zero-width
      { startMs: 2000, endMs: 1500 },   // inverted
      { startMs: -1000, endMs: -100 },  // before start
      { startMs: 5000, endMs: 6000 },   // after end
      { startMs: 510, endMs: 590 },     // gap between 500ms and 600ms samples
      { startMs: 1100, endMs: 1400 },   // valid: samples 11..13
    ]);

    expect(ranges).toEqual([
      {
        windowIndex: 5,
        keyIndex: 10,
        lastIndex: 13,
        startMs: 1100,
        endMs: 1400,
      },
    ]);
  });
});

describe('runBrowserAutoSync', () => {
  it('rejects immediately with AbortError when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const beginAutoSync = vi.fn();
    const engine = makeMockEngine({ beginAutoSync });
    const progressEvents: SyncProgress[] = [];

    await expect(
      runBrowserAutoSync(
        new File([new Uint8Array(16)], 'clip.mp4'),
        DEFAULT_SYNC_SETTINGS,
        0,
        5000,
        engine,
        (p) => progressEvents.push(p),
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(beginAutoSync).not.toHaveBeenCalled();
    expect(progressEvents.at(-1)?.stage).toBe('cancelled');
  });

  it('reports error when engine auto-sync methods are unavailable', async () => {
    const engine = makeMockEngine();
    const progressEvents: SyncProgress[] = [];

    await expect(
      runBrowserAutoSync(
        new File([new Uint8Array(16)], 'clip.mp4'),
        DEFAULT_SYNC_SETTINGS,
        0,
        5000,
        engine,
        (p) => progressEvents.push(p)
      )
    ).rejects.toThrow(/auto-sync/i);

    expect(progressEvents.at(-1)?.stage).toBe('error');
  });

  it('decodes only sync window keyframes/samples, jumps frameNo across windows, and closes every VideoFrame', async () => {
    // 90 frames at 30fps = 3000ms; keyframes every 15 frames (0, 500, 1000, 1500, 2000, 2500ms).
    const file = createSyntheticMp4File(90, 30, 15, 160, 120);

    const closedFrames: number[] = [];
    const decodedTimestampsUs: number[] = [];

    class MockEncodedVideoChunk {
      readonly type: 'key' | 'delta';
      readonly timestamp: number;
      readonly duration: number;
      readonly byteLength: number;
      constructor(init: { type: 'key' | 'delta'; timestamp: number; duration?: number; data: BufferSource }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.duration = init.duration ?? 0;
        this.byteLength = init.data.byteLength;
      }
    }

    class MockVideoFrame {
      readonly timestamp: number;
      readonly displayWidth = 160;
      readonly displayHeight = 120;
      closed = false;
      constructor(timestamp: number) {
        this.timestamp = timestamp;
      }
      close(): void {
        if (!this.closed) {
          this.closed = true;
          closedFrames.push(this.timestamp);
        }
      }
    }

    class MockVideoDecoder {
      static async isConfigSupported(): Promise<{ supported: boolean }> {
        return { supported: true };
      }
      state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured';
      decodeQueueSize = 0;
      private readonly output: (frame: VideoFrame) => void;
      constructor(init: { output: (frame: VideoFrame) => void; error: (err: unknown) => void }) {
        this.output = init.output;
      }
      configure(): void {
        this.state = 'configured';
      }
      decode(chunk: EncodedVideoChunk): void {
        decodedTimestampsUs.push(chunk.timestamp);
        this.output(new MockVideoFrame(chunk.timestamp) as unknown as VideoFrame);
      }
      async flush(): Promise<void> {}
      close(): void {
        this.state = 'closed';
      }
    }

    class MockOffscreenCanvas {
      readonly width: number;
      readonly height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext(): OffscreenCanvasRenderingContext2D {
        const pixels = new Uint8ClampedArray(this.width * this.height * 4);
        for (let i = 0; i < pixels.length; i += 4) {
          pixels[i] = 100;
          pixels[i + 1] = 150;
          pixels[i + 2] = 200;
          pixels[i + 3] = 255;
        }
        return {
          drawImage: () => {},
          getImageData: () => ({ data: pixels, width: this.width, height: this.height }),
        } as unknown as OffscreenCanvasRenderingContext2D;
      }
    }

    globalThis.EncodedVideoChunk = MockEncodedVideoChunk as unknown as typeof EncodedVideoChunk;
    globalThis.VideoFrame = MockVideoFrame as unknown as typeof VideoFrame;
    globalThis.VideoDecoder = MockVideoDecoder as unknown as typeof VideoDecoder;
    globalThis.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;

    const fedFrames: Array<{ frameNo: number; timestampUs: number; width: number; height: number; luma0: number }> = [];
    const expectedPoints: SyncPointResult[] = [
      { timestampMs: 700, offsetMs: -12.5, cost: 0.2 },
      { timestampMs: 2200, offsetMs: -11.8, cost: 0.25 },
    ];
    const expectedChart = emptyChart();

    const engine = makeMockEngine({
      beginAutoSync: vi.fn(async () => ({
        syncPointsMs: [700, 2200],
        rangesMs: [
          { startMs: 600, endMs: 800 },   // keyframe at 500ms (idx 15), last < 800ms is 767ms (idx 23)
          { startMs: 2100, endMs: 2300 }, // keyframe at 2000ms (idx 60), last < 2300ms is 2267ms (idx 68)
        ],
        targetHeight: 60,
        everyNthFrame: 2,
      })),
      feedAutoSyncFrame: vi.fn(async (frameNo, timestampUs, width, height, luma) => {
        fedFrames.push({ frameNo, timestampUs, width, height, luma0: luma[0] });
      }),
      finishAutoSync: vi.fn(async () => ({
        points: expectedPoints,
        chart: expectedChart,
      })),
    });

    const progressEvents: SyncProgress[] = [];
    const result = await runBrowserAutoSync(
      file,
      DEFAULT_SYNC_SETTINGS,
      0,
      3000,
      engine,
      (p) => progressEvents.push(p)
    );

    expect(result).toEqual({ points: expectedPoints, chart: expectedChart });

    // Only 9 samples from window 0 (idx 15..23) + 9 samples from window 1 (idx 60..68) decoded = 18 of 90.
    expect(decodedTimestampsUs.length).toBe(18);
    expect(closedFrames.length).toBe(18);

    // Window 0 has 6 frames in [600, 800) -> everyNthFrame=2 analyzes 3 frames (600, 667, 733ms).
    // Window 1 has 6 frames in [2100, 2300) -> everyNthFrame=2 analyzes 3 frames (2100, 2167, 2233ms).
    expect(fedFrames.length).toBe(6);
    expect(fedFrames.map((f) => f.frameNo)).toEqual([1, 2, 3, 14, 15, 16]);
    expect(fedFrames[0].width).toBe(80);
    expect(fedFrames[0].height).toBe(60);
    expect(fedFrames[0].luma0).toBe((77 * 100 + 150 * 150 + 29 * 200) >> 8);

    expect(progressEvents.some((p) => p.stage === 'decoding')).toBe(true);
    expect(progressEvents.some((p) => p.stage === 'analyzing')).toBe(true);
    expect(progressEvents.some((p) => p.stage === 'solving')).toBe(true);
    expect(progressEvents.at(-1)?.stage).toBe('done');
    expect(progressEvents.at(-1)?.percent).toBe(100);
  });

  it('aborts cleanly mid-decode and closes queued frames', async () => {
    const file = createSyntheticMp4File(60, 30, 15, 160, 120);
    const controller = new AbortController();
    const closedFrames: number[] = [];

    class MockEncodedVideoChunk {
      readonly type: 'key' | 'delta';
      readonly timestamp: number;
      constructor(init: { type: 'key' | 'delta'; timestamp: number }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
      }
    }

    class MockVideoFrame {
      readonly timestamp: number;
      closed = false;
      constructor(timestamp: number) {
        this.timestamp = timestamp;
      }
      close(): void {
        if (!this.closed) {
          this.closed = true;
          closedFrames.push(this.timestamp);
        }
      }
    }

    let decoderClosed = false;
    class MockVideoDecoder {
      static async isConfigSupported(): Promise<{ supported: boolean }> {
        return { supported: true };
      }
      state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured';
      decodeQueueSize = 0;
      private readonly output: (frame: VideoFrame) => void;
      constructor(init: { output: (frame: VideoFrame) => void }) {
        this.output = init.output;
      }
      configure(): void {
        this.state = 'configured';
      }
      decode(chunk: EncodedVideoChunk): void {
        this.output(new MockVideoFrame(chunk.timestamp) as unknown as VideoFrame);
      }
      async flush(): Promise<void> {}
      close(): void {
        this.state = 'closed';
        decoderClosed = true;
      }
    }

    class MockOffscreenCanvas {
      readonly width: number;
      readonly height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext(): OffscreenCanvasRenderingContext2D {
        const pixels = new Uint8ClampedArray(this.width * this.height * 4);
        return {
          drawImage: () => {},
          getImageData: () => ({ data: pixels, width: this.width, height: this.height }),
        } as unknown as OffscreenCanvasRenderingContext2D;
      }
    }

    globalThis.EncodedVideoChunk = MockEncodedVideoChunk as unknown as typeof EncodedVideoChunk;
    globalThis.VideoFrame = MockVideoFrame as unknown as typeof VideoFrame;
    globalThis.VideoDecoder = MockVideoDecoder as unknown as typeof VideoDecoder;
    globalThis.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;

    const finishAutoSync = vi.fn();
    const engine = makeMockEngine({
      beginAutoSync: async () => ({
        syncPointsMs: [500],
        rangesMs: [{ startMs: 100, endMs: 1500 }],
        targetHeight: 60,
        everyNthFrame: 1,
      }),
      feedAutoSyncFrame: async () => {
        controller.abort();
      },
      finishAutoSync,
    });

    const progressEvents: SyncProgress[] = [];
    await expect(
      runBrowserAutoSync(
        file,
        DEFAULT_SYNC_SETTINGS,
        0,
        2000,
        engine,
        (p) => progressEvents.push(p),
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(finishAutoSync).not.toHaveBeenCalled();
    expect(decoderClosed).toBe(true);
    expect(closedFrames.length).toBeGreaterThan(0);
    expect(progressEvents.at(-1)?.stage).toBe('cancelled');
  });
});
