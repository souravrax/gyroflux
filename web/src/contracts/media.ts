// SPDX-License-Identifier: GPL-3.0-or-later
import type { ExportOptions, ExportProgress, GyroEngineApi } from './types';
import type { WebGpuStabilizerApi } from './gpu';

export interface ProbedVideoInfo {
  filename: string;
  sizeBytes: number;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frameCount: number;
  codec: string;
  hasAudio: boolean;
}

export interface PlaybackState {
  playing: boolean;
  currentTimeMs: number;
  durationMs: number;
  playbackRate: number;
  muted: boolean;
}

export interface MediaPlayerCallbacks {
  onFrame: (video: HTMLVideoElement, mediaTimeMs: number) => void;
  onStateChange?: (state: PlaybackState) => void;
  onEnded?: () => void;
  onError?: (err: Error) => void;
}

export interface MediaPlayerApi {
  readonly videoElement: HTMLVideoElement;
  loadFile(file: File): Promise<ProbedVideoInfo>;
  loadUrl(url: string, filename: string): Promise<ProbedVideoInfo>;
  play(): Promise<void>;
  pause(): void;
  togglePlay(): Promise<void>;
  seek(timeMs: number): void;
  stepFrames(deltaFrames: number): void;
  setPlaybackRate(rate: number): void;
  setMuted(muted: boolean): void;
  getState(): PlaybackState;
  dispose(): void;
}

export interface ExporterApi {
  exportVideo(
    file: File,
    options: ExportOptions,
    engine: GyroEngineApi,
    gpu: WebGpuStabilizerApi,
    onProgress: (progress: ExportProgress) => void,
    signal?: AbortSignal
  ): Promise<void>;
}
