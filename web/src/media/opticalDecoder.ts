// SPDX-License-Identifier: GPL-3.0-or-later
// WebCodecs optical frame streaming pipeline for browser Optical Correction.

import type { MP4Sample } from 'mp4box';
import type {
  GyroChartData,
  GyroEngineApi,
  OpticalCorrectionInfo,
  OpticalCorrectionProgress,
  OpticalTrackedPair,
} from '../contracts/types';
import {
  CpuOpticalKlt,
  MAX_POINTS,
  WebGpuOpticalKlt,
  computeTrackedDimensions,
  type OpticalKltTracker,
} from '../gpu/opticalKlt';
import {
  extractCodecDescription,
  getTrakForInfo,
  getVideoTrackMetrics,
  readMoov,
} from './mp4Demux';

const PAIR_BATCH_SIZE = 24;
const PROGRESS_INTERVAL_MS = 150;
const TRACKED_MAX_WIDTH = 960;

function createAbortError(message = 'Optical correction cancelled.'): Error {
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

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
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

function isWebCodecsAvailable(): boolean {
  return (
    typeof VideoDecoder !== 'undefined' &&
    typeof EncodedVideoChunk !== 'undefined' &&
    typeof VideoFrame !== 'undefined'
  );
}

interface LumaCanvas {
  width: number;
  height: number;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  dispose: () => void;
}

function createLumaCanvas(width: number, height: number): LumaCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      return {
        width,
        height,
        ctx,
        dispose: () => {
          canvas.width = 0;
          canvas.height = 0;
        },
      };
    }
  }

  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      return {
        width,
        height,
        ctx,
        dispose: () => {
          canvas.width = 0;
          canvas.height = 0;
        },
      };
    }
  }

  throw new Error('Unable to create a 2D OffscreenCanvas or Canvas context for optical tracking.');
}

/**
 * Converts RGBA8 pixel data into an 8-bit grayscale luma buffer (`0.299 R + 0.587 G + 0.114 B`).
 */
function rgbaToLumaInto(rgba: Uint8ClampedArray, out: Uint8Array, pixelCount: number): void {
  for (let i = 0, p = 0; i < pixelCount; i += 1, p += 4) {
    out[i] = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2] + 128) >> 8;
  }
}

async function selectSupportedDecoderConfig(
  baseConfig: VideoDecoderConfig
): Promise<VideoDecoderConfig> {
  if (typeof VideoDecoder.isConfigSupported !== 'function') {
    return baseConfig;
  }

  const candidates: VideoDecoderConfig[] = [
    { ...baseConfig, hardwareAcceleration: 'prefer-hardware' },
    { ...baseConfig, hardwareAcceleration: 'no-preference' },
  ];

  let lastErr: unknown = null;
  for (const candidate of candidates) {
    try {
      const support = await VideoDecoder.isConfigSupported(candidate);
      if (support.supported) {
        return candidate;
      }
    } catch (err) {
      lastErr = err;
    }
  }

  const detail = lastErr ? ` (${toMessage(lastErr)})` : '';
  throw new Error(
    `This browser cannot decode the source video codec (${baseConfig.codec}${baseConfig.description ? '' : ', missing codec description'})${detail}.`
  );
}

/**
 * Decodes frames across `[trimStartMs, trimEndMs]` via MP4Box + WebCodecs `VideoDecoder`,
 * runs WebGPU pyramidal KLT tracking (with automatic pure-JS CPU fallback), streams tracked
 * feature pairs in batches to the WASM gyro engine, and solves Optical Correction.
 */
export async function runBrowserOpticalCorrection(
  file: File,
  trimStartMs: number,
  trimEndMs: number,
  strength: number,
  perFrame: boolean,
  engine: GyroEngineApi,
  onProgress?: (p: OpticalCorrectionProgress) => void,
  signal?: AbortSignal
): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
  let framesProcessed = 0;
  let totalFrames = 0;
  let lastPercent = 0;
  let lastFps = 0;
  let settled = false;

  const emitProgress = (progress: OpticalCorrectionProgress): void => {
    if (settled) return;
    if (progress.stage === 'done' || progress.stage === 'cancelled' || progress.stage === 'error') {
      settled = true;
    }
    lastPercent = progress.percent;
    framesProcessed = progress.framesProcessed;
    totalFrames = progress.totalFrames;
    lastFps = progress.fps;
    onProgress?.(progress);
  };

  if (signal?.aborted) {
    emitProgress({
      stage: 'cancelled',
      percent: 0,
      framesProcessed: 0,
      totalFrames: 0,
      fps: 0,
      message: 'Optical correction cancelled.',
    });
    throw createAbortError();
  }

  if (
    typeof engine.beginOpticalCorrection !== 'function' ||
    typeof engine.feedOpticalPairs !== 'function' ||
    typeof engine.finishOpticalCorrection !== 'function'
  ) {
    const message = 'The gyro engine does not support browser optical correction.';
    emitProgress({
      stage: 'error',
      percent: 0,
      framesProcessed: 0,
      totalFrames: 0,
      fps: 0,
      message,
    });
    throw new Error(message);
  }

  if (!isWebCodecsAvailable()) {
    const message =
      'This browser does not support WebCodecs VideoDecoder, which is required for optical correction.';
    emitProgress({
      stage: 'error',
      percent: 0,
      framesProcessed: 0,
      totalFrames: 0,
      fps: 0,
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

  let decoderInstance: VideoDecoder | null = null;
  let tracker: OpticalKltTracker | null = null;
  let lumaCanvas: LumaCanvas | null = null;
  const frameQueue: VideoFrame[] = [];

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

  try {
    emitProgress({
      stage: 'decoding',
      percent: 1,
      framesProcessed: 0,
      totalFrames: 0,
      fps: 0,
      message: 'Reading video container metadata…',
    });

    // Step 1: Demux MP4/MOV sample table.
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
    const timescale =
      videoTrackInfo.timescale > 0 ? videoTrackInfo.timescale : videoSamples[0].timescale || 1;

    let firstCts = videoSamples[0].cts;
    let maxPtsMs = 0;
    for (let i = 0; i < videoSamples.length; i += 1) {
      if (videoSamples[i].cts < firstCts) firstCts = videoSamples[i].cts;
    }
    const ptsMsOf = (sample: MP4Sample): number => ((sample.cts - firstCts) / timescale) * 1000;
    for (let i = 0; i < videoSamples.length; i += 1) {
      const endMs = ptsMsOf(videoSamples[i]) + (videoSamples[i].duration / timescale) * 1000;
      if (endMs > maxPtsMs) maxPtsMs = endMs;
    }

    const effectiveStartMs =
      Number.isFinite(trimStartMs) && trimStartMs > 0 ? trimStartMs : 0;
    const effectiveEndMs =
      Number.isFinite(trimEndMs) && trimEndMs > effectiveStartMs ? trimEndMs : maxPtsMs;

    // Locate keyframe pre-roll before trimStartMs and last sample needed for trimEndMs.
    let firstSyncIndex = videoSamples.findIndex((s) => s.is_sync);
    if (firstSyncIndex < 0) firstSyncIndex = 0;

    let keyIndex = -1;
    for (let i = 0; i < videoSamples.length; i += 1) {
      const sample = videoSamples[i];
      if (sample.is_sync && ptsMsOf(sample) <= effectiveStartMs + 0.5) {
        keyIndex = i;
      }
    }
    if (keyIndex < 0) keyIndex = firstSyncIndex;

    let lastIndex = -1;
    let inRangeCount = 0;
    let firstInRangeFrameOffset = 0;
    for (let i = 0; i < videoSamples.length; i += 1) {
      const ptsMs = ptsMsOf(videoSamples[i]);
      if (ptsMs < effectiveStartMs - 0.5) {
        firstInRangeFrameOffset += 1;
      } else if (ptsMs <= effectiveEndMs + 0.5) {
        inRangeCount += 1;
        if (i >= keyIndex) {
          lastIndex = i;
        }
      }
    }

    if (inRangeCount < 2 || lastIndex < keyIndex) {
      throw new Error('The selected trim range does not contain enough video frames to analyze.');
    }

    // Extend lastIndex slightly if B-frames immediately follow in DTS order with PTS still <= effectiveEndMs.
    for (let i = lastIndex + 1; i < videoSamples.length; i += 1) {
      if (ptsMsOf(videoSamples[i]) <= effectiveEndMs + 0.5) {
        lastIndex = i;
      } else if (videoSamples[i].is_sync) {
        break;
      }
    }

    totalFrames = inRangeCount;

    const codedW = videoTrackInfo.video?.width || metrics.width;
    const codedH = videoTrackInfo.video?.height || metrics.height;
    const decoderConfig = await selectSupportedDecoderConfig({
      codec: videoTrackInfo.codec || metrics.codec,
      codedWidth: codedW > 0 ? codedW : undefined,
      codedHeight: codedH > 0 ? codedH : undefined,
      optimizeForLatency: false,
      ...(description ? { description } : {}),
    });
    checkCancelled();

    emitProgress({
      stage: 'tracking',
      percent: 2,
      framesProcessed: 0,
      totalFrames,
      fps: 0,
      message: 'Starting optical feature tracking…',
    });

    const reader = new FileSampleReader(file);
    const expectedFrameIntervalMs = metrics.fps > 1 ? 1000 / metrics.fps : 33.33;
    const gapResetThresholdMs = Math.max(250, expectedFrameIntervalMs * 4);

    let initialized = false;
    let trackedW = 0;
    let trackedH = 0;
    let lumaScratch: Uint8Array | null = null;
    let trackerLabel = 'WebGPU';

    let nextFrameIndex = firstInRangeFrameOffset;
    let prevFrameIndex = -1;
    let prevTsMs = -Infinity;
    let pairBatch: OpticalTrackedPair[] = [];

    const trackingStartMs = nowMs();
    let lastProgressReportMs = trackingStartMs;

    let workerRunning = false;
    let workerPromise: Promise<void> | null = null;
    let decoderError: Error | null = null;

    const flushBatch = async (): Promise<void> => {
      if (pairBatch.length === 0) return;
      const toSend = pairBatch;
      pairBatch = [];
      await engine.feedOpticalPairs!(toSend);
    };

    const ensureInitialized = async (frameW: number, frameH: number): Promise<void> => {
      if (initialized) return;
      const dims = computeTrackedDimensions(frameW, frameH, TRACKED_MAX_WIDTH);
      trackedW = dims.width;
      trackedH = dims.height;

      lumaCanvas = createLumaCanvas(trackedW, trackedH);
      lumaScratch = new Uint8Array(trackedW * trackedH);

      try {
        tracker = await WebGpuOpticalKlt.create(trackedW, trackedH, MAX_POINTS);
        trackerLabel = 'WebGPU';
      } catch {
        tracker = new CpuOpticalKlt(trackedW, trackedH, MAX_POINTS);
        trackerLabel = 'CPU';
      }

      await engine.beginOpticalCorrection!(trackedW, trackedH, effectiveStartMs, effectiveEndMs);
      initialized = true;
    };

    const processFrame = async (frame: VideoFrame): Promise<void> => {
      let frameClosed = false;
      const closeNow = (): void => {
        if (frameClosed) return;
        frameClosed = true;
        try {
          frame.close();
        } catch {
          /* ignore */
        }
      };

      try {
        if (aborted || signal?.aborted || decoderError) return;
        const timestampUs = frame.timestamp;
        if (!Number.isFinite(timestampUs)) return;
        const ptsMs = timestampUs / 1000;

        if (ptsMs < effectiveStartMs - 0.5 || ptsMs > effectiveEndMs + 0.5) {
          return;
        }
        // Guard against duplicate or non-monotonic presentation timestamps.
        if (ptsMs <= prevTsMs + 1e-4) {
          return;
        }

        const srcW = frame.codedWidth > 0 ? frame.codedWidth : (frame.displayWidth || codedW);
        const srcH = frame.codedHeight > 0 ? frame.codedHeight : (frame.displayHeight || codedH);
        await ensureInitialized(srcW, srcH);
        checkCancelled();

        if (!lumaCanvas || !lumaScratch || !tracker) {
          throw new Error('Optical tracker failed to initialize.');
        }

        // Downscale onto reusable canvas and IMMEDIATELY release the hardware VideoFrame.
        lumaCanvas.ctx.drawImage(frame, 0, 0, trackedW, trackedH);
        closeNow();

        const imageData = lumaCanvas.ctx.getImageData(0, 0, trackedW, trackedH);
        rgbaToLumaInto(imageData.data, lumaScratch, trackedW * trackedH);

        const currFrameIndex = nextFrameIndex;
        nextFrameIndex += 1;

        // If there is a discontinuity in timestamps, reset KLT tracks so we don't bridge a cut/gap.
        if (prevFrameIndex >= 0 && ptsMs - prevTsMs > gapResetThresholdMs) {
          tracker.reset();
          prevFrameIndex = -1;
        }

        let tracked: { ids: Uint32Array; coords: Float32Array };
        try {
          tracked = await tracker.pushFrame(lumaScratch);
        } catch (gpuErr) {
          // If WebGPU fails mid-clip (e.g., device lost), fall back seamlessly to CPU KLT.
          if (tracker.backend === 'webgpu') {
            tracker.dispose();
            tracker = new CpuOpticalKlt(trackedW, trackedH, MAX_POINTS);
            trackerLabel = 'CPU';
            prevFrameIndex = -1;
            tracked = await tracker.pushFrame(lumaScratch);
          } else {
            throw gpuErr;
          }
        }
        checkCancelled();

        if (prevFrameIndex >= 0) {
          pairBatch.push({
            frameA: prevFrameIndex,
            tsAMs: prevTsMs,
            frameB: currFrameIndex,
            tsBMs: ptsMs,
            ids: tracked.ids,
            coords: tracked.coords,
          });
          if (pairBatch.length >= PAIR_BATCH_SIZE) {
            await flushBatch();
          }
        }

        prevFrameIndex = currFrameIndex;
        prevTsMs = ptsMs;
        framesProcessed += 1;

        const now = nowMs();
        if (now - lastProgressReportMs >= PROGRESS_INTERVAL_MS || framesProcessed >= totalFrames) {
          lastProgressReportMs = now;
          const elapsedSec = Math.max(0.001, (now - trackingStartMs) / 1000);
          const fps = framesProcessed / elapsedSec;
          const ratio = totalFrames > 0 ? Math.min(1, framesProcessed / totalFrames) : 1;
          const percent = Math.min(90, 2 + ratio * 88);
          emitProgress({
            stage: 'tracking',
            percent,
            framesProcessed,
            totalFrames,
            fps,
            message: `Tracking optical motion (${trackerLabel}) · ${framesProcessed}/${totalFrames} frames…`,
          });
        }
      } finally {
        closeNow();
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
        decoderError ??= toError(err, 'Failed to track decoded video frame.');
      } finally {
        workerRunning = false;
        if (aborted || signal?.aborted || decoderError) {
          closeQueuedFrames();
        }
      }
    };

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
        decoderError ??= new Error(`Video decoding failed during optical correction: ${toMessage(err)}`);
      },
    });

    try {
      decoderInstance.configure(decoderConfig);
    } catch (err) {
      throw new Error(
        `Failed to configure the video decoder (${decoderConfig.codec}): ${toMessage(err)}`
      );
    }

    // Feed compressed MP4 samples sequentially from keyframe pre-roll through trimEndMs.
    for (let i = keyIndex; i <= lastIndex; i += 1) {
      if (decoderError) throw decoderError;
      checkCancelled();

      while (
        !aborted &&
        !signal?.aborted &&
        !decoderError &&
        (decoderInstance.decodeQueueSize >= 6 || frameQueue.length >= 3)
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

    if (!initialized || framesProcessed < 2) {
      throw new Error('Not enough frames were decoded to run optical correction.');
    }

    // Flush any remaining tracked pairs before solving.
    await flushBatch();
    checkCancelled();

    emitProgress({
      stage: 'solving',
      percent: 92,
      framesProcessed,
      totalFrames,
      fps: lastFps,
      message: 'Solving optical rotation correction spline…',
    });

    const result = await engine.finishOpticalCorrection(strength, perFrame);
    checkCancelled();

    emitProgress({
      stage: 'done',
      percent: 100,
      framesProcessed,
      totalFrames,
      fps: lastFps,
      message: 'Optical correction complete.',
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
        fps: lastFps,
        message: 'Optical correction cancelled.',
      });
      throw isAbortError(err) ? err : createAbortError();
    }

    const error = toError(err, 'Optical correction failed.');
    emitProgress({
      stage: 'error',
      percent: lastPercent,
      framesProcessed,
      totalFrames,
      fps: lastFps,
      message: error.message,
    });
    throw error;
  } finally {
    signal?.removeEventListener('abort', handleAbortSignal);
    closeQueuedFrames();
    closeDecoder();
    if (tracker) {
      try {
        tracker.dispose();
      } catch {
        /* ignore */
      }
      tracker = null;
    }
    if (lumaCanvas) {
      try {
        lumaCanvas.dispose();
      } catch {
        /* ignore */
      }
      lumaCanvas = null;
    }
  }
}
