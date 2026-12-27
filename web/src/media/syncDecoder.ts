// SPDX-License-Identifier: GPL-3.0-or-later
import type { MP4Sample } from 'mp4box';
import type {
  GyroChartData,
  GyroEngineApi,
  SyncPointResult,
  SyncProgress,
  SyncSettings,
} from '../contracts/types';
import {
  extractCodecDescription,
  getTrakForInfo,
  getVideoTrackMetrics,
  readMoov,
} from './mp4Demux';

export interface SyncWindowSampleRange {
  windowIndex: number;
  keyIndex: number;
  lastIndex: number;
  startMs: number;
  endMs: number;
}

interface NormalizedWindow {
  windowIndex: number;
  startMs: number;
  endMs: number;
}

interface DecodeGroup {
  keyIndex: number;
  lastIndex: number;
  ranges: SyncWindowSampleRange[];
}

function even(value: number): number {
  if (!Number.isFinite(value) || value <= 2) return 2;
  const rounded = Math.round(value);
  return Math.max(2, rounded - (rounded % 2));
}

function createAbortError(message = 'Auto-sync cancelled.'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

function toError(err: unknown, fallbackMessage: string): Error {
  if (err instanceof Error) return err;
  const message = err === undefined || err === null ? fallbackMessage : String(err);
  return new Error(message);
}

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Bounded-memory reader that slices 4 MiB windows from a `File` on demand.
 */
class FileSampleReader {
  private buffer: Uint8Array | null = null;
  private bufferStart = 0;
  private bufferEnd = 0;

  constructor(
    private readonly file: File,
    private readonly chunkSize = 4 * 1024 * 1024
  ) {}

  async read(offset: number, size: number): Promise<Uint8Array> {
    if (size <= 0) return new Uint8Array(0);
    if (!Number.isFinite(offset) || !Number.isFinite(size) || offset < 0 || offset + size > this.file.size) {
      throw new Error('A video sample points outside the input file.');
    }

    if (this.buffer && offset >= this.bufferStart && offset + size <= this.bufferEnd) {
      const relative = offset - this.bufferStart;
      return this.buffer.subarray(relative, relative + size);
    }

    const sliceEnd = Math.min(this.file.size, Math.max(offset + size, offset + this.chunkSize));
    const data = new Uint8Array(await this.file.slice(offset, sliceEnd).arrayBuffer());
    if (data.byteLength < size) {
      throw new Error('Unexpected end of file while reading a video sample.');
    }

    if (size <= this.chunkSize) {
      this.buffer = data;
      this.bufferStart = offset;
      this.bufferEnd = offset + data.byteLength;
    } else {
      this.buffer = null;
      this.bufferStart = 0;
      this.bufferEnd = 0;
    }
    return data.subarray(0, size);
  }
}

function assertSampleInFile(fileSize: number, sample: MP4Sample): void {
  if (
    !Number.isFinite(sample.offset) ||
    !Number.isFinite(sample.size) ||
    sample.size <= 0 ||
    sample.offset < 0 ||
    sample.offset + sample.size > fileSize
  ) {
    throw new Error('Invalid video sample range in the input file.');
  }
}

/**
 * Computes even, aspect-preserving luma dimensions for sync optical-flow analysis.
 */
export function computeSyncLumaDimensions(
  srcWidth: number,
  srcHeight: number,
  targetHeight: number
): { width: number; height: number } {
  const safeW = Number.isFinite(srcWidth) && srcWidth > 0 ? srcWidth : 2;
  const safeH = Number.isFinite(srcHeight) && srcHeight > 0 ? srcHeight : 2;
  if (!Number.isFinite(targetHeight) || targetHeight <= 0 || safeH <= targetHeight) {
    return { width: even(safeW), height: even(safeH) };
  }
  const height = even(targetHeight);
  const width = even(Math.round(safeW * (height / safeH)));
  return { width, height };
}

/**
 * Converts tightly packed RGBA8 pixels into an 8-bit grayscale luma buffer.
 */
export function rgbaToLuma(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const w = Number.isFinite(width) ? Math.floor(width) : 0;
  const h = Number.isFinite(height) ? Math.floor(height) : 0;
  if (w <= 0 || h <= 0) return new Uint8Array(0);

  const pixelCount = w * h;
  if (rgba.length < pixelCount * 4) {
    throw new RangeError(
      `RGBA buffer length (${rgba.length}) is smaller than expected (${pixelCount * 4}).`
    );
  }

  const luma = new Uint8Array(pixelCount);
  for (let i = 0, p = 0; i < pixelCount; i += 1, p += 4) {
    luma[i] = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2]) >> 8;
  }
  return luma;
}

/**
 * Maps sync time windows `[startMs, endMs)` to MP4 sample index ranges `[keyIndex, lastIndex]`,
 * rewinding each window to the preceding sync sample (`is_sync`) and merging overlapping windows.
 */
export function selectSyncWindowSampleRanges(
  samples: ReadonlyArray<{ cts: number; is_sync: boolean }>,
  firstCts: number,
  timescale: number,
  windowsMs: ReadonlyArray<{ startMs: number; endMs: number }>
): SyncWindowSampleRange[] {
  if (samples.length === 0 || windowsMs.length === 0) return [];

  const safeTimescale = Number.isFinite(timescale) && timescale > 0 ? timescale : 1;
  const safeFirstCts = Number.isFinite(firstCts) ? firstCts : 0;
  const ptsMsOf = (sample: { cts: number }): number =>
    ((sample.cts - safeFirstCts) / safeTimescale) * 1000;

  const normalized: NormalizedWindow[] = [];
  for (let i = 0; i < windowsMs.length; i += 1) {
    const win = windowsMs[i];
    if (
      !win ||
      !Number.isFinite(win.startMs) ||
      !Number.isFinite(win.endMs) ||
      win.endMs <= win.startMs
    ) {
      continue;
    }
    normalized.push({
      windowIndex: i,
      startMs: win.startMs,
      endMs: win.endMs,
    });
  }
  if (normalized.length === 0) return [];

  normalized.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.windowIndex - b.windowIndex);

  const mergedWindows: NormalizedWindow[] = [];
  for (const win of normalized) {
    const prev = mergedWindows[mergedWindows.length - 1];
    if (prev && win.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, win.endMs);
      prev.windowIndex = Math.min(prev.windowIndex, win.windowIndex);
    } else {
      mergedWindows.push({ ...win });
    }
  }

  let firstSyncIndex = samples.findIndex((sample) => sample.is_sync);
  if (firstSyncIndex < 0) firstSyncIndex = 0;

  const results: SyncWindowSampleRange[] = [];
  for (const win of mergedWindows) {
    let keyIndex = -1;
    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i];
      if (sample.is_sync && ptsMsOf(sample) <= win.startMs + 0.5) {
        keyIndex = i;
      }
    }
    if (keyIndex < 0) {
      keyIndex = firstSyncIndex;
    }

    let lastIndex = -1;
    let hasSampleInWindow = false;
    for (let i = keyIndex; i < samples.length; i += 1) {
      const ptsMs = ptsMsOf(samples[i]);
      if (ptsMs < win.endMs - 0.001) {
        lastIndex = i;
        if (ptsMs >= win.startMs - 0.001) {
          hasSampleInWindow = true;
        }
      }
    }

    if (!hasSampleInWindow || lastIndex < keyIndex) {
      continue;
    }

    results.push({
      windowIndex: win.windowIndex,
      keyIndex,
      lastIndex,
      startMs: win.startMs,
      endMs: win.endMs,
    });
  }

  return results;
}

function groupOverlappingSampleRanges(ranges: ReadonlyArray<SyncWindowSampleRange>): DecodeGroup[] {
  const groups: DecodeGroup[] = [];
  for (const range of ranges) {
    const prev = groups[groups.length - 1];
    if (prev && range.keyIndex <= prev.lastIndex) {
      prev.lastIndex = Math.max(prev.lastIndex, range.lastIndex);
      prev.ranges.push(range);
    } else {
      groups.push({
        keyIndex: range.keyIndex,
        lastIndex: range.lastIndex,
        ranges: [range],
      });
    }
  }
  return groups;
}

function isWebCodecsDecodeAvailable(): boolean {
  return (
    typeof VideoDecoder !== 'undefined' &&
    typeof EncodedVideoChunk !== 'undefined' &&
    typeof VideoFrame !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined'
  );
}

/**
 * Decodes only the planned sync windows from an MP4/MOV `File` via WebCodecs,
 * converts frames to downscaled 8-bit luma, and runs Gyroflow auto-sync.
 */
export async function runBrowserAutoSync(
  file: File,
  settings: SyncSettings,
  trimStartMs: number,
  trimEndMs: number,
  engine: GyroEngineApi,
  onProgress: (progress: SyncProgress) => void,
  signal?: AbortSignal
): Promise<{ points: SyncPointResult[]; chart: GyroChartData }> {
  let framesProcessed = 0;
  let totalFrames = 0;
  let currentSyncPointIndex = 0;
  let totalSyncPoints = 0;
  let lastPercent = 0;
  let settled = false;

  const emitProgress = (progress: SyncProgress): void => {
    if (settled) return;
    if (progress.stage === 'done' || progress.stage === 'cancelled' || progress.stage === 'error') {
      settled = true;
    }
    lastPercent = progress.percent;
    framesProcessed = progress.framesProcessed;
    totalFrames = progress.totalFrames;
    currentSyncPointIndex = progress.syncPointIndex;
    totalSyncPoints = progress.totalSyncPoints;
    onProgress(progress);
  };

  if (signal?.aborted) {
    emitProgress({
      stage: 'cancelled',
      percent: 0,
      framesProcessed: 0,
      totalFrames: 0,
      syncPointIndex: 0,
      totalSyncPoints: 0,
      message: 'Auto-sync cancelled.',
    });
    throw createAbortError();
  }

  if (
    typeof engine.beginAutoSync !== 'function' ||
    typeof engine.feedAutoSyncFrame !== 'function' ||
    typeof engine.finishAutoSync !== 'function'
  ) {
    const message = 'The gyro engine does not support browser auto-sync.';
    emitProgress({
      stage: 'error',
      percent: 0,
      framesProcessed: 0,
      totalFrames: 0,
      syncPointIndex: 0,
      totalSyncPoints: 0,
      message,
    });
    throw new Error(message);
  }

  if (!isWebCodecsDecodeAvailable()) {
    const message =
      'This browser does not support WebCodecs VideoDecoder and OffscreenCanvas, which are required for auto-sync.';
    emitProgress({
      stage: 'error',
      percent: 0,
      framesProcessed: 0,
      totalFrames: 0,
      syncPointIndex: 0,
      totalSyncPoints: 0,
      message,
    });
    throw new Error(message);
  }

  let aborted = Boolean(signal?.aborted);
  const handleAbortSignal = (): void => {
    aborted = true;
  };
  signal?.addEventListener('abort', handleAbortSignal, { once: true });

  const checkCancelled = (): void => {
    if (aborted || signal?.aborted) {
      aborted = true;
      throw createAbortError();
    }
  };

  try {
    // Step 1: Plan sync windows from the gyro engine.
    const plan = await engine.beginAutoSync(settings, trimStartMs, trimEndMs);
    checkCancelled();

    totalSyncPoints = plan.rangesMs.length;
    emitProgress({
      stage: 'decoding',
      percent: 2,
      framesProcessed: 0,
      totalFrames: 0,
      syncPointIndex: 0,
      totalSyncPoints,
      message: 'Planning sync windows…',
    });

    // Step 2: Demux MP4 moov and configure WebCodecs VideoDecoder.
    const { mp4, info } = await readMoov(file);
    checkCancelled();

    const metrics = getVideoTrackMetrics(info);
    if (!metrics) {
      throw new Error('No video track was found in the selected file.');
    }
    const videoTrackInfo = metrics.track;
    const videoTrak = getTrakForInfo(mp4, videoTrackInfo.id);
    if (!videoTrak) {
      throw new Error('Unable to locate the video track in the MP4 container.');
    }

    const videoEntry = videoTrak.mdia.minf.stbl.stsd.entries[0];
    const videoSamples = videoTrak.samples;
    if (!videoEntry || !videoSamples || videoSamples.length === 0) {
      throw new Error('The video track does not contain any decodable samples.');
    }

    const description = extractCodecDescription(videoEntry);
    const timescale = videoTrackInfo.timescale > 0 ? videoTrackInfo.timescale : videoSamples[0].timescale || 1;
    let firstCts = videoSamples[0].cts;
    for (const sample of videoSamples) {
      if (sample.cts < firstCts) firstCts = sample.cts;
    }
    const ptsMsOf = (sample: MP4Sample): number => ((sample.cts - firstCts) / timescale) * 1000;

    const decoderConfig: VideoDecoderConfig = {
      codec: videoTrackInfo.codec || metrics.codec,
      codedWidth: metrics.width > 0 ? metrics.width : undefined,
      codedHeight: metrics.height > 0 ? metrics.height : undefined,
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: false,
      ...(description ? { description } : {}),
    };

    if (typeof VideoDecoder.isConfigSupported === 'function') {
      let supported = false;
      try {
        const support = await VideoDecoder.isConfigSupported(decoderConfig);
        supported = Boolean(support.supported);
      } catch (err) {
        throw new Error(`Failed to validate the video decoder configuration (${decoderConfig.codec}): ${toMessage(err)}`);
      }
      if (!supported) {
        throw new Error(
          `This browser cannot decode the source video codec (${decoderConfig.codec}${description ? '' : ', missing codec description'}).`
        );
      }
    }
    checkCancelled();

    // Step 3: Allocate a single reusable OffscreenCanvas for luma downscaling.
    const lumaDims = computeSyncLumaDimensions(metrics.width, metrics.height, plan.targetHeight);
    const canvas = new OffscreenCanvas(lumaDims.width, lumaDims.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Unable to create a 2D OffscreenCanvas context for auto-sync.');
    }

    // Step 4: Decode only the keyframes + samples needed for each sync window.
    const everyNthFrame = Math.max(1, Math.floor(plan.everyNthFrame || 1));
    const selectedRanges = selectSyncWindowSampleRanges(
      videoSamples,
      firstCts,
      timescale,
      plan.rangesMs
    );
    totalSyncPoints = selectedRanges.length;

    let expectedTotalFrames = 0;
    for (const range of selectedRanges) {
      let inWindow = 0;
      for (let i = range.keyIndex; i <= range.lastIndex; i += 1) {
        const ptsMs = ptsMsOf(videoSamples[i]);
        if (ptsMs >= range.startMs - 0.001 && ptsMs < range.endMs - 0.001) {
          inWindow += 1;
        }
      }
      expectedTotalFrames += Math.ceil(inWindow / everyNthFrame);
    }
    totalFrames = expectedTotalFrames;

    emitProgress({
      stage: 'decoding',
      percent: 5,
      framesProcessed: 0,
      totalFrames,
      syncPointIndex: 0,
      totalSyncPoints,
      message: totalSyncPoints > 0 ? 'Decoding sync windows…' : 'No sync frames in range…',
    });

    const reader = new FileSampleReader(file);
    const groups = groupOverlappingSampleRanges(selectedRanges);
    const rangeOrderByWindowIndex = new Map<number, number>();
    selectedRanges.forEach((range, idx) => {
      rangeOrderByWindowIndex.set(range.windowIndex, idx);
    });

    // Consecutive analyzed frames inside a window must have frameNo += 1 so PoseEstimator pairs them;
    // jumping frameNo += 10 between separate windows prevents cross-window pairing.
    let frameNo = 0;
    let activeWindowOrder = -1;
    let windowFrameCounter = 0;

    for (const group of groups) {
      checkCancelled();

      const frameQueue: VideoFrame[] = [];
      let workerRunning = false;
      let workerPromise: Promise<void> | null = null;
      let decoderError: Error | null = null;
      let decoderInstance: VideoDecoder | null = null;

      const closeQueuedFrames = (): void => {
        while (frameQueue.length > 0) {
          const queued = frameQueue.shift();
          if (!queued) continue;
          try {
            queued.close();
          } catch {
            /* ignore */
          }
        }
      };

      const closeDecoder = (): void => {
        if (!decoderInstance) return;
        try {
          if (decoderInstance.state !== 'closed') {
            decoderInstance.close();
          }
        } catch {
          /* ignore */
        }
        decoderInstance = null;
      };

      const processFrame = async (frame: VideoFrame): Promise<void> => {
        try {
          if (aborted || signal?.aborted || decoderError) return;
          const timestampUs = frame.timestamp;
          if (!Number.isFinite(timestampUs)) return;
          const ptsMs = timestampUs / 1000;
          if (ptsMs < -0.01) return;

          let matchedRange: SyncWindowSampleRange | null = null;
          for (const candidate of group.ranges) {
            if (ptsMs >= candidate.startMs - 0.01 && ptsMs < candidate.endMs - 0.001) {
              matchedRange = candidate;
              break;
            }
          }
          if (!matchedRange) return;

          const windowOrder = rangeOrderByWindowIndex.get(matchedRange.windowIndex) ?? 0;
          if (windowOrder !== activeWindowOrder) {
            if (activeWindowOrder !== -1) {
              frameNo += 10;
            }
            activeWindowOrder = windowOrder;
            windowFrameCounter = 0;
          }

          const shouldAnalyze = windowFrameCounter % everyNthFrame === 0;
          windowFrameCounter += 1;
          if (!shouldAnalyze) return;

          frameNo += 1;
          ctx.drawImage(frame, 0, 0, lumaDims.width, lumaDims.height);
          const imageData = ctx.getImageData(0, 0, lumaDims.width, lumaDims.height);
          const luma = rgbaToLuma(imageData.data, lumaDims.width, lumaDims.height);

          checkCancelled();
          await engine.feedAutoSyncFrame!(
            frameNo,
            Math.round(ptsMs * 1000),
            lumaDims.width,
            lumaDims.height,
            luma
          );
          if (aborted || signal?.aborted || decoderError) return;

          framesProcessed += 1;
          const ratio = totalFrames > 0 ? Math.min(1, framesProcessed / totalFrames) : 1;
          const percent = Math.min(82, 5 + ratio * 77);
          const syncPointNumber = windowOrder + 1;
          emitProgress({
            stage: 'analyzing',
            percent,
            framesProcessed,
            totalFrames,
            syncPointIndex: syncPointNumber,
            totalSyncPoints,
            message: `Analyzing sync point ${syncPointNumber}/${totalSyncPoints}…`,
          });
        } finally {
          try {
            frame.close();
          } catch {
            /* ignore */
          }
        }
      };

      const drainQueue = async (): Promise<void> => {
        try {
          while (frameQueue.length > 0) {
            const nextFrame = frameQueue.shift();
            if (!nextFrame) break;
            await processFrame(nextFrame);
            if (aborted || signal?.aborted || decoderError) break;
          }
        } catch (err) {
          decoderError ??= toError(err, 'Failed to process decoded sync frame.');
        } finally {
          workerRunning = false;
          if (aborted || signal?.aborted || decoderError) {
            closeQueuedFrames();
          }
        }
      };

      try {
        decoderInstance = new VideoDecoder({
          output: (frame: VideoFrame) => {
            if (aborted || signal?.aborted || decoderError) {
              try {
                frame.close();
              } catch {
                /* ignore */
              }
              return;
            }
            frameQueue.push(frame);
            if (!workerRunning) {
              workerRunning = true;
              workerPromise = drainQueue();
            }
          },
          error: (err: unknown) => {
            decoderError ??= new Error(`Video decoding failed during auto-sync: ${toMessage(err)}`);
          },
        });

        try {
          decoderInstance.configure(decoderConfig);
        } catch (err) {
          throw new Error(`Failed to configure the video decoder (${decoderConfig.codec}): ${toMessage(err)}`);
        }

        for (let i = group.keyIndex; i <= group.lastIndex; i += 1) {
          if (decoderError) throw decoderError;
          checkCancelled();

          while (
            !aborted &&
            !signal?.aborted &&
            !decoderError &&
            (decoderInstance.decodeQueueSize >= 4 || frameQueue.length >= 2)
          ) {
            await sleep(1);
          }
          if (decoderError) throw decoderError;
          checkCancelled();

          const sample = videoSamples[i];
          assertSampleInFile(file.size, sample);
          const data = await reader.read(sample.offset, sample.size);
          if (decoderError) throw decoderError;
          checkCancelled();

          const chunk = new EncodedVideoChunk({
            type: sample.is_sync ? 'key' : 'delta',
            timestamp: Math.round(ptsMsOf(sample) * 1000),
            duration: Math.max(1, Math.round((sample.duration / timescale) * 1_000_000)),
            data,
          });
          decoderInstance.decode(chunk);
        }

        if (decoderError) throw decoderError;
        checkCancelled();

        await decoderInstance.flush();
        if (decoderError) throw decoderError;
        checkCancelled();

        while (workerRunning && workerPromise) {
          await workerPromise;
          if (decoderError) throw decoderError;
          checkCancelled();
        }
        if (decoderError) throw decoderError;
        checkCancelled();
      } finally {
        closeQueuedFrames();
        closeDecoder();
        if (workerRunning && workerPromise) {
          try {
            await workerPromise;
          } catch {
            /* ignore */
          }
        }
      }
    }

    // Step 5: Solve gyro sync offsets in WASM.
    emitProgress({
      stage: 'solving',
      percent: 86,
      framesProcessed,
      totalFrames,
      syncPointIndex: totalSyncPoints,
      totalSyncPoints,
      message: 'Solving gyro sync offsets…',
    });

    const result = await engine.finishAutoSync();
    checkCancelled();

    // Step 6: Done.
    emitProgress({
      stage: 'done',
      percent: 100,
      framesProcessed,
      totalFrames,
      syncPointIndex: totalSyncPoints,
      totalSyncPoints,
      message: 'Auto-sync complete.',
    });
    return result;
  } catch (err) {
    const wasCancelled = aborted || isAbortError(err) || signal?.aborted === true;
    if (wasCancelled) {
      emitProgress({
        stage: 'cancelled',
        percent: lastPercent,
        framesProcessed,
        totalFrames,
        syncPointIndex: currentSyncPointIndex,
        totalSyncPoints,
        message: 'Auto-sync cancelled.',
      });
      throw isAbortError(err) ? err : createAbortError();
    }

    const error = toError(err, 'Auto-sync failed.');
    emitProgress({
      stage: 'error',
      percent: lastPercent,
      framesProcessed,
      totalFrames,
      syncPointIndex: currentSyncPointIndex,
      totalSyncPoints,
      message: error.message,
    });
    throw error;
  } finally {
    signal?.removeEventListener('abort', handleAbortSignal);
  }
}
