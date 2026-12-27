// SPDX-License-Identifier: GPL-3.0-or-later
import type {
  FrameUniformPacket,
  GyroChartData,
  LensProfileSummary,
  StabilizationParams,
  SyncPointResult,
  SyncSettings,
  SyncWindowPlan,
  VideoSummary,
} from '../contracts/types';

export interface TelemetryMetaHint {
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frameCount: number;
  codec?: string;
}

/** Arguments accepted by each RPC method. `undefined` marks methods without arguments. */
export interface EngineMethodArgs {
  init: undefined;
  loadTelemetryFromFile: { file: File; metaHint?: TelemetryMetaHint };
  loadExternalGyroFile: { file: File };
  loadCustomLensProfileJson: { jsonStr: string };
  clearLensProfile: undefined;
  searchLensProfiles: { query: string };
  selectLensProfile: { identifier: string };
  updateParams: { patch: Partial<StabilizationParams> };
  computeFrameUniforms: { timestampMs: number; outW: number; outH: number };
  exportGyroflowProjectJson: undefined;
  beginAutoSync: { settings: SyncSettings; trimStartMs: number; trimEndMs: number };
  feedAutoSyncFrame: {
    frameNo: number;
    timestampUs: number;
    width: number;
    height: number;
    luma: Uint8Array;
  };
  finishAutoSync: undefined;
  clearSyncPoints: undefined;
  setSyncPointOffset: { timestampMs: number; offsetMs: number };
}

/** Results returned by each RPC method. */
export interface EngineMethodResults {
  init: void;
  loadTelemetryFromFile: VideoSummary;
  loadExternalGyroFile: void;
  loadCustomLensProfileJson: LensProfileSummary | null;
  clearLensProfile: void;
  searchLensProfiles: LensProfileSummary[];
  selectLensProfile: void;
  updateParams: { params: StabilizationParams; chart: GyroChartData };
  computeFrameUniforms: FrameUniformPacket;
  exportGyroflowProjectJson: string;
  beginAutoSync: SyncWindowPlan;
  feedAutoSyncFrame: void;
  finishAutoSync: { points: SyncPointResult[]; chart: GyroChartData };
  clearSyncPoints: GyroChartData;
  setSyncPointOffset: GyroChartData;
}

export type EngineRpcMethod = keyof EngineMethodArgs;

type RequestForMethod<K extends EngineRpcMethod> = EngineMethodArgs[K] extends undefined
  ? { id: number; method: K; args?: undefined }
  : { id: number; method: K; args: EngineMethodArgs[K] };

export type EngineWorkerRequest = {
  [K in EngineRpcMethod]: RequestForMethod<K>;
}[EngineRpcMethod];

export type EngineWorkerSuccess = {
  [K in EngineRpcMethod]: {
    id: number;
    ok: true;
    result: EngineMethodResults[K];
  };
}[EngineRpcMethod];

export interface EngineWorkerFailure {
  id: number;
  ok: false;
  error: string;
  stack?: string;
}

export type EngineWorkerResponse = EngineWorkerSuccess | EngineWorkerFailure;

export function isEngineWorkerResponse(value: unknown): value is EngineWorkerResponse {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { id?: unknown; ok?: unknown };
  return typeof candidate.id === 'number' && typeof candidate.ok === 'boolean';
}
