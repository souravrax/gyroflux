// SPDX-License-Identifier: GPL-3.0-or-later
import { MockGyroEngine } from '../contracts/mockEngine';
import {
  KERNEL_PARAMS_BYTE_SIZE,
  MATRIX_STRIDE_FLOATS,
  type FrameUniformPacket,
  type GyroChartData,
  type GyroEngineApi,
} from '../contracts/types';
import type {
  EngineWorkerFailure,
  EngineWorkerRequest,
  EngineWorkerResponse,
} from './protocol';
import { normalizeFrameUniformPacket, WasmGyroEngineAdapter } from './wasmAdapter';
import { assertWasmEngineSurface, loadWasmModule } from './wasmLoader';

const workerScope = self as unknown as DedicatedWorkerGlobalScope;
const LENS_PROFILES_URL = `${workerScope.location.origin}/lens_profiles.json`;

interface InvocationOutcome {
  result: unknown;
  transfer?: Transferable[];
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return String(error);
}

function cloneChartForTransfer(chart: GyroChartData): {
  chart: GyroChartData;
  transfer: Transferable[];
} {
  const timestampsMs = new Float64Array(chart.timestampsMs);
  const rawX = new Float32Array(chart.rawX);
  const rawY = new Float32Array(chart.rawY);
  const rawZ = new Float32Array(chart.rawZ);
  const smoothX = new Float32Array(chart.smoothX);
  const smoothY = new Float32Array(chart.smoothY);
  const smoothZ = new Float32Array(chart.smoothZ);
  const spikeTimestampsMs = new Float64Array(chart.spikeTimestampsMs);
  const syncOffsetsMs = Array.isArray(chart.syncOffsetsMs)
    ? chart.syncOffsetsMs.map((entry) => ({
        timestampMs: entry.timestampMs,
        offsetMs: entry.offsetMs,
      }))
    : [];

  const buffers = new Set<ArrayBuffer>();
  for (const array of [
    timestampsMs,
    rawX,
    rawY,
    rawZ,
    smoothX,
    smoothY,
    smoothZ,
    spikeTimestampsMs,
  ]) {
    buffers.add(array.buffer as ArrayBuffer);
  }

  const clonedChart: GyroChartData = {
    timestampsMs,
    rawX,
    rawY,
    rawZ,
    smoothX,
    smoothY,
    smoothZ,
    spikeTimestampsMs,
    syncOffsetsMs,
  };
  const optionalFloat32Keys = [
    'quatX',
    'quatY',
    'quatZ',
    'quatW',
    'smoothQuatX',
    'smoothQuatY',
    'smoothQuatZ',
    'smoothQuatW',
    'zoomFov',
    'unscrubbedX',
    'unscrubbedY',
    'unscrubbedZ',
  ] as const;
  for (const key of optionalFloat32Keys) {
    const source = chart[key];
    if (source) {
      const cloned = new Float32Array(source);
      clonedChart[key] = cloned;
      buffers.add(cloned.buffer as ArrayBuffer);
    }
  }
  if (chart.stats) {
    clonedChart.stats = { ...chart.stats };
  }

  return {
    chart: clonedChart,
    transfer: Array.from(buffers),
  };
}

function buildTransferablePacket(packet: FrameUniformPacket): {
  packet: FrameUniformPacket;
  transfer: Transferable[];
} {
  const kernelParamsBuffer = new ArrayBuffer(KERNEL_PARAMS_BYTE_SIZE);
  const target = new Uint8Array(kernelParamsBuffer);
  const sourceBytes = new Uint8Array(
    packet.kernelParamsBuffer,
    0,
    Math.min(packet.kernelParamsBuffer.byteLength, KERNEL_PARAMS_BYTE_SIZE)
  );
  target.set(sourceBytes);

  const matrices = new Float32Array(packet.matrices);
  const matrixCount =
    Number.isFinite(packet.matrixCount) && packet.matrixCount >= 1
      ? Math.max(1, Math.floor(packet.matrixCount))
      : Math.max(1, Math.floor(matrices.length / MATRIX_STRIDE_FLOATS));

  const result: FrameUniformPacket = {
    kernelParamsBuffer,
    matrices,
    matrixCount,
  };
  if (typeof packet.zoomPercent === 'number' && Number.isFinite(packet.zoomPercent)) {
    result.zoomPercent = packet.zoomPercent;
  }
  const transfer: Transferable[] = [
    kernelParamsBuffer,
    matrices.buffer as ArrayBuffer,
  ];

  if (packet.meshData && packet.meshData.length > 0) {
    const meshData = new Float32Array(packet.meshData);
    result.meshData = meshData;
    transfer.push(meshData.buffer as ArrayBuffer);
  }

  return { packet: result, transfer };
}

class WorkerEngineHost {
  private engine: GyroEngineApi | null = null;
  private initPromise: Promise<void> | null = null;

  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initInternal();
    }
    return this.initPromise;
  }

  private async initInternal(): Promise<void> {
    try {
      const wasmModule = await loadWasmModule();
      await Promise.resolve(wasmModule.default());
      if (typeof wasmModule.init_panic_hook === 'function') {
        try {
          wasmModule.init_panic_hook();
        } catch (error) {
          console.warn('[gyroflux worker] init_panic_hook failed:', error);
        }
      }

      const wasmEngine = new wasmModule.GyrofluxWasmEngine();
      assertWasmEngineSurface(wasmEngine);

      if (typeof wasmEngine.load_lens_profiles_json === 'function') {
        try {
          const response = await fetch(LENS_PROFILES_URL);
          if (response.ok) {
            const jsonText = await response.text();
            if (jsonText.trim()) {
              await Promise.resolve(wasmEngine.load_lens_profiles_json(jsonText));
            }
          } else {
            console.warn(
              `[gyroflux worker] /lens_profiles.json unavailable (HTTP ${response.status}); using bundled profiles.`
            );
          }
        } catch (error) {
          console.warn(
            '[gyroflux worker] Failed to fetch /lens_profiles.json; using bundled profiles.',
            error
          );
        }
      }

      const adapter = new WasmGyroEngineAdapter(wasmEngine);
      await adapter.init();
      this.engine = adapter;
      console.info('[gyroflux worker] gyroflux-wasm engine ready.');
    } catch (error) {
      console.warn(
        '[gyroflux worker] WASM engine unavailable; falling back to MockGyroEngine.',
        error
      );
      const mock = new MockGyroEngine();
      await mock.init();
      this.engine = mock;
    }
  }

  private async getEngine(): Promise<GyroEngineApi> {
    await this.init();
    if (!this.engine) throw new Error('Gyroflux engine failed to initialize.');
    return this.engine;
  }

  async invoke(request: EngineWorkerRequest): Promise<InvocationOutcome> {
    switch (request.method) {
      case 'init': {
        await this.init();
        return { result: undefined };
      }
      case 'loadTelemetryFromFile': {
        const engine = await this.getEngine();
        const result = await engine.loadTelemetryFromFile(
          request.args.file,
          request.args.metaHint
        );
        return { result };
      }
      case 'loadExternalGyroFile': {
        const engine = await this.getEngine();
        await engine.loadExternalGyroFile(request.args.file);
        return { result: undefined };
      }
      case 'loadCustomLensProfileJson': {
        const engine = await this.getEngine();
        const result = engine.loadCustomLensProfileJson
          ? await engine.loadCustomLensProfileJson(request.args.jsonStr)
          : null;
        return { result: result ?? null };
      }
      case 'clearLensProfile': {
        const engine = await this.getEngine();
        if (engine.clearLensProfile) {
          await engine.clearLensProfile();
        }
        return { result: undefined };
      }
      case 'searchLensProfiles': {
        const engine = await this.getEngine();
        const result = await engine.searchLensProfiles(request.args.query);
        return { result };
      }
      case 'selectLensProfile': {
        const engine = await this.getEngine();
        await engine.selectLensProfile(request.args.identifier);
        return { result: undefined };
      }
      case 'updateParams': {
        const engine = await this.getEngine();
        const result = await engine.updateParams(request.args.patch);
        const cloned = cloneChartForTransfer(result.chart);
        return {
          result: { params: result.params, chart: cloned.chart },
          transfer: cloned.transfer,
        };
      }
      case 'computeFrameUniforms': {
        const engine = await this.getEngine();
        const rawPacket = await engine.computeFrameUniforms(
          request.args.timestampMs,
          request.args.outW,
          request.args.outH
        );
        const normalized =
          rawPacket instanceof Object && 'kernelParamsBuffer' in rawPacket
            ? rawPacket
            : normalizeFrameUniformPacket(rawPacket);
        const built = buildTransferablePacket(normalized);
        return { result: built.packet, transfer: built.transfer };
      }
      case 'exportGyroflowProjectJson': {
        const engine = await this.getEngine();
        const result = await engine.exportGyroflowProjectJson();
        return { result };
      }
      case 'beginAutoSync': {
        const engine = await this.getEngine();
        if (typeof engine.beginAutoSync !== 'function') {
          throw new Error('The active Gyroflux engine does not implement beginAutoSync.');
        }
        const result = await engine.beginAutoSync(
          request.args.settings,
          request.args.trimStartMs,
          request.args.trimEndMs
        );
        return { result };
      }
      case 'feedAutoSyncFrame': {
        const engine = await this.getEngine();
        if (typeof engine.feedAutoSyncFrame !== 'function') {
          throw new Error('The active Gyroflux engine does not implement feedAutoSyncFrame.');
        }
        await engine.feedAutoSyncFrame(
          request.args.frameNo,
          request.args.timestampUs,
          request.args.width,
          request.args.height,
          request.args.luma
        );
        return { result: undefined };
      }
      case 'finishAutoSync': {
        const engine = await this.getEngine();
        if (typeof engine.finishAutoSync !== 'function') {
          throw new Error('The active Gyroflux engine does not implement finishAutoSync.');
        }
        const result = await engine.finishAutoSync();
        const cloned = cloneChartForTransfer(result.chart);
        return {
          result: { points: result.points, chart: cloned.chart },
          transfer: cloned.transfer,
        };
      }
      case 'clearSyncPoints': {
        const engine = await this.getEngine();
        if (typeof engine.clearSyncPoints !== 'function') {
          throw new Error('The active Gyroflux engine does not implement clearSyncPoints.');
        }
        const chart = await engine.clearSyncPoints();
        const cloned = cloneChartForTransfer(chart);
        return { result: cloned.chart, transfer: cloned.transfer };
      }
      case 'setSyncPointOffset': {
        const engine = await this.getEngine();
        if (typeof engine.setSyncPointOffset !== 'function') {
          throw new Error('The active Gyroflux engine does not implement setSyncPointOffset.');
        }
        const chart = await engine.setSyncPointOffset(
          request.args.timestampMs,
          request.args.offsetMs
        );
        const cloned = cloneChartForTransfer(chart);
        return { result: cloned.chart, transfer: cloned.transfer };
      }
      case 'getO4Diagnostics': {
        const engine = await this.getEngine();
        const result = engine.getO4Diagnostics ? await engine.getO4Diagnostics() : null;
        return { result };
      }
      case 'beginOpticalCorrection': {
        const engine = await this.getEngine();
        if (typeof engine.beginOpticalCorrection !== 'function') {
          throw new Error('The active Gyroflux engine does not implement beginOpticalCorrection.');
        }
        await engine.beginOpticalCorrection(
          request.args.trackedWidth,
          request.args.trackedHeight,
          request.args.trimStartMs,
          request.args.trimEndMs
        );
        return { result: undefined };
      }
      case 'feedOpticalPairs': {
        const engine = await this.getEngine();
        if (typeof engine.feedOpticalPairs !== 'function') {
          throw new Error('The active Gyroflux engine does not implement feedOpticalPairs.');
        }
        await engine.feedOpticalPairs(request.args.pairs);
        return { result: undefined };
      }
      case 'finishOpticalCorrection': {
        const engine = await this.getEngine();
        if (typeof engine.finishOpticalCorrection !== 'function') {
          throw new Error('The active Gyroflux engine does not implement finishOpticalCorrection.');
        }
        const result = await engine.finishOpticalCorrection(
          request.args.strength,
          request.args.perFrame
        );
        const cloned = cloneChartForTransfer(result.chart);
        return {
          result: { info: result.info, chart: cloned.chart },
          transfer: cloned.transfer,
        };
      }
      case 'updateOpticalCorrection': {
        const engine = await this.getEngine();
        if (typeof engine.updateOpticalCorrection !== 'function') {
          throw new Error('The active Gyroflux engine does not implement updateOpticalCorrection.');
        }
        const result = await engine.updateOpticalCorrection(
          request.args.enabled,
          request.args.strength,
          request.args.perFrame
        );
        const cloned = cloneChartForTransfer(result.chart);
        return {
          result: { info: result.info, chart: cloned.chart },
          transfer: cloned.transfer,
        };
      }
      case 'clearOpticalCorrection': {
        const engine = await this.getEngine();
        if (typeof engine.clearOpticalCorrection !== 'function') {
          throw new Error('The active Gyroflux engine does not implement clearOpticalCorrection.');
        }
        const result = await engine.clearOpticalCorrection();
        const cloned = cloneChartForTransfer(result.chart);
        return {
          result: { info: result.info, chart: cloned.chart },
          transfer: cloned.transfer,
        };
      }
      case 'getOpticalCorrectionInfo': {
        const engine = await this.getEngine();
        if (typeof engine.getOpticalCorrectionInfo !== 'function') {
          return {
            result: {
              available: false,
              hasCorrection: false,
              enabled: false,
              applied: false,
              stale: false,
              hasMotion: false,
              strength: 1,
              perFrame: false,
              frames: 0,
              measuredFrames: 0,
              rmsDeg: 0,
            },
          };
        }
        const result = await engine.getOpticalCorrectionInfo();
        return { result };
      }
      default: {
        const exhaustive: never = request;
        throw new Error(`Unsupported worker RPC method: ${JSON.stringify(exhaustive)}`);
      }
    }
  }
}

function postResponse(response: EngineWorkerResponse, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    workerScope.postMessage(response, transfer);
  } else {
    workerScope.postMessage(response);
  }
}

const host = new WorkerEngineHost();
let requestQueue: Promise<void> = Promise.resolve();

async function processRequest(request: EngineWorkerRequest): Promise<void> {
  try {
    const outcome = await host.invoke(request);
    const response = { id: request.id, ok: true, result: outcome.result } as EngineWorkerResponse;
    postResponse(response, outcome.transfer);
  } catch (error) {
    const failure: EngineWorkerFailure = {
      id: request.id,
      ok: false,
      error: describeError(error),
    };
    if (error instanceof Error && error.stack) failure.stack = error.stack;
    workerScope.postMessage(failure);
  }
}

workerScope.addEventListener('message', (event: MessageEvent<EngineWorkerRequest>) => {
  const request = event.data;
  if (
    !request ||
    typeof request !== 'object' ||
    typeof (request as { id?: unknown }).id !== 'number' ||
    typeof (request as { method?: unknown }).method !== 'string'
  ) {
    return;
  }
  requestQueue = requestQueue.then(
    () => processRequest(request),
    () => processRequest(request)
  );
});
