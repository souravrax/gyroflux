// SPDX-License-Identifier: GPL-3.0-or-later
import type {
  MediaPlayerApi,
  MediaPlayerCallbacks,
  PlaybackState,
  ProbedVideoInfo,
} from '../contracts/media';
import { probeVideoFile } from './probe';

const MIN_PLAYBACK_RATE = 0.25;
const MAX_PLAYBACK_RATE = 4;
const STATE_EMIT_INTERVAL_MS = 50; // ~20 Hz while playing
const METADATA_TIMEOUT_MS = 30_000;

function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rate));
}

function describeVideoError(video: HTMLVideoElement, fallback: string): string {
  const err = video.error;
  if (!err) return fallback;
  const suffix = err.message ? `: ${err.message}` : '';
  switch (err.code) {
    case 1:
      return `Video loading was aborted${suffix}`;
    case 2:
      return `A network error occurred while loading the video${suffix}`;
    case 3:
      return `The video could not be decoded${suffix}`;
    case 4:
      return `The video format or MIME type is not supported${suffix}`;
    default:
      return `${fallback}${suffix}`;
  }
}

function detectAudio(video: HTMLVideoElement): boolean {
  const extended = video as HTMLVideoElement & {
    mozHasAudio?: boolean;
    audioTracks?: { length?: number };
  };
  if (typeof extended.mozHasAudio === 'boolean') return extended.mozHasAudio;
  return typeof extended.audioTracks?.length === 'number' && extended.audioTracks.length > 0;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Owns a detached `<video>` element and drives frame-accurate callbacks through
 * `requestVideoFrameCallback` (or `requestAnimationFrame` fallback), without any React state.
 */
export class MediaPlayer implements MediaPlayerApi {
  readonly videoElement: HTMLVideoElement;

  private readonly callbacks: MediaPlayerCallbacks;
  private readonly listenersAbort = new AbortController();

  private objectUrl: string | null = null;
  private filename = '';
  private info: ProbedVideoInfo | null = null;
  private fps = 30;
  private fallbackDurationMs = 0;
  private preferredRate = 1;
  private preferredMuted = false;

  private rvfcHandle: number | null = null;
  private rafHandle: number | null = null;
  private lastStateEmitTs = 0;

  private pendingSeekMs: number | null = null;
  private abortPendingMetadata: (() => void) | null = null;
  private hasActiveSource = false;
  private disposed = false;

  constructor(callbacks: MediaPlayerCallbacks, videoElement?: HTMLVideoElement) {
    this.callbacks = callbacks;

    const video = videoElement ?? document.createElement('video');
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    this.videoElement = video;

    this.attachListeners();
  }

  async loadFile(file: File): Promise<ProbedVideoInfo> {
    this.assertNotDisposed();
    this.beginNewLoad();

    const url = URL.createObjectURL(file);
    try {
      const info = await probeVideoFile(file);
      if (this.disposed) throw new Error('MediaPlayer has been disposed.');

      this.objectUrl = url;
      await this.loadCurrentSource(url);

      this.filename = file.name;
      this.info = info;
      this.fps = info.fps > 0 && Number.isFinite(info.fps) ? info.fps : 30;
      this.fallbackDurationMs = info.durationMs;
      this.emitState();
      this.schedulePendingSeek();
      return info;
    } catch (err) {
      this.abortPendingMetadata?.();
      this.revokeObjectUrl();
      this.hasActiveSource = false;
      throw err;
    }
  }

  async loadUrl(url: string, filename: string): Promise<ProbedVideoInfo> {
    this.assertNotDisposed();
    this.beginNewLoad();

    try {
      await this.loadCurrentSource(url);

      const video = this.videoElement;
      const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const info: ProbedVideoInfo = {
        filename,
        sizeBytes: 0,
        width: video.videoWidth,
        height: video.videoHeight,
        fps: 30,
        durationMs: Math.round(durationSec * 1000),
        frameCount: durationSec > 0 ? Math.max(1, Math.round(durationSec * 30)) : 1,
        codec: 'unknown',
        hasAudio: detectAudio(video),
      };
      this.filename = filename;
      this.info = info;
      this.fps = info.fps;
      this.fallbackDurationMs = info.durationMs;
      this.emitState();
      this.emitFrameNow();
      this.schedulePendingSeek();
      return info;
    } catch (err) {
      this.abortPendingMetadata?.();
      this.hasActiveSource = false;
      throw err;
    }
  }

  async play(): Promise<void> {
    this.assertNotDisposed();
    try {
      await this.videoElement.play();
      this.startFrameLoop();
      this.emitState();
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.callbacks.onError?.(error);
      this.emitState();
      throw error;
    }
  }

  pause(): void {
    if (this.disposed) return;
    this.videoElement.pause();
    this.stopFrameLoop();
    this.emitState();
  }

  async togglePlay(): Promise<void> {
    this.assertNotDisposed();
    const video = this.videoElement;
    if (video.paused || video.ended) {
      await this.play();
    } else {
      this.pause();
    }
  }

  seek(timeMs: number): void {
    if (this.disposed) return;
    const durationMs = this.getDurationMs();
    const requested = Number.isFinite(timeMs) ? timeMs : 0;
    const targetMs = durationMs > 0 ? Math.min(Math.max(requested, 0), durationMs) : 0;

    if (!this.hasActiveSource || this.videoElement.readyState === 0) {
      this.pendingSeekMs = targetMs;
      this.emitState();
      return;
    }

    this.applySeek(targetMs);
    this.emitState();
  }

  stepFrames(deltaFrames: number): void {
    if (this.disposed) return;
    const fps = this.fps > 0 && Number.isFinite(this.fps) ? this.fps : 30;
    const delta = Number.isFinite(deltaFrames) ? deltaFrames : 0;
    const currentMs = this.videoElement.currentTime * 1000;

    this.videoElement.pause();
    this.stopFrameLoop();
    this.seek(currentMs + delta * (1000 / fps));
  }

  setPlaybackRate(rate: number): void {
    if (this.disposed) return;
    const clamped = clampRate(rate);
    this.preferredRate = clamped;
    this.videoElement.playbackRate = clamped;
    this.emitState();
  }

  setMuted(muted: boolean): void {
    if (this.disposed) return;
    this.preferredMuted = Boolean(muted);
    this.videoElement.muted = this.preferredMuted;
    this.emitState();
  }

  getState(): PlaybackState {
    const video = this.videoElement;
    const durationMs = this.getDurationMs();
    const currentSec = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const currentMs = Math.max(0, currentSec * 1000);
    return {
      playing: !this.disposed && !video.paused && !video.ended,
      currentTimeMs: durationMs > 0 ? Math.min(currentMs, durationMs) : currentMs,
      durationMs,
      playbackRate: clampRate(video.playbackRate),
      muted: video.muted,
    };
  }

  unload(): void {
    if (this.disposed) return;
    this.stopFrameLoop();
    this.abortPendingMetadata?.();
    this.abortPendingMetadata = null;
    this.pendingSeekMs = null;
    this.hasActiveSource = false;
    try {
      this.videoElement.pause();
    } catch {
      /* ignore */
    }
    this.revokeObjectUrl();
    this.videoElement.removeAttribute('src');
    try {
      this.videoElement.load();
    } catch {
      /* ignore */
    }
    this.info = null;
    this.filename = '';
    this.fps = 30;
    this.fallbackDurationMs = 0;
    this.emitState();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listenersAbort.abort();
    this.stopFrameLoop();
    this.abortPendingMetadata?.();
    this.abortPendingMetadata = null;
    this.hasActiveSource = false;
    try {
      this.videoElement.pause();
    } catch {
      /* ignore */
    }
    this.revokeObjectUrl();
    this.videoElement.removeAttribute('src');
    try {
      this.videoElement.load();
    } catch {
      /* ignore */
    }
    this.info = null;
    this.filename = '';
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error('MediaPlayer has been disposed.');
  }

  private getDurationMs(): number {
    const video = this.videoElement;
    if (Number.isFinite(video.duration) && video.duration > 0) {
      return video.duration * 1000;
    }
    return this.fallbackDurationMs > 0 ? this.fallbackDurationMs : 0;
  }

  private attachListeners(): void {
    const video = this.videoElement;
    const signal = this.listenersAbort.signal;

    video.addEventListener(
      'play',
      () => {
        if (this.disposed) return;
        this.startFrameLoop();
        this.emitState();
      },
      { signal }
    );
    video.addEventListener(
      'playing',
      () => {
        if (this.disposed) return;
        this.startFrameLoop();
        this.emitState();
      },
      { signal }
    );
    video.addEventListener(
      'pause',
      () => {
        if (this.disposed) return;
        this.stopFrameLoop();
        this.emitState();
      },
      { signal }
    );
    video.addEventListener(
      'ended',
      () => {
        if (this.disposed) return;
        this.stopFrameLoop();
        this.emitState();
        this.callbacks.onEnded?.();
      },
      { signal }
    );
    video.addEventListener(
      'seeked',
      () => {
        if (this.disposed || !this.hasActiveSource) return;
        this.emitFrameNow();
        this.emitState();
      },
      { signal }
    );
    video.addEventListener(
      'loadeddata',
      () => {
        if (this.disposed || !this.hasActiveSource) return;
        this.emitFrameNow();
      },
      { signal }
    );
    video.addEventListener(
      'error',
      () => {
        if (this.disposed || !this.hasActiveSource) return;
        this.callbacks.onError?.(new Error(describeVideoError(video, 'Video playback failed.')));
      },
      { signal }
    );
    video.addEventListener(
      'durationchange',
      () => {
        if (this.disposed || !this.hasActiveSource) return;
        this.maybeEmitState();
      },
      { signal }
    );
  }

  private beginNewLoad(): void {
    this.stopFrameLoop();
    this.abortPendingMetadata?.();
    this.abortPendingMetadata = null;
    this.hasActiveSource = false;
    this.pendingSeekMs = null;
    this.fallbackDurationMs = 0;
    this.info = null;
    this.filename = '';
    this.revokeObjectUrl();
    this.objectUrl = null;
    try {
      this.videoElement.pause();
    } catch {
      /* ignore */
    }
    this.videoElement.removeAttribute('src');
    try {
      this.videoElement.load();
    } catch {
      /* ignore */
    }
  }

  private revokeObjectUrl(): void {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  private async loadCurrentSource(url: string): Promise<void> {
    const video = this.videoElement;

    const metadataPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer = 0;
      const cleanup = () => {
        window.clearTimeout(timer);
        video.removeEventListener('loadedmetadata', onLoaded);
        video.removeEventListener('error', onError);
        this.abortPendingMetadata = null;
      };
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };
      const onLoaded = () => finish();
      const onError = () => finish(new Error(describeVideoError(video, 'Failed to load video.')));
      timer = window.setTimeout(
        () => finish(new Error('Timed out while loading video metadata.')),
        METADATA_TIMEOUT_MS
      );

      video.addEventListener('loadedmetadata', onLoaded);
      video.addEventListener('error', onError);
      this.abortPendingMetadata = () => finish(new Error('Video load was superseded.'));
    });

    this.hasActiveSource = true;
    video.src = url;
    video.load();

    await metadataPromise;

    if (this.disposed) throw new Error('MediaPlayer has been disposed.');

    video.playbackRate = this.preferredRate;
    video.muted = this.preferredMuted;
  }

  private applySeek(targetMs: number): void {
    const video = this.videoElement;
    const targetSec = targetMs / 1000;
    const currentSec = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const isSamePosition = Math.abs(currentSec - targetSec) < 0.0005;

    if (!isSamePosition) {
      video.currentTime = targetSec;
    }
    if (isSamePosition) {
      // Browsers may not emit `seeked` when the time does not change; draw immediately for paused scrubbing.
      this.emitFrameNow(targetMs);
    }
  }

  private schedulePendingSeek(): void {
    if (this.pendingSeekMs === null) return;
    const target = this.pendingSeekMs;
    this.pendingSeekMs = null;
    this.applySeek(target);
  }

  private emitFrameNow(mediaTimeMs?: number): void {
    if (this.disposed) return;
    const fallback = this.videoElement.currentTime * 1000;
    const time = mediaTimeMs !== undefined ? mediaTimeMs : fallback;
    this.callbacks.onFrame(this.videoElement, Number.isFinite(time) ? time : 0);
  }

  private emitState(): void {
    if (this.disposed) return;
    this.lastStateEmitTs = nowMs();
    this.callbacks.onStateChange?.(this.getState());
  }

  private maybeEmitState(): void {
    if (this.disposed) return;
    const now = nowMs();
    if (now - this.lastStateEmitTs < STATE_EMIT_INTERVAL_MS) return;
    this.lastStateEmitTs = now;
    this.callbacks.onStateChange?.(this.getState());
  }

  private usesVideoFrameCallback(): boolean {
    return typeof this.videoElement.requestVideoFrameCallback === 'function';
  }

  private startFrameLoop(): void {
    if (this.disposed) return;
    this.scheduleNextFrame();
  }

  private scheduleNextFrame(): void {
    if (this.disposed) return;
    if (this.usesVideoFrameCallback()) {
      if (this.rvfcHandle !== null) return;
      this.rvfcHandle = this.videoElement.requestVideoFrameCallback(this.onVideoFrame);
    } else {
      if (this.rafHandle !== null) return;
      this.rafHandle = requestAnimationFrame(this.onAnimationFrame);
    }
  }

  private readonly onVideoFrame = (_now: number, metadata: VideoFrameCallbackMetadata): void => {
    this.rvfcHandle = null;
    if (this.disposed) return;

    const mediaTimeSec =
      typeof metadata.mediaTime === 'number' && Number.isFinite(metadata.mediaTime)
        ? metadata.mediaTime
        : this.videoElement.currentTime;
    this.emitFrameNow(mediaTimeSec * 1000);
    this.maybeEmitState();

    const video = this.videoElement;
    if (!video.paused && !video.ended) {
      this.scheduleNextFrame();
    }
  };

  private readonly onAnimationFrame = (): void => {
    this.rafHandle = null;
    if (this.disposed) return;

    this.emitFrameNow();
    this.maybeEmitState();

    const video = this.videoElement;
    if (!video.paused && !video.ended) {
      this.scheduleNextFrame();
    }
  };

  private stopFrameLoop(): void {
    if (this.rvfcHandle !== null) {
      try {
        if (typeof this.videoElement.cancelVideoFrameCallback === 'function') {
          this.videoElement.cancelVideoFrameCallback(this.rvfcHandle);
        }
      } catch {
        /* ignore */
      }
      this.rvfcHandle = null;
    }
    if (this.rafHandle !== null) {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
  }
}
