// SPDX-License-Identifier: GPL-3.0-or-later
import type { FrameUniformPacket } from './types';

export interface WebGpuSupportReport {
  supported: boolean;
  hasAdapter: boolean;
  adapterName: string | null;
  supportsExternalTexture: boolean;
  supportsWebCodecs: boolean;
  supportsFileSystemAccess: boolean;
  reason?: string;
}

export interface PreviewRenderOptions {
  /** Normalized horizontal split position in [0, 1], or null when split compare is disabled */
  splitRatio: number | null;
  /** Draw safe-area crop rectangle overlay */
  showSafeArea: boolean;
  /** Bypass stabilization and display raw source frame */
  bypass: boolean;
}

export interface WebGpuStabilizerApi {
  readonly isInitialized: boolean;
  readonly supportReport: WebGpuSupportReport;
  init(canvas: HTMLCanvasElement): Promise<WebGpuSupportReport>;
  resize(width: number, height: number): void;
  renderPreviewFrame(
    videoSource: HTMLVideoElement | VideoFrame | ImageBitmap,
    uniforms: FrameUniformPacket,
    options: PreviewRenderOptions
  ): void;
  renderExportFrame(
    inputFrame: VideoFrame,
    uniforms: FrameUniformPacket,
    outWidth: number,
    outHeight: number
  ): Promise<VideoFrame>;
  dispose(): void;
}
