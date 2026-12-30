// SPDX-License-Identifier: GPL-3.0-or-later
import type {
  FrameUniformPacket,
  GyroChartData,
  LensProfileSummary,
  O4Diagnostics,
  OpticalCorrectionInfo,
  OpticalTrackedPair,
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
  getO4Diagnostics: undefined;
  beginOpticalCorrection: {
    trackedWidth: number;
    trackedHeight: number;
    trimStartMs: number;
    trimEndMs: number;
  };
  feedOpticalPairs: { pairs: OpticalTrackedPair[] };
  finishOpticalCorrection: { strength: number; perFrame: boolean };
  updateOpticalCorrection: { enabled: boolean; strength: number; perFrame: boolean };
  clearOpticalCorrection: undefined;
  getOpticalCorrectionInfo: undefined;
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
  getO4Diagnostics: O4Diagnostics | null;
  beginOpticalCorrection: void;
  feedOpticalPairs: void;
  finishOpticalCorrection: { info: OpticalCorrectionInfo; chart: GyroChartData };
  updateOpticalCorrection: { info: OpticalCorrectionInfo; chart: GyroChartData };
  clearOpticalCorrection: { info: OpticalCorrectionInfo; chart: GyroChartData };
  getOpticalCorrectionInfo: OpticalCorrectionInfo;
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
