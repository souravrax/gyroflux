// SPDX-License-Identifier: GPL-3.0-or-later
import {
  createFile,
  DataStream,
  type MP4File,
  type MP4Info,
  type MP4SampleEntry,
  type MP4Trak,
  type MP4TrackInfo,
} from 'mp4box';

/** First chunk read from the head of the file. Fits ftyp + moov for fast-start MP4s. */
const FIRST_CHUNK_BYTES = 4 * 1024 * 1024;
/** Subsequent chunk size. Large enough to grab a typical tail moov in one read. */
const NEXT_CHUNK_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on bytes read while looking for moov, to protect memory on corrupt files. */
const MAX_PROBE_BYTES = 32 * 1024 * 1024;

export interface MoovResult {
  mp4: MP4File;
  info: MP4Info;
}

/**
 * Reads only the MP4 box headers/metadata needed to build the sample tables.
 *
 * The file is never converted to an ArrayBuffer as a whole: chunks are pulled with
 * `file.slice()` and appended to MP4Box. MP4Box's `appendBuffer()` returns the next
 * byte offset it needs, which lets us jump straight over a multi-gigabyte `mdat`
 * box to a tail `moov` atom.
 */
export async function readMoov(file: File): Promise<MoovResult> {
  if (!file || file.size === 0) {
    throw new Error('Cannot probe an empty file.');
  }

  const mp4 = createFile(false); // discard mdat payloads; keep only metadata/sample tables
  const state: { info: MP4Info | null; error: unknown } = { info: null, error: null };

  mp4.onReady = (movie) => {
    state.info = movie;
  };
  mp4.onError = (err) => {
    state.error = err;
  };

  let offset = 0;
  let totalRead = 0;
  let iterations = 0;

  try {
    while (state.info === null && state.error === null && offset < file.size && totalRead < MAX_PROBE_BYTES && iterations < 32) {
      iterations += 1;
      const remaining = file.size - offset;
      const desired = offset === 0 ? FIRST_CHUNK_BYTES : NEXT_CHUNK_BYTES;
      const end = Math.min(file.size, offset + Math.min(desired, remaining));
      if (end <= offset) break;

      const buffer = await file.slice(offset, end).arrayBuffer();
      const chunk = buffer as ArrayBuffer & { fileStart: number };
      chunk.fileStart = offset;

      let nextOffset: number | undefined;
      try {
        nextOffset = mp4.appendBuffer(chunk, end >= file.size);
      } catch (err) {
        state.error = err;
        break;
      }

      totalRead += end - offset;
      if (state.info !== null) break;

      if (typeof nextOffset === 'number' && Number.isFinite(nextOffset) && nextOffset > offset) {
        // Follow MP4Box's hint: skip over mdat to a tail moov, or continue with the next contiguous range.
        offset = nextOffset > end ? nextOffset : end;
      } else {
        offset = end;
      }
    }
  } finally {
    mp4.onReady = null;
    mp4.onError = null;
  }

  if (state.info === null) {
    const detail = state.error instanceof Error && state.error.message ? `: ${state.error.message}` : '';
    throw new Error(`MP4 metadata (moov atom) could not be parsed${detail}`);
  }

  return { mp4, info: state.info };
}

export interface VideoTrackMetrics {
  track: MP4TrackInfo;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frameCount: number;
  codec: string;
}

function isQuarterTurnRotation(matrix: ArrayLike<number> | undefined): boolean {
  if (!matrix || matrix.length < 2) return false;
  const a = Math.abs(matrix[0]);
  const b = Math.abs(matrix[1]);
  // Identity / 180° rotation has |a| > 0 and b == 0; 90°/270° swaps the axes.
  return b > a;
}

export function getVideoTrackMetrics(info: MP4Info): VideoTrackMetrics | null {
  const track = info.videoTracks[0];
  if (!track) return null;

  let width = track.video?.width ?? track.track_width ?? 0;
  let height = track.video?.height ?? track.track_height ?? 0;
  if (isQuarterTurnRotation(track.matrix)) {
    const swapped = width;
    width = height;
    height = swapped;
  }
  width = Math.max(0, Math.round(width));
  height = Math.max(0, Math.round(height));

  const timescale = track.timescale > 0 ? track.timescale : 1;
  const mediaDurationSec = track.duration > 0
    ? track.duration / timescale
    : track.samples_duration > 0
      ? track.samples_duration / timescale
      : 0;
  const frameCount = track.nb_samples > 0 ? track.nb_samples : 0;

  let fps = mediaDurationSec > 0 && frameCount > 0 ? frameCount / mediaDurationSec : 0;
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) fps = 30;

  const movieDurationMs = info.timescale > 0 ? (info.duration / info.timescale) * 1000 : 0;
  const trackDurationMs = mediaDurationSec * 1000;
  const durationMs = movieDurationMs > 0 ? movieDurationMs : trackDurationMs;

  return {
    track,
    width,
    height,
    fps,
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
    frameCount: frameCount > 0 ? frameCount : Math.max(1, Math.round((durationMs / 1000) * fps)),
    codec: track.codec || 'unknown',
  };
}

export function getTrakForInfo(mp4: MP4File, trackId: number): MP4Trak | null {
  const direct = mp4.getTrackById(trackId);
  if (direct) return direct;
  const traks = mp4.moov?.traks ?? [];
  for (const trak of traks) {
    if (trak.tkhd && trak.tkhd.track_id === trackId) return trak;
  }
  return null;
}

/**
 * Serializes an avcC / hvcC configuration box to the raw decoder description bytes
 * expected by WebCodecs `VideoDecoderConfig.description` (box header stripped).
 */
export function extractCodecDescription(entry: MP4SampleEntry): Uint8Array | undefined {
  const box = entry.avcC ?? entry.hvcC;
  if (!box || typeof box.write !== 'function') return undefined;
  try {
    const stream = new DataStream(0, 0, DataStream.BIG_ENDIAN);
    box.write(stream);
    const buffer = stream.buffer;
    const length = stream.byteLength;
    if (length <= 8) return undefined;
    return new Uint8Array(buffer, 0, length).slice(8);
  } catch {
    return undefined;
  }
}

/**
 * Extracts the AudioSpecificConfig bytes from the esds box of an mp4a sample entry.
 */
export function extractAudioSpecificConfig(entry: MP4SampleEntry): Uint8Array | undefined {
  const esds = entry.esds ?? entry.wave?.esds;
  const esd = esds?.esd;
  if (!esd || typeof esd.findDescriptor !== 'function') return undefined;
  const decoderConfig = esd.findDescriptor(0x04);
  if (!decoderConfig || typeof decoderConfig.findDescriptor !== 'function') return undefined;
  const specificInfo = decoderConfig.findDescriptor(0x05);
  const data = specificInfo?.data;
  if (!data || data.byteLength === 0) return undefined;
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
}
