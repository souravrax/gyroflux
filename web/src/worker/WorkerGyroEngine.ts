// SPDX-License-Identifier: GPL-3.0-or-later
import { MockGyroEngine } from '../contracts/mockEngine';
import type {
  FrameUniformPacket,
  GyroChartData,
  GyroEngineApi,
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
import {
  isEngineWorkerResponse,
  type EngineMethodArgs,
  type EngineMethodResults,
  type EngineRpcMethod,
  type EngineWorkerRequest,
  type EngineWorkerResponse,
} from './protocol';

interface PendingCall {
  id: number;
  request: EngineWorkerRequest;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

const SAMPLE_GYRO_SPIKES_S = [1.2, 3.1, 4.8] as const;
const TAU = Math.PI * 2;
// `sampleGenerator.ts` translates the synthetic scene by yaw/pitch pixel offsets on a 1280×720
// frame. Mapping those offsets to camera angles with a 90° horizontal FOV (45° per 640 px) keeps
// the gyro rates physically realistic while preserving the exact analytical time derivatives.
const DEG_PER_PIXEL = 45 / 640;

function analyticalGyroDegPerSec(t: number): { gx: number; gy: number; gz: number } {
  // Exact time derivatives of the deterministic camera shake in `media/sampleGenerator.ts`.
  const rollRateRadPerSec =
    0.105 * TAU * 0.72 * Math.cos(TAU * 0.72 * t) +
    0.05 * TAU * 2.35 * Math.cos(TAU * 2.35 * t + 1.1) +
    0.02 * TAU * 5.3 * Math.cos(TAU * 5.3 * t + 0.4) +
    0.035 * 1.25 * Math.cos(1.25 * t);
  let gy = rollRateRadPerSec * (180 / Math.PI);

  const gx =
    DEG_PER_PIXEL *
    (26 * TAU * 0.82 * Math.cos(TAU * 0.82 * t + 1.7) +
      10 * TAU * 2.65 * Math.cos(TAU * 2.65 * t + 0.2));

  const gz =
    DEG_PER_PIXEL *
    (58 * TAU * 0.55 * Math.cos(TAU * 0.55 * t + 0.3) +
      22 * TAU * 1.95 * Math.cos(TAU * 1.95 * t) +
      7 * TAU * 4.4 * Math.cos(TAU * 4.4 * t + 1.9) +
      24 * 0.9 * Math.cos(0.9 * t));

  // Three DJI O4 I469D single-axis (roll/Y) impulse spikes with exponential decay tails.
  // Each impulse integrates to ~2.7° of rotation, matching the ~1.5–4° I469D glitch signature.
  for (const spike of SAMPLE_GYRO_SPIKES_S) {
    const dt = t - spike;
    if (dt >= 0 && dt < 0.08) {
      gy += 120 * Math.exp(-dt * 45);
    } else if (dt >= 0.08 && dt < 6.0) {
      gy -= 8.5 * Math.exp(-(dt - 0.08) / 2.4);
    }
  }

  return { gx, gy, gz };
}

/**
 * Builds a synthetic Gyroflow `.gcsv` IMU log matching the synthetic FPV sample clip:
 * the analytical roll/pitch/yaw angular rates of `sampleGenerator.ts` plus three DJI O4 I469D
 * impulse spikes + decay tails at 1.2 s, 3.1 s, and 4.8 s.
 */
export function buildSampleGcsvFile(durationSec: number, fps: number): File {
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 6;
  const videoFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  // Gyro logs are oversampled relative to video fps so the 10 ms O4 I469D impulse filter can
  // resolve the spike and decay tail cleanly.
  const sampleRate = Math.max(200, Math.round(videoFps));

  const lines: string[] = [
    'GYROFLOW IMU LOG',
    'version,1.3',
    'id,gyroflux_sample',
    'orientation,XYZ',
    'tscale,0.001',
    'gscale,0.017453292519943295',
    't,gx,gy,gz',
  ];

  const totalSamples = Math.round(duration * sampleRate);
  for (let i = 0; i <= totalSamples; i += 1) {
    const t = i / sampleRate;
    const { gx, gy, gz } = analyticalGyroDegPerSec(t);
    lines.push(
      `${Math.round(t * 1000)},${gx.toFixed(6)},${gy.toFixed(6)},${gz.toFixed(6)}`
    );
  }

  return new File([`${lines.join('\n')}\n`], 'gyroflux-sample.gcsv', {
    type: 'text/csv',
    lastModified: Date.now(),
  });
}

/**
 * Main-thread proxy for the dedicated `engine.worker.ts` module worker. Every RPC is multiplexed
 * by a monotonic id; if the worker fails to load or crashes, the proxy transparently switches to
 * `MockGyroEngine` and replays any in-flight calls so the UI never dies.
 */
export class WorkerGyroEngine implements GyroEngineApi {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private fallbackMode = false;
  private fallback: MockGyroEngine | null = null;
  private fallbackInitPromise: Promise<void> | null = null;
  private disposed = false;
  private initPromise: Promise<void> | null = null;

  constructor() {
    if (typeof Worker === 'undefined') {
      this.activateFallback(new Error('Web Workers are not available in this environment.'));
      return;
    }
    try {
      this.worker = this.spawnWorker();
    } catch (error) {
      this.activateFallback(error);
    }
  }

  private spawnWorker(): Worker {
    const worker = new Worker(new URL('./engine.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<EngineWorkerResponse>) => {
      this.handleMessage(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      try {
        event.preventDefault();
      } catch {
        /* ignore */
      }
      this.activateFallback(new Error(event.message || 'Gyroflux engine worker crashed.'));
    };
    worker.onmessageerror = () => {
      this.activateFallback(
        new Error('Failed to deserialize a message from the Gyroflux engine worker.')
      );
    };
    return worker;
  }

  private handleMessage(data: EngineWorkerResponse): void {
    if (!isEngineWorkerResponse(data)) return;
    const call = this.pending.get(data.id);
    if (!call) return;
    this.pending.delete(data.id);
    if (data.ok) {
      call.resolve(data.result);
      return;
    }
    const error = new Error(data.error || 'Engine worker request failed.');
    if (data.stack) error.stack = data.stack;
    call.reject(error);
  }

  private activateFallback(error: unknown): void {
    if (this.fallbackMode) return;
    this.fallbackMode = true;
    console.warn('[gyroflux] Engine worker unavailable; falling back to MockGyroEngine.', error);

    try {
      this.worker?.terminate();
    } catch {
      /* ignore */
    }
    this.worker = null;

    const pendingCalls = Array.from(this.pending.values());
    this.pending.clear();
    const mock = new MockGyroEngine();
    this.fallback = mock;

    this.fallbackInitPromise = (async () => {
      try {
        await mock.init();
      } catch {
        /* MockGyroEngine.init resolves immediately */
      }
      if (this.disposed) {
        const disposedError = new Error('WorkerGyroEngine has been disposed.');
        for (const call of pendingCalls) call.reject(disposedError);
        return;
      }
      await Promise.all(
        pendingCalls.map(async (call) => {
          try {
            const result = await this.runOnMock(mock, call.request);
            call.resolve(result);
          } catch (err) {
            call.reject(err);
          }
        })
      );
    })();
  }

  private async runFallback<K extends EngineRpcMethod>(
    method: K,
    args: EngineMethodArgs[K]
  ): Promise<unknown> {
    if (this.fallbackInitPromise) await this.fallbackInitPromise;
    const mock = this.fallback;
    if (!mock) throw new Error('MockGyroEngine fallback is unavailable.');
    const request = this.makeRequest(0, method, args);
    return this.runOnMock(mock, request);
  }

  private makeRequest<K extends EngineRpcMethod>(
    id: number,
    method: K,
    args: EngineMethodArgs[K]
  ): EngineWorkerRequest {
    if (args === undefined) {
      return { id, method } as EngineWorkerRequest;
    }
    return { id, method, args } as EngineWorkerRequest;
  }

  private async runOnMock(mock: MockGyroEngine, request: EngineWorkerRequest): Promise<unknown> {
    switch (request.method) {
      case 'init':
        await mock.init();
        return undefined;
      case 'loadTelemetryFromFile':
        return mock.loadTelemetryFromFile(request.args.file, request.args.metaHint);
      case 'loadExternalGyroFile':
        return mock.loadExternalGyroFile(request.args.file);
      case 'loadCustomLensProfileJson': {
        const mockApi: GyroEngineApi = mock;
        return mockApi.loadCustomLensProfileJson
          ? mockApi.loadCustomLensProfileJson(request.args.jsonStr)
          : null;
      }
      case 'clearLensProfile': {
        const mockApi: GyroEngineApi = mock;
        return mockApi.clearLensProfile ? mockApi.clearLensProfile() : undefined;
      }
      case 'searchLensProfiles':
        return mock.searchLensProfiles(request.args.query);
      case 'selectLensProfile':
        return mock.selectLensProfile(request.args.identifier);
      case 'updateParams':
        return mock.updateParams(request.args.patch);
      case 'computeFrameUniforms':
        return mock.computeFrameUniforms(
          request.args.timestampMs,
          request.args.outW,
          request.args.outH
        );
      case 'exportGyroflowProjectJson':
        return mock.exportGyroflowProjectJson();
      case 'beginAutoSync':
        return mock.beginAutoSync(
          request.args.settings,
          request.args.trimStartMs,
          request.args.trimEndMs
        );
      case 'feedAutoSyncFrame':
        return mock.feedAutoSyncFrame(
          request.args.frameNo,
          request.args.timestampUs,
          request.args.width,
          request.args.height,
          request.args.luma
        );
      case 'finishAutoSync':
        return mock.finishAutoSync();
      case 'clearSyncPoints':
        return mock.clearSyncPoints();
      case 'setSyncPointOffset':
        return mock.setSyncPointOffset(request.args.timestampMs, request.args.offsetMs);
      case 'getO4Diagnostics': {
        const mockApi: GyroEngineApi = mock;
        return mockApi.getO4Diagnostics ? mockApi.getO4Diagnostics() : null;
      }
      case 'beginOpticalCorrection':
        return mock.beginOpticalCorrection(
          request.args.trackedWidth,
          request.args.trackedHeight,
          request.args.trimStartMs,
          request.args.trimEndMs
        );
      case 'feedOpticalPairs':
        return mock.feedOpticalPairs(request.args.pairs);
      case 'finishOpticalCorrection':
        return mock.finishOpticalCorrection(request.args.strength, request.args.perFrame);
      case 'updateOpticalCorrection':
        return mock.updateOpticalCorrection(
          request.args.enabled,
          request.args.strength,
          request.args.perFrame
        );
      case 'clearOpticalCorrection':
        return mock.clearOpticalCorrection();
      case 'getOpticalCorrectionInfo':
        return mock.getOpticalCorrectionInfo();
      default: {
        const exhaustive: never = request;
        throw new Error(`Unsupported RPC method: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  private request<K extends EngineRpcMethod>(
    method: K,
    args: EngineMethodArgs[K],
    transfer?: Transferable[]
  ): Promise<EngineMethodResults[K]> {
    return new Promise<EngineMethodResults[K]>((resolve, reject) => {
      if (this.disposed) {
        reject(new Error('WorkerGyroEngine has been disposed.'));
        return;
      }

      if (this.fallbackMode) {
        void this.runFallback(method, args).then(
          (value) => resolve(value as EngineMethodResults[K]),
          (error) => reject(error)
        );
        return;
      }

      const worker = this.worker;
      if (!worker) {
        this.activateFallback(new Error('Gyroflux engine worker is unavailable.'));
        void this.runFallback(method, args).then(
          (value) => resolve(value as EngineMethodResults[K]),
          (error) => reject(error)
        );
        return;
      }

      const id = this.nextId++;
      const request = this.makeRequest(id, method, args);
      this.pending.set(id, {
        id,
        request,
        resolve: (value) => resolve(value as EngineMethodResults[K]),
        reject,
      });

      try {
        if (transfer && transfer.length > 0) {
          worker.postMessage(request, transfer);
        } else {
          worker.postMessage(request);
        }
      } catch (error) {
        // Keep the entry in `pending` so `activateFallback` replays it on the mock engine.
        this.activateFallback(error);
      }
    });
  }

  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.request('init', undefined).catch((error) => {
        this.initPromise = null;
        throw error;
      });
    }
    return this.initPromise;
  }

  loadTelemetryFromFile(
    file: File,
    metaHint?: {
      width: number;
      height: number;
      fps: number;
      durationMs: number;
      frameCount: number;
      codec?: string;
    }
  ): Promise<VideoSummary> {
    return this.request('loadTelemetryFromFile', { file, metaHint });
  }

  loadExternalGyroFile(file: File): Promise<void> {
    return this.request('loadExternalGyroFile', { file });
  }

  loadCustomLensProfileJson(jsonStr: string): Promise<LensProfileSummary | null> {
    return this.request('loadCustomLensProfileJson', { jsonStr });
  }

  clearLensProfile(): Promise<void> {
    return this.request('clearLensProfile', undefined);
  }

  searchLensProfiles(query: string): Promise<LensProfileSummary[]> {
    return this.request('searchLensProfiles', { query });
  }

  selectLensProfile(identifier: string): Promise<void> {
    return this.request('selectLensProfile', { identifier });
  }

  updateParams(patch: Partial<StabilizationParams>): Promise<{
    params: StabilizationParams;
    chart: GyroChartData;
  }> {
    return this.request('updateParams', { patch });
  }

  computeFrameUniforms(
    timestampMs: number,
    outW: number,
    outH: number
  ): Promise<FrameUniformPacket> {
    return this.request('computeFrameUniforms', { timestampMs, outW, outH });
  }

  exportGyroflowProjectJson(): Promise<string> {
    return this.request('exportGyroflowProjectJson', undefined);
  }

  beginAutoSync(
    settings: SyncSettings,
    trimStartMs: number,
    trimEndMs: number
  ): Promise<SyncWindowPlan> {
    return this.request('beginAutoSync', { settings, trimStartMs, trimEndMs });
  }

  feedAutoSyncFrame(
    frameNo: number,
    timestampUs: number,
    width: number,
    height: number,
    luma: Uint8Array
  ): Promise<void> {
    const transfer: Transferable[] | undefined =
      luma.byteOffset === 0 &&
      luma.byteLength === luma.buffer.byteLength &&
      luma.buffer instanceof ArrayBuffer
        ? [luma.buffer]
        : undefined;
    return this.request(
      'feedAutoSyncFrame',
      { frameNo, timestampUs, width, height, luma },
      transfer
    );
  }

  finishAutoSync(): Promise<{ points: SyncPointResult[]; chart: GyroChartData }> {
    return this.request('finishAutoSync', undefined);
  }

  clearSyncPoints(): Promise<GyroChartData> {
    return this.request('clearSyncPoints', undefined);
  }

  setSyncPointOffset(timestampMs: number, offsetMs: number): Promise<GyroChartData> {
    return this.request('setSyncPointOffset', { timestampMs, offsetMs });
  }

  getO4Diagnostics(): Promise<O4Diagnostics | null> {
    return this.request('getO4Diagnostics', undefined);
  }

  beginOpticalCorrection(
    trackedWidth: number,
    trackedHeight: number,
    trimStartMs: number,
    trimEndMs: number
  ): Promise<void> {
    return this.request('beginOpticalCorrection', {
      trackedWidth,
      trackedHeight,
      trimStartMs,
      trimEndMs,
    });
  }

  feedOpticalPairs(pairs: OpticalTrackedPair[]): Promise<void> {
    const buffers = new Set<ArrayBuffer>();
    for (const pair of pairs) {
      if (
        pair.ids.byteOffset === 0 &&
        pair.ids.byteLength === pair.ids.buffer.byteLength &&
        pair.ids.buffer instanceof ArrayBuffer
      ) {
        buffers.add(pair.ids.buffer);
      }
      if (
        pair.coords.byteOffset === 0 &&
        pair.coords.byteLength === pair.coords.buffer.byteLength &&
        pair.coords.buffer instanceof ArrayBuffer
      ) {
        buffers.add(pair.coords.buffer);
      }
    }
    const transfer = buffers.size > 0 ? Array.from(buffers) : undefined;
    return this.request('feedOpticalPairs', { pairs }, transfer);
  }

  finishOpticalCorrection(
    strength: number,
    perFrame: boolean
  ): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
    return this.request('finishOpticalCorrection', { strength, perFrame });
  }

  updateOpticalCorrection(
    enabled: boolean,
    strength: number,
    perFrame: boolean
  ): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
    return this.request('updateOpticalCorrection', { enabled, strength, perFrame });
  }

  clearOpticalCorrection(): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
    return this.request('clearOpticalCorrection', undefined);
  }

  getOpticalCorrectionInfo(): Promise<OpticalCorrectionInfo> {
    return this.request('getOpticalCorrectionInfo', undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.worker?.terminate();
    } catch {
      /* ignore */
    }
    this.worker = null;
    const error = new Error('WorkerGyroEngine has been disposed.');
    for (const call of this.pending.values()) call.reject(error);
    this.pending.clear();
    this.fallback = null;
    this.fallbackInitPromise = null;
  }
}
