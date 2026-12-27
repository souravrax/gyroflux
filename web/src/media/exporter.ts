// SPDX-License-Identifier: GPL-3.0-or-later
import { ArrayBufferTarget, Muxer, StreamTarget, type MuxerOptions } from 'mp4-muxer';
import type { MP4File, MP4Info, MP4Sample, MP4TrackInfo } from 'mp4box';
import type { ExporterApi } from '../contracts/media';
import type { ExportOptions, ExportProgress, GyroEngineApi } from '../contracts/types';
import type { WebGpuStabilizerApi } from '../contracts/gpu';
import {
  buildVideoEncoderConfig,
  clampTrimRange,
  computeExportEta,
  getExportFormatSpec,
  getMuxerVideoCodec,
} from './codecConfig';
import { encodeRgbaToExr } from './exrEncoder';
import {
  extractAudioSpecificConfig,
  extractCodecDescription,
  getTrakForInfo,
  getVideoTrackMetrics,
  readMoov,
} from './mp4Demux';

// ---------------------------------------------------------------------------
// Save picker typings (File System Access API is not in the default DOM lib)
// ---------------------------------------------------------------------------

interface SaveFilePickerType {
  description?: string;
  accept: Record<string, string[]>;
}

interface SaveFilePickerOptions {
  id?: string;
  suggestedName?: string;
  types?: SaveFilePickerType[];
}

type ShowSaveFilePicker = (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandle>;

interface WindowWithSavePicker extends Window {
  showSaveFilePicker?: ShowSaveFilePicker;
}

interface DirectoryPickerOptions {
  id?: string;
  mode?: 'read' | 'readwrite';
}

interface WindowWithDirectoryPicker extends Window {
  showDirectoryPicker?: (options?: DirectoryPickerOptions) => Promise<FileSystemDirectoryHandle>;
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

// ---------------------------------------------------------------------------
// Output sinks: streaming to disk (File System Access) or in-memory Blob download
// ---------------------------------------------------------------------------

interface StreamExportSink {
  kind: 'stream';
  target: StreamTarget;
  drain(maxPendingBytes?: number): Promise<void>;
  finish(filename: string): Promise<void>;
  abort(): Promise<void>;
}

interface BufferExportSink {
  kind: 'buffer';
  target: ArrayBufferTarget;
  drain(maxPendingBytes?: number): Promise<void>;
  finish(filename: string): Promise<void>;
  abort(): Promise<void>;
}

type ExportSink = StreamExportSink | BufferExportSink;

const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_DISK_BYTES = 8 * 1024 * 1024;

function createStreamSink(writable: FileSystemWritableFileStream): StreamExportSink {
  let writeChain: Promise<void> = Promise.resolve();
  let pendingBytes = 0;
  let writeError: unknown = null;

  const target = new StreamTarget({
    chunked: true,
    chunkSize: STREAM_CHUNK_BYTES,
    onData: (data: Uint8Array, position: number) => {
      if (writeError) return;
      // StreamTarget hands us a freshly allocated ArrayBuffer-backed chunk; queue it for the writable stream.
      const chunk = data as Uint8Array<ArrayBuffer>;
      pendingBytes += chunk.byteLength;
      writeChain = writeChain.then(async () => {
        try {
          if (!writeError) {
            await writable.write({ type: 'write', data: chunk, position });
          }
        } catch (err) {
          writeError = err;
        } finally {
          pendingBytes -= chunk.byteLength;
        }
      });
    },
  });

  return {
    kind: 'stream',
    target,
    async drain(maxPendingBytes = MAX_PENDING_DISK_BYTES) {
      while (pendingBytes > maxPendingBytes) {
        await writeChain;
        if (writeError) throw writeError;
      }
      if (writeError) throw writeError;
    },
    async finish() {
      await writeChain;
      if (writeError) throw writeError;
      await writable.close();
    },
    async abort() {
      try {
        await writable.abort();
      } catch {
        /* ignore */
      }
      try {
        await writeChain;
      } catch {
        /* ignore */
      }
    },
  };
}

function triggerDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined') {
    throw new Error('Cannot download the exported file in this environment.');
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  (document.body ?? document.documentElement).appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function createBufferSink(): BufferExportSink {
  const target = new ArrayBufferTarget();
  return {
    kind: 'buffer',
    target,
    async drain() {
      /* nothing to drain for in-memory target */
    },
    async finish(filename: string) {
      if (!target.buffer) throw new Error('Failed to finalize the MP4 output buffer.');
      const blob = new Blob([target.buffer], { type: 'video/mp4' });
      triggerDownload(blob, filename);
    },
    async abort() {
      /* nothing to release */
    },
  };
}

async function openExportSink(
  filename: string,
  preserveExportPath: boolean
): Promise<{ sink: ExportSink; cancelled: boolean }> {
  const pickerWindow = (typeof window !== 'undefined' ? (window as WindowWithSavePicker) : null);
  const showSaveFilePicker = pickerWindow?.showSaveFilePicker;

  if (pickerWindow && typeof showSaveFilePicker === 'function') {
    let handle: FileSystemFileHandle | null = null;
    try {
      handle = await showSaveFilePicker.call(pickerWindow, {
        ...(preserveExportPath ? { id: 'gyroflux-export' } : {}),
        suggestedName: filename,
        types: [{ description: 'MP4 Video', accept: { 'video/mp4': ['.mp4'] } }],
      });
    } catch (err) {
      if (isAbortError(err)) {
        return { sink: createBufferSink(), cancelled: true };
      }
      handle = null; // picker blocked/unavailable -> fall back to in-memory download
    }

    if (handle) {
      try {
        const writable = await handle.createWritable();
        return { sink: createStreamSink(writable), cancelled: false };
      } catch {
        // Could not open a streaming sink; fall back to ArrayBufferTarget + download.
      }
    }
  }

  return { sink: createBufferSink(), cancelled: false };
}

const DEFAULT_FILE_SUFFIX = '_stabilized';

function makeOutputStem(inputName: string, fileSuffix: string | undefined): string {
  const base = (inputName || 'video')
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '')
    .trim();
  const rawSuffix = typeof fileSuffix === 'string' ? fileSuffix.trim() : '';
  const cleaned = rawSuffix.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '');
  const suffix = cleaned.length > 0 ? cleaned : DEFAULT_FILE_SUFFIX;
  return `${base || 'gyroflux-export'}${suffix}`;
}

function makeOutputFilename(inputName: string, fileSuffix: string | undefined): string {
  return `${makeOutputStem(inputName, fileSuffix)}.mp4`;
}

function clampKeyframeDistanceSec(value: number): number {
  if (!Number.isFinite(value)) return 1.0;
  return Math.min(30, Math.max(0.1, value));
}

// ---------------------------------------------------------------------------
// PNG sequence output sinks: directory on disk or stored ZIP download fallback
// ---------------------------------------------------------------------------

interface PngSequenceSink {
  kind: 'directory' | 'zip';
  writeFrame(frameNumber: number, png: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  abort(): Promise<void>;
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Builds a minimal uncompressed (stored) ZIP archive without external dependencies. */
function buildStoredZip(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  const prepared = entries.map((entry) => {
    const name = encoder.encode(entry.name);
    return { name, data: entry.data, crc: crc32(entry.data) };
  });

  let localSize = 0;
  let centralSize = 0;
  for (const entry of prepared) {
    localSize += 30 + entry.name.length + entry.data.length;
    centralSize += 46 + entry.name.length;
  }
  const out = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(out.buffer);
  let offset = 0;
  const writeU16 = (value: number): void => {
    view.setUint16(offset, value & 0xffff, true);
    offset += 2;
  };
  const writeU32 = (value: number): void => {
    view.setUint32(offset, value >>> 0, true);
    offset += 4;
  };
  const writeBytes = (bytes: Uint8Array): void => {
    out.set(bytes, offset);
    offset += bytes.length;
  };

  const localOffsets: number[] = [];
  for (const entry of prepared) {
    localOffsets.push(offset);
    writeU32(0x04034b50);
    writeU16(20);
    writeU16(0);
    writeU16(0);
    writeU16(dosTime);
    writeU16(dosDate);
    writeU32(entry.crc);
    writeU32(entry.data.length);
    writeU32(entry.data.length);
    writeU16(entry.name.length);
    writeU16(0);
    writeBytes(entry.name);
    writeBytes(entry.data);
  }

  const centralOffset = offset;
  for (let i = 0; i < prepared.length; i += 1) {
    const entry = prepared[i];
    writeU32(0x02014b50);
    writeU16(20);
    writeU16(20);
    writeU16(0);
    writeU16(0);
    writeU16(dosTime);
    writeU16(dosDate);
    writeU32(entry.crc);
    writeU32(entry.data.length);
    writeU32(entry.data.length);
    writeU16(entry.name.length);
    writeU16(0);
    writeU16(0);
    writeU16(0);
    writeU16(0);
    writeU32(0);
    writeU32(localOffsets[i]);
    writeBytes(entry.name);
  }
  const centralActualSize = offset - centralOffset;
  writeU32(0x06054b50);
  writeU16(0);
  writeU16(0);
  writeU16(prepared.length);
  writeU16(prepared.length);
  writeU32(centralActualSize);
  writeU32(centralOffset);
  writeU16(0);
  return out;
}

function sequenceFrameFilename(baseStem: string, frameNumber: number, ext: 'png' | 'exr'): string {
  return `${baseStem}_${String(frameNumber).padStart(5, '0')}.${ext}`;
}

function createDirectorySequenceSink(
  directory: FileSystemDirectoryHandle,
  baseStem: string,
  ext: 'png' | 'exr'
): PngSequenceSink {
  return {
    kind: 'directory',
    async writeFrame(frameNumber: number, bytes: Uint8Array): Promise<void> {
      const filename = sequenceFrameFilename(baseStem, frameNumber, ext);
      const handle = await directory.getFileHandle(filename, { create: true });
      const writable = await handle.createWritable();
      try {
        await writable.write(bytes as Uint8Array<ArrayBuffer>);
        await writable.close();
      } catch (err) {
        try {
          await writable.abort();
        } catch {
          /* ignore */
        }
        throw err;
      }
    },
    async finish(): Promise<void> {
      /* files are already written to the chosen directory */
    },
    async abort(): Promise<void> {
      /* keep any frames already written */
    },
  };
}

function createZipSequenceSink(baseStem: string, ext: 'png' | 'exr'): PngSequenceSink {
  const entries: ZipEntry[] = [];
  return {
    kind: 'zip',
    async writeFrame(frameNumber: number, bytes: Uint8Array): Promise<void> {
      entries.push({ name: sequenceFrameFilename(baseStem, frameNumber, ext), data: bytes });
    },
    async finish(): Promise<void> {
      const zip = buildStoredZip(entries);
      const blob = new Blob([zip.buffer as ArrayBuffer], { type: 'application/zip' });
      triggerDownload(blob, `${baseStem}_${ext}.zip`);
      entries.length = 0;
    },
    async abort(): Promise<void> {
      entries.length = 0;
    },
  };
}

async function openSequenceSink(
  baseStem: string,
  ext: 'png' | 'exr',
  preserveExportPath: boolean
): Promise<{ sink: PngSequenceSink; cancelled: boolean }> {
  const pickerWindow =
    typeof window !== 'undefined' ? (window as WindowWithDirectoryPicker) : null;
  const showDirectoryPicker = pickerWindow?.showDirectoryPicker;

  if (pickerWindow && typeof showDirectoryPicker === 'function') {
    try {
      const directory = await showDirectoryPicker.call(pickerWindow, {
        ...(preserveExportPath ? { id: 'gyroflux-export' } : {}),
        mode: 'readwrite',
      });
      if (directory) {
        return { sink: createDirectorySequenceSink(directory, baseStem, ext), cancelled: false };
      }
    } catch (err) {
      if (isAbortError(err)) {
        return { sink: createZipSequenceSink(baseStem, ext), cancelled: true };
      }
      // Picker blocked/unavailable -> fall back to the ZIP download.
    }
  }

  return { sink: createZipSequenceSink(baseStem, ext), cancelled: false };
}

// ---------------------------------------------------------------------------
// Bounded-memory sample reader
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// AAC pass-through audio planning / muxing
// ---------------------------------------------------------------------------

interface AudioPlan {
  samples: MP4Sample[];
  timescale: number;
  firstCts: number;
  codec: string;
  description?: Uint8Array;
  sampleRate: number;
  channels: number;
}

function planAacAudio(
  mp4: MP4File,
  info: MP4Info,
  includeAudio: boolean,
  trimStartMs: number,
  trimEndMs: number,
  padWithBlack: boolean
): AudioPlan | null {
  if (!includeAudio) return null;
  const audioInfo = info.audioTracks[0];
  if (!audioInfo) return null;

  const trak = getTrakForInfo(mp4, audioInfo.id);
  const entry = trak?.mdia.minf.stbl.stsd.entries[0];
  if (!trak || !entry || entry.type !== 'mp4a') return null;

  const esd = entry.esds?.esd ?? entry.wave?.esds?.esd;
  const oti = esd?.getOTI?.() ?? 0;
  const codec = audioInfo.codec || '';
  const isAac = oti === 0x40 || codec.startsWith('mp4a.40');
  if (!isAac) return null;

  const samples = trak.samples;
  if (!samples || samples.length === 0) return null;

  const timescale = audioInfo.timescale > 0 ? audioInfo.timescale : samples[0].timescale || 1;
  const sampleRate = Math.round(audioInfo.audio?.sample_rate || entry.samplerate || 0);
  const channels = Math.round(audioInfo.audio?.channel_count || entry.channel_count || 0);
  if (!(sampleRate > 0) || !(channels > 0)) return null;

  let firstCts = samples[0].cts;
  for (const sample of samples) {
    if (sample.cts < firstCts) firstCts = sample.cts;
  }

  const selected: MP4Sample[] = [];
  for (const sample of samples) {
    const ptsMs = ((sample.cts - firstCts) / timescale) * 1000;
    const durationMs = (sample.duration / timescale) * 1000;
    if (
      padWithBlack ||
      (ptsMs + durationMs > trimStartMs + 0.001 && ptsMs < trimEndMs - 0.001)
    ) {
      selected.push(sample);
    }
  }
  if (selected.length === 0) return null;

  return {
    samples: selected,
    timescale,
    firstCts,
    codec: codec.startsWith('mp4a.40') ? codec : 'mp4a.40.2',
    description: extractAudioSpecificConfig(entry),
    sampleRate,
    channels,
  };
}

function assertSampleInFile(fileSize: number, sample: MP4Sample, kind: string): void {
  if (
    !Number.isFinite(sample.offset) ||
    !Number.isFinite(sample.size) ||
    sample.size <= 0 ||
    sample.offset < 0 ||
    sample.offset + sample.size > fileSize
  ) {
    throw new Error(`Invalid ${kind} sample range in the input file.`);
  }
}

async function muxAudioPlan(
  file: File,
  muxer: Muxer<StreamTarget> | Muxer<ArrayBufferTarget>,
  plan: AudioPlan,
  trimStartMs: number
): Promise<void> {
  for (const sample of plan.samples) {
    assertSampleInFile(file.size, sample, 'audio');
  }

  let meta: EncodedAudioChunkMetadata | undefined;
  if (plan.description && plan.description.byteLength > 0) {
    meta = {
      decoderConfig: {
        codec: plan.codec,
        description: plan.description,
        numberOfChannels: plan.channels,
        sampleRate: plan.sampleRate,
      },
    };
  }

  let first = true;
  let i = 0;
  const maxRunBytes = 1024 * 1024;

  while (i < plan.samples.length) {
    let j = i + 1;
    let runEnd = plan.samples[i].offset + plan.samples[i].size;
    while (j < plan.samples.length) {
      const next = plan.samples[j];
      if (next.offset !== runEnd) break;
      if (runEnd - plan.samples[i].offset + next.size > maxRunBytes) break;
      runEnd += next.size;
      j += 1;
    }

    const start = plan.samples[i].offset;
    const bytes = new Uint8Array(await file.slice(start, runEnd).arrayBuffer());
    if (bytes.byteLength < runEnd - start) {
      throw new Error('Unexpected end of file while reading audio samples.');
    }

    let cursor = 0;
    for (let k = i; k < j; k += 1) {
      const sample = plan.samples[k];
      const data = bytes.subarray(cursor, cursor + sample.size);
      cursor += sample.size;

      const ptsMs = ((sample.cts - plan.firstCts) / plan.timescale) * 1000;
      const durationMs = Math.max(0.001, (sample.duration / plan.timescale) * 1000);
      const startMs = Math.max(ptsMs, trimStartMs);
      const timestampUs = Math.max(0, Math.round((startMs - trimStartMs) * 1000));
      const durationUs = Math.max(1, Math.round(durationMs * 1000));

      muxer.addAudioChunkRaw(
        data.slice(),
        'key',
        timestampUs,
        durationUs,
        first && meta ? meta : undefined
      );
      first = false;
    }
    i = j;
  }
}

// ---------------------------------------------------------------------------
// Exporter
// ---------------------------------------------------------------------------

class ExportCancelledError extends Error {
  constructor() {
    super('Export cancelled');
    this.name = 'ExportCancelledError';
  }
}

function isWebCodecsAvailable(requireEncoder: boolean): boolean {
  return (
    typeof VideoDecoder !== 'undefined' &&
    (!requireEncoder || typeof VideoEncoder !== 'undefined') &&
    typeof VideoFrame !== 'undefined' &&
    typeof EncodedVideoChunk !== 'undefined'
  );
}

export class WebCodecsExporter implements ExporterApi {
  async exportVideo(
    file: File,
    options: ExportOptions,
    engine: GyroEngineApi,
    gpu: WebGpuStabilizerApi,
    onProgress: (progress: ExportProgress) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const formatSpec = getExportFormatSpec(options.codec);
    if (!formatSpec.browserEncodable) {
      const message =
        `${formatSpec.name} encoding is not supported by browser WebCodecs. ` +
        'Export a .gyroflow project file to render in Desktop Gyroflow, or choose H.264/AVC, H.265/HEVC, AV1, VP9, EXR Sequence, or PNG Sequence.';
      onProgress({ frame: 0, totalFrames: 0, percent: 0, fps: 0, etaSeconds: 0, stage: 'error', error: message });
      throw new Error(message);
    }

    const isExrSequence = options.codec === 'exr_sequence';
    const isPngSequence = options.codec === 'png_sequence';
    const isImageSequence = isPngSequence || isExrSequence;
    if (!isWebCodecsAvailable(!isImageSequence)) {
      const message = isImageSequence
        ? `This browser does not support WebCodecs video decoding (VideoDecoder), which is required for ${formatSpec.name} export. ` +
          'Please use a recent Chromium-based browser (Chrome or Edge) to export.'
        : 'This browser does not support WebCodecs video encoding/decoding (VideoEncoder/VideoDecoder). ' +
          'Please use a recent Chromium-based browser (Chrome or Edge) to export.';
      onProgress({ frame: 0, totalFrames: 0, percent: 0, fps: 0, etaSeconds: 0, stage: 'error', error: message });
      throw new Error(message);
    }

    if (signal?.aborted) {
      onProgress({ frame: 0, totalFrames: 0, percent: 0, fps: 0, etaSeconds: 0, stage: 'cancelled' });
      return;
    }

    const baseStem = makeOutputStem(file.name, options.fileSuffix);
    const outputFilename = `${baseStem}.mp4`;
    const preserveExportPath = Boolean(options.preserveExportPath);
    let sink: ExportSink | null = null;
    let pngSink: PngSequenceSink | null = null;
    if (isImageSequence) {
      const seqResult = await openSequenceSink(
        baseStem,
        isExrSequence ? 'exr' : 'png',
        preserveExportPath
      );
      if (seqResult.cancelled) {
        onProgress({ frame: 0, totalFrames: 0, percent: 0, fps: 0, etaSeconds: 0, stage: 'cancelled' });
        return;
      }
      pngSink = seqResult.sink;
    } else {
      const sinkResult = await openExportSink(outputFilename, preserveExportPath);
      if (sinkResult.cancelled) {
        onProgress({ frame: 0, totalFrames: 0, percent: 0, fps: 0, etaSeconds: 0, stage: 'cancelled' });
        return;
      }
      sink = sinkResult.sink;
    }

    let aborted = Boolean(signal?.aborted);
    const handleAbortSignal = () => {
      aborted = true;
    };
    signal?.addEventListener('abort', handleAbortSignal, { once: true });

    let totalFrames = 0;
    let encodedFrames = 0;
    let lastReport: ExportProgress = {
      frame: 0,
      totalFrames: 0,
      percent: 0,
      fps: 0,
      etaSeconds: 0,
      stage: 'preparing',
    };
    const report = (progress: ExportProgress): void => {
      lastReport = progress;
      onProgress(progress);
    };

    let encoder: VideoEncoder | null = null;
    let decoder: VideoDecoder | null = null;
    let pipelineError: Error | null = null;
    let sinkSettled = isImageSequence;
    let pngSinkSettled = !isImageSequence;

    const queue: VideoFrame[] = [];
    let pendingFrames = 0;
    let workerRunning = false;
    let workerPromise: Promise<void> | null = null;

    const closeQueuedFrames = (): void => {
      while (queue.length > 0) {
        const frame = queue.shift();
        if (!frame) continue;
        try {
          frame.close();
        } catch {
          /* ignore */
        }
      }
      pendingFrames = 0;
    };

    const closeCodecs = (): void => {
      if (encoder) {
        try {
          if (encoder.state !== 'closed') encoder.close();
        } catch {
          /* ignore */
        }
        encoder = null;
      }
      if (decoder) {
        try {
          if (decoder.state !== 'closed') decoder.close();
        } catch {
          /* ignore */
        }
        decoder = null;
      }
    };

    const checkCancelled = (): void => {
      if (pipelineError) throw pipelineError;
      if (aborted || signal?.aborted) {
        aborted = true;
        throw new ExportCancelledError();
      }
    };

    try {
      checkCancelled();

      // ---- Demux metadata (bounded chunked read via mp4box) ----
      const { mp4, info } = await readMoov(file);
      checkCancelled();

      const metrics = getVideoTrackMetrics(info);
      if (!metrics) throw new Error('No video track was found in the selected file.');
      const videoTrackInfo = metrics.track;
      const videoTrak = getTrakForInfo(mp4, videoTrackInfo.id);
      if (!videoTrak) throw new Error('Unable to locate the video track in the MP4 container.');

      const videoEntry = videoTrak.mdia.minf.stbl.stsd.entries[0];
      const videoSamples = videoTrak.samples;
      if (!videoEntry || !videoSamples || videoSamples.length === 0) {
        throw new Error('The video track does not contain any decodable samples.');
      }

      const description = extractCodecDescription(videoEntry);
      const timescale = videoTrackInfo.timescale > 0 ? videoTrackInfo.timescale : videoSamples[0].timescale || 1;
      const fps = metrics.fps;

      let videoFirstCts = videoSamples[0].cts;
      for (const sample of videoSamples) {
        if (sample.cts < videoFirstCts) videoFirstCts = sample.cts;
      }
      const ptsMsOf = (sample: MP4Sample): number => ((sample.cts - videoFirstCts) / timescale) * 1000;

      let durationMs = metrics.durationMs;
      if (!(durationMs > 0)) {
        let maxEndMs = 0;
        for (const sample of videoSamples) {
          const endMs = ptsMsOf(sample) + (sample.duration / timescale) * 1000;
          if (endMs > maxEndMs) maxEndMs = endMs;
        }
        durationMs = maxEndMs;
      }
      if (!(durationMs > 0)) {
        throw new Error('Unable to determine the duration of the selected video.');
      }

      const trimDisabled = Boolean(options.preserveOtherTracks);
      const requestedStartMs = trimDisabled ? 0 : options.trimStartMs;
      const requestedEndMs = trimDisabled
        ? durationMs
        : options.trimEndMs > 0
          ? options.trimEndMs
          : durationMs;
      const trim = clampTrimRange(requestedStartMs, requestedEndMs, durationMs);
      const trimStartMs = trim.startMs;
      const trimEndMs = trim.endMs;
      if (!(trimEndMs - trimStartMs > 0.0005)) {
        throw new Error('The selected trim range is empty or invalid.');
      }

      const padWithBlack = !trimDisabled && Boolean(options.padWithBlack);

      let keyIndex = -1;
      let lastIndex = -1;
      if (padWithBlack) {
        // Rendering the whole clip keeps the original timeline; frames outside the trim are black.
        keyIndex = videoSamples.findIndex((sample) => sample.is_sync);
        if (keyIndex < 0) keyIndex = 0;
        lastIndex = videoSamples.length - 1;
      } else {
        // Start decoding from the last keyframe at/before trimStartMs so B/P-frames decode cleanly.
        for (let i = 0; i < videoSamples.length; i += 1) {
          const sample = videoSamples[i];
          if (sample.is_sync && ptsMsOf(sample) <= trimStartMs + 0.5) keyIndex = i;
        }
        if (keyIndex < 0) {
          keyIndex = videoSamples.findIndex((sample) => sample.is_sync);
          if (keyIndex < 0) keyIndex = 0;
        }

        for (let i = keyIndex; i < videoSamples.length; i += 1) {
          if (ptsMsOf(videoSamples[i]) < trimEndMs - 0.001) lastIndex = i;
        }
      }

      let inRangeFrames = 0;
      if (lastIndex >= keyIndex) {
        for (let i = keyIndex; i <= lastIndex; i += 1) {
          const ptsMs = ptsMsOf(videoSamples[i]);
          if (padWithBlack) {
            if (ptsMs >= -0.001 && ptsMs < durationMs + 0.001) inRangeFrames += 1;
          } else if (ptsMs >= trimStartMs - 0.001 && ptsMs < trimEndMs - 0.001) {
            inRangeFrames += 1;
          }
        }
      }
      if (lastIndex < keyIndex || inRangeFrames === 0) {
        throw new Error('No video frames fall within the selected trim range.');
      }
      totalFrames = inRangeFrames;

      // ---- Codec configuration + support checks ----
      let encoderConfig: VideoEncoderConfig | null = null;
      let outWidth: number;
      let outHeight: number;
      if (isImageSequence) {
        outWidth = Math.max(2, Math.round(Number.isFinite(options.width) ? options.width : 1920));
        outHeight = Math.max(2, Math.round(Number.isFinite(options.height) ? options.height : 1080));
      } else {
        encoderConfig = buildVideoEncoderConfig(options, fps);
        outWidth = encoderConfig.width;
        outHeight = encoderConfig.height;
      }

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
          const result = await VideoDecoder.isConfigSupported(decoderConfig);
          supported = Boolean(result.supported);
        } catch (err) {
          throw new Error(`Failed to validate the video decoder configuration (${decoderConfig.codec}): ${toMessage(err)}`);
        }
        if (!supported) {
          throw new Error(
            `This browser cannot decode the source video codec (${decoderConfig.codec}${description ? '' : ', missing codec description'}).`
          );
        }
      }

      if (encoderConfig && typeof VideoEncoder.isConfigSupported === 'function') {
        let supported = false;
        try {
          const result = await VideoEncoder.isConfigSupported(encoderConfig);
          supported = Boolean(result.supported);
        } catch (err) {
          throw new Error(`Failed to validate the export encoder configuration (${encoderConfig.codec}): ${toMessage(err)}`);
        }
        if (!supported) {
          throw new Error(
            `This browser cannot encode ${options.codec.toUpperCase()} at ${outWidth}x${outHeight}@${Math.round(fps)} fps ` +
              `(${encoderConfig.codec}). Try a lower resolution/frame rate or a different codec.`
          );
        }
      }

      checkCancelled();

      // ---- Audio pass-through (AAC only) ----
      const audioPlan = isImageSequence
        ? null
        : planAacAudio(mp4, info, Boolean(options.includeAudio), trimStartMs, trimEndMs, padWithBlack);

      // ---- Muxer ----
      let muxer: Muxer<StreamTarget> | Muxer<ArrayBufferTarget> | null = null;
      if (!isImageSequence && sink) {
        const videoMuxerOptions: NonNullable<MuxerOptions<StreamTarget>['video']> = {
          codec: getMuxerVideoCodec(options.codec),
          width: outWidth,
          height: outHeight,
          frameRate: fps,
        };
        const audioMuxerOptions: MuxerOptions<StreamTarget>['audio'] = audioPlan
          ? { codec: 'aac', numberOfChannels: audioPlan.channels, sampleRate: audioPlan.sampleRate }
          : undefined;

        if (sink.kind === 'stream') {
          muxer = new Muxer({
            target: sink.target,
            video: videoMuxerOptions,
            audio: audioMuxerOptions,
            fastStart: false,
            firstTimestampBehavior: 'cross-track-offset',
          });
        } else {
          muxer = new Muxer({
            target: sink.target,
            video: videoMuxerOptions,
            audio: audioMuxerOptions,
            fastStart: 'in-memory',
            firstTimestampBehavior: 'cross-track-offset',
          });
        }
      }

      report({
        frame: 0,
        totalFrames,
        percent: 0,
        fps: 0,
        etaSeconds: 0,
        stage: 'preparing',
      });

      // ---- Encoder setup ----
      const trimStartUs = Math.round(trimStartMs * 1000);
      const outputOffsetUs = padWithBlack ? 0 : trimStartUs;
      const keyFrameInterval = Math.max(
        1,
        Math.round(fps * clampKeyframeDistanceSec(options.keyframeDistanceSec))
      );
      let encodeStart = 0;

      const handleEncodedChunk = (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void => {
        if (aborted || pipelineError) return;
        if (!muxer) return;
        try {
          const timestamp = Math.max(0, Math.round(chunk.timestamp - outputOffsetUs));
          muxer.addVideoChunk(chunk, meta, timestamp);
        } catch (err) {
          pipelineError ??= toError(err, 'Failed to mux encoded video.');
        }
      };
      const handleEncodeError = (err: unknown): void => {
        pipelineError ??= new Error(`Video encoding failed: ${toMessage(err)}`);
      };

      let encoderInstance: VideoEncoder | null = null;
      if (!isImageSequence && encoderConfig) {
        const activeEncoder = new VideoEncoder({
          output: handleEncodedChunk,
          error: handleEncodeError,
        });
        encoder = activeEncoder;
        encoderInstance = activeEncoder;
        try {
          activeEncoder.configure(encoderConfig);
        } catch (err) {
          throw new Error(`Failed to configure the video encoder (${encoderConfig.codec}): ${toMessage(err)}`);
        }
      }

      // ---- PNG sequence helpers ----
      let pngCanvas: OffscreenCanvas | null = null;
      let pngContext: OffscreenCanvasRenderingContext2D | null = null;
      let blackCanvas: OffscreenCanvas | null = null;
      let blackPngBytes: Uint8Array | null = null;

      const createOffscreen = (): OffscreenCanvas => {
        if (typeof OffscreenCanvas === 'undefined') {
          throw new Error('OffscreenCanvas is required for PNG sequence export.');
        }
        return new OffscreenCanvas(outWidth, outHeight);
      };

      const getBlackCanvas = (): OffscreenCanvas => {
        if (!blackCanvas) {
          blackCanvas = createOffscreen();
          const ctx = blackCanvas.getContext('2d');
          if (!ctx) throw new Error('Unable to create a 2D canvas context for black padding frames.');
          ctx.fillStyle = '#000000';
          ctx.fillRect(0, 0, outWidth, outHeight);
        }
        return blackCanvas;
      };

      const getBlackSequenceBytes = async (): Promise<Uint8Array> => {
        if (blackPngBytes) return blackPngBytes;
        if (isExrSequence) {
          const blackRgba = new Uint8ClampedArray(outWidth * outHeight * 4);
          for (let i = 3; i < blackRgba.length; i += 4) blackRgba[i] = 255;
          blackPngBytes = encodeRgbaToExr(
            blackRgba,
            outWidth,
            outHeight,
            options.metadataComment
          );
          return blackPngBytes;
        }
        const blob = await getBlackCanvas().convertToBlob({ type: 'image/png' });
        blackPngBytes = new Uint8Array(await blob.arrayBuffer());
        return blackPngBytes;
      };

      const frameToSequenceBytes = async (frame: VideoFrame): Promise<Uint8Array> => {
        if (!pngCanvas || !pngContext) {
          pngCanvas = createOffscreen();
          const ctx = pngCanvas.getContext('2d', isExrSequence ? { willReadFrequently: true } : undefined);
          if (!ctx) throw new Error('Unable to create a 2D canvas context for image sequence export.');
          pngContext = ctx;
        }
        pngContext.drawImage(frame, 0, 0, outWidth, outHeight);
        if (isExrSequence) {
          const imageData = pngContext.getImageData(0, 0, outWidth, outHeight);
          return encodeRgbaToExr(imageData.data, outWidth, outHeight, options.metadataComment);
        }
        const blob = await pngCanvas.convertToBlob({ type: 'image/png' });
        return new Uint8Array(await blob.arrayBuffer());
      };

      const writeSequenceFrame = async (frameBytes: Uint8Array): Promise<void> => {
        const activePngSink = pngSink;
        if (!activePngSink) throw new Error('Image sequence output sink is not available.');
        await activePngSink.writeFrame(encodedFrames + 1, frameBytes);
      };

      const reportEncodedFrame = (): void => {
        const elapsedMs = performance.now() - encodeStart;
        const eta = computeExportEta(encodedFrames, totalFrames, elapsedMs);
        report({
          frame: encodedFrames,
          totalFrames,
          percent: eta.percent,
          fps: eta.fps,
          etaSeconds: eta.etaSeconds,
          stage: 'encoding',
        });
      };

      // ---- Decoded-frame pipeline: GPU stabilize -> encode / PNG -> mux / disk ----
      const handleFrame = async (frame: VideoFrame): Promise<void> => {
        let inputClosed = false;
        let rendered: VideoFrame | null = null;
        let needsEncode = false;
        try {
          const frameTimeMs = frame.timestamp / 1000;
          if (!Number.isFinite(frameTimeMs)) return;
          if (frameTimeMs < -0.01) return;
          const inTrim = frameTimeMs >= trimStartMs - 0.01 && frameTimeMs < trimEndMs - 0.01;
          if (!inTrim && !padWithBlack) return;
          if (aborted || pipelineError) return;

          const frameDurationUs =
            frame.duration && frame.duration > 0
              ? frame.duration
              : Math.max(1, Math.round(1_000_000 / fps));
          const expectedTsUs = Math.round(frameTimeMs * 1000);

          if (!inTrim) {
            // padWithBlack: emit a black frame so the original clip duration is preserved.
            frame.close();
            inputClosed = true;
            if (aborted || pipelineError) return;

            if (isImageSequence) {
              const frameBytes = await getBlackSequenceBytes();
              if (aborted || pipelineError) return;
              await writeSequenceFrame(frameBytes);
              encodedFrames += 1;
              reportEncodedFrame();
              return;
            }

            rendered = new VideoFrame(getBlackCanvas(), {
              timestamp: expectedTsUs,
              duration: frameDurationUs,
            });
            needsEncode = true;
          } else {
            const uniforms = await engine.computeFrameUniforms(frameTimeMs, options.width, options.height);
            if (aborted || pipelineError) return;

            let outFrame: VideoFrame;
            try {
              outFrame = await gpu.renderExportFrame(frame, uniforms, options.width, options.height);
            } finally {
              frame.close();
              inputClosed = true;
            }
            rendered = outFrame;
            if (aborted || pipelineError) return;

            if (isImageSequence) {
              const frameBytes = await frameToSequenceBytes(outFrame);
              if (aborted || pipelineError) return;
              await writeSequenceFrame(frameBytes);
              encodedFrames += 1;
              reportEncodedFrame();
              return;
            }
            needsEncode = true;
          }

          if (!needsEncode || !rendered) return;
          const activeEncoder = encoderInstance;
          if (!activeEncoder) throw new Error('Video encoder is not configured.');

          // Encoder backpressure: keep encodeQueueSize <= 8.
          while (activeEncoder.encodeQueueSize > 8 && !aborted && !pipelineError) {
            await sleep(2);
          }
          if (pipelineError) throw pipelineError;
          if (aborted) return;

          let frameToEncode: VideoFrame = rendered;
          if (
            frameToEncode.timestamp !== expectedTsUs ||
            !frameToEncode.duration ||
            frameToEncode.duration <= 0
          ) {
            try {
              const normalized = new VideoFrame(frameToEncode, {
                timestamp: expectedTsUs,
                duration: frameDurationUs,
              });
              rendered.close();
              rendered = normalized;
              frameToEncode = normalized;
            } catch {
              // Keep the GPU-produced frame if its metadata cannot be cloned.
            }
          }

          const isKeyFrame = encodedFrames === 0 || encodedFrames % keyFrameInterval === 0;
          try {
            activeEncoder.encode(frameToEncode, { keyFrame: isKeyFrame });
          } finally {
            frameToEncode.close();
            if (rendered === frameToEncode) rendered = null;
          }
          encodedFrames += 1;
          reportEncodedFrame();

          await sink?.drain(MAX_PENDING_DISK_BYTES);
          if (pipelineError) throw pipelineError;
        } finally {
          if (!inputClosed) {
            try {
              frame.close();
            } catch {
              /* ignore */
            }
          }
          if (rendered) {
            try {
              rendered.close();
            } catch {
              /* ignore */
            }
          }
        }
      };

      const processQueue = async (): Promise<void> => {
        try {
          while (queue.length > 0) {
            const frame = queue.shift();
            if (!frame) break;
            try {
              await handleFrame(frame);
            } finally {
              pendingFrames = Math.max(0, pendingFrames - 1);
            }
            if (pipelineError || aborted) break;
          }
        } catch (err) {
          pipelineError ??= toError(err, 'Frame processing failed.');
        } finally {
          workerRunning = false;
          if ((pipelineError || aborted) && queue.length > 0) {
            closeQueuedFrames();
          }
        }
      };

      const handleDecodedFrame = (frame: VideoFrame): void => {
        if (aborted || pipelineError) {
          try {
            frame.close();
          } catch {
            /* ignore */
          }
          return;
        }
        queue.push(frame);
        pendingFrames += 1;
        if (!workerRunning) {
          workerRunning = true;
          workerPromise = processQueue();
        }
      };
      const handleDecodeError = (err: unknown): void => {
        pipelineError ??= new Error(`Video decoding failed: ${toMessage(err)}`);
      };

      const decoderInstance = new VideoDecoder({
        output: handleDecodedFrame,
        error: handleDecodeError,
      });
      decoder = decoderInstance;
      try {
        decoderInstance.configure(decoderConfig);
      } catch (err) {
        throw new Error(`Failed to configure the video decoder (${decoderConfig.codec}): ${toMessage(err)}`);
      }

      // ---- Optional audio ---
      if (audioPlan && muxer) {
        await muxAudioPlan(file, muxer, audioPlan, padWithBlack ? 0 : trimStartMs);
        await sink?.drain(MAX_PENDING_DISK_BYTES);
        checkCancelled();
      }

      // ---- Decode + stabilize + encode loop ----
      const reader = new FileSampleReader(file);
      encodeStart = performance.now();

      for (let i = keyIndex; i <= lastIndex; i += 1) {
        checkCancelled();
        while (!aborted && !pipelineError && (decoderInstance.decodeQueueSize > 3 || pendingFrames >= 2)) {
          await sleep(1);
        }
        checkCancelled();

        const sample = videoSamples[i];
        assertSampleInFile(file.size, sample, 'video');
        const data = await reader.read(sample.offset, sample.size);
        checkCancelled();

        const timestampUs = Math.round(ptsMsOf(sample) * 1000);
        const durationUs = Math.max(1, Math.round((sample.duration / timescale) * 1_000_000));
        const chunk = new EncodedVideoChunk({
          type: sample.is_sync ? 'key' : 'delta',
          timestamp: timestampUs,
          duration: durationUs,
          data,
        });
        decoderInstance.decode(chunk);
      }

      checkCancelled();
      await decoderInstance.flush();
      checkCancelled();
      while (workerRunning) {
        await workerPromise;
        checkCancelled();
      }
      checkCancelled();
      if (encoderInstance) {
        await encoderInstance.flush();
        checkCancelled();
      }

      if (encodedFrames === 0) {
        throw new Error('No video frames were encoded from the selected trim range.');
      }

      // ---- Finalize muxer / close output ----
      const elapsedMs = performance.now() - encodeStart;
      const finalEta = computeExportEta(totalFrames, totalFrames, elapsedMs);
      report({
        frame: encodedFrames,
        totalFrames,
        percent: 100,
        fps: finalEta.fps,
        etaSeconds: 0,
        stage: 'muxing',
      });

      if (isImageSequence) {
        if (pngSink) {
          await pngSink.finish();
          pngSinkSettled = true;
        }
      } else {
        muxer?.finalize();
        if (sink) {
          await sink.finish(outputFilename);
          sinkSettled = true;
        }
      }

      report({
        frame: encodedFrames,
        totalFrames,
        percent: 100,
        fps: finalEta.fps,
        etaSeconds: 0,
        stage: 'done',
      });
    } catch (err) {
      const wasCancelled = aborted || err instanceof ExportCancelledError || signal?.aborted === true;
      if (wasCancelled) {
        aborted = true;
      } else {
        pipelineError ??= toError(err, 'Export failed.');
      }

      closeQueuedFrames();
      closeCodecs();
      if (!sinkSettled) {
        await sink?.abort();
        sinkSettled = true;
      }
      if (!pngSinkSettled) {
        await pngSink?.abort();
        pngSinkSettled = true;
      }

      if (wasCancelled) {
        const eta = computeExportEta(encodedFrames, totalFrames, 0);
        report({
          frame: encodedFrames,
          totalFrames,
          percent: eta.percent,
          fps: lastReport.fps,
          etaSeconds: 0,
          stage: 'cancelled',
        });
        return;
      }

      const error = toError(err, 'Export failed.');
      report({
        frame: encodedFrames,
        totalFrames,
        percent: lastReport.percent,
        fps: lastReport.fps,
        etaSeconds: 0,
        stage: 'error',
        error: error.message,
      });
      throw error;
    } finally {
      signal?.removeEventListener('abort', handleAbortSignal);
      closeQueuedFrames();
      closeCodecs();
      if (!sinkSettled) {
        await sink?.abort();
      }
      if (!pngSinkSettled) {
        await pngSink?.abort();
      }
    }
  }
}
