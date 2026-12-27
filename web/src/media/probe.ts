// SPDX-License-Identifier: GPL-3.0-or-later
import type { ProbedVideoInfo } from '../contracts/media';
import { getVideoTrackMetrics, readMoov } from './mp4Demux';

const FALLBACK_FPS = 30;
const METADATA_TIMEOUT_MS = 20_000;

function describeVideoError(video: HTMLVideoElement): string {
  const err = video.error;
  if (!err) return 'The browser could not decode this video.';
  const suffix = err.message ? `: ${err.message}` : '';
  switch (err.code) {
    case 1:
      return `Video loading was aborted${suffix}`;
    case 2:
      return `A network error occurred while loading the video${suffix}`;
    case 3:
      return `The video could not be decoded (corrupt or unsupported codec)${suffix}`;
    case 4:
      return `The video format or MIME type is not supported${suffix}`;
    default:
      return `The browser could not load this video${suffix}`;
  }
}

function detectAudioFromVideoElement(video: HTMLVideoElement): boolean {
  const extended = video as HTMLVideoElement & {
    mozHasAudio?: boolean;
    audioTracks?: { length?: number };
  };
  if (typeof extended.mozHasAudio === 'boolean') return extended.mozHasAudio;
  return typeof extended.audioTracks?.length === 'number' && extended.audioTracks.length > 0;
}

/**
 * Probes a local video file using chunked `file.slice()` reads into MP4Box.
 * Falls back to a `<video>` metadata probe for containers MP4Box cannot parse (WebM, etc.).
 */
export async function probeVideoFile(file: File): Promise<ProbedVideoInfo> {
  if (!file || file.size === 0) {
    throw new Error('Cannot probe an empty file.');
  }

  try {
    const { info } = await readMoov(file);
    const metrics = getVideoTrackMetrics(info);
    if (!metrics || metrics.width <= 0 || metrics.height <= 0) {
      throw new Error('No usable video track was found in the MP4 container.');
    }
    return {
      filename: file.name,
      sizeBytes: file.size,
      width: metrics.width,
      height: metrics.height,
      fps: metrics.fps,
      durationMs: Math.round(metrics.durationMs),
      frameCount: metrics.frameCount,
      codec: metrics.codec,
      hasAudio: info.audioTracks.length > 0,
    };
  } catch (mp4Error) {
    try {
      return await probeWithVideoElement(file);
    } catch (fallbackError) {
      const mp4Message = mp4Error instanceof Error ? mp4Error.message : String(mp4Error);
      const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      throw new Error(
        `Unable to probe "${file.name}". MP4 parser: ${mp4Message}. Browser fallback: ${fallbackMessage}`
      );
    }
  }
}

async function probeWithVideoElement(file: File): Promise<ProbedVideoInfo> {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('Video element metadata probing is unavailable in this environment.');
  }

  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'metadata';
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        window.clearTimeout(timer);
        video.removeEventListener('loadedmetadata', onLoaded);
        video.removeEventListener('error', onError);
      };
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };
      const onLoaded = () => finish();
      const onError = () => finish(new Error(describeVideoError(video)));
      const timer = window.setTimeout(
        () => finish(new Error('Timed out while reading video metadata.')),
        METADATA_TIMEOUT_MS
      );

      video.addEventListener('loadedmetadata', onLoaded);
      video.addEventListener('error', onError);
      video.src = objectUrl;
      video.load();
    });

    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) {
      throw new Error('The browser reported empty video dimensions.');
    }

    const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const durationMs = Math.round(durationSec * 1000);
    const frameCount = durationSec > 0 ? Math.max(1, Math.round(durationSec * FALLBACK_FPS)) : 1;

    return {
      filename: file.name,
      sizeBytes: file.size,
      width,
      height,
      fps: FALLBACK_FPS,
      durationMs,
      frameCount,
      codec: file.type || 'unknown',
      hasAudio: detectAudioFromVideoElement(video),
    };
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}
