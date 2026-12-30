// SPDX-License-Identifier: GPL-3.0-or-later
import {
  DEFAULT_STABILIZATION_PARAMS,
  KERNEL_PARAMS_BYTE_SIZE,
  MATRIX_STRIDE_FLOATS,
  type FrameUniformPacket,
  type GyroChartData,
  type GyroEngineApi,
  type IntegrationMethod,
  type LensProfileSummary,
  type O4Diagnostics,
  type O4SpikeAxis,
  type O4SpikeDetail,
  type OpticalCorrectionInfo,
  type OpticalTrackedPair,
  type ReadoutDirection,
  type StabilizationParams,
  type SyncPointResult,
  type SyncSettings,
  type SyncWindowPlan,
  type VideoSummary,
} from '../contracts/types';
import type { TelemetryMetaHint } from './protocol';
import type { WasmGyroEngineHandle } from './wasmLoader';

type UnknownRecord = Record<string, unknown>;

interface FieldLookup {
  found: boolean;
  value: unknown;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function asRecord(value: unknown): UnknownRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  if (Array.isArray(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return null;
  return value as UnknownRecord;
}

function getField(record: UnknownRecord, keys: string[]): FieldLookup {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      const value = record[key];
      if (value !== undefined) return { found: true, value };
    }
  }
  return { found: false, value: undefined };
}

function toNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function toStringValue(value: unknown, fallback: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function toBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no' || lower === '') return false;
  }
  return fallback;
}

function toEnumValue<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    for (const item of allowed) {
      if (item.toLowerCase() === normalized) return item;
    }
  }
  return fallback;
}

function numericKeys(value: UnknownRecord): string[] {
  return Object.keys(value)
    .filter((key) => /^\d+$/.test(key))
    .sort((a, b) => Number(a) - Number(b));
}

function toFloat32Array(value: unknown): Float32Array {
  if (value === null || value === undefined) return new Float32Array(0);
  if (value instanceof Float32Array) return new Float32Array(value);
  if (value instanceof ArrayBuffer) return new Float32Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) return new Float32Array(0);
    const source = value as unknown as ArrayLike<number>;
    return Float32Array.from(source, (n) => (Number.isFinite(Number(n)) ? Number(n) : 0));
  }
  if (Array.isArray(value)) {
    return Float32Array.from(value, (n) => (Number.isFinite(Number(n)) ? Number(n) : 0));
  }
  const record = asRecord(parseMaybeJson(value));
  if (record) {
    if (record.buffer instanceof ArrayBuffer) {
      return new Float32Array(record.buffer.slice(0));
    }
    const keys = numericKeys(record);
    if (keys.length > 0) {
      return Float32Array.from(keys, (key) => toNumber(record[key], 0));
    }
  }
  return new Float32Array(0);
}

function toFloat64Array(value: unknown): Float64Array {
  if (value === null || value === undefined) return new Float64Array(0);
  if (value instanceof Float64Array) return new Float64Array(value);
  if (value instanceof ArrayBuffer) return new Float64Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) return new Float64Array(0);
    const source = value as unknown as ArrayLike<number>;
    return Float64Array.from(source, (n) => (Number.isFinite(Number(n)) ? Number(n) : 0));
  }
  if (Array.isArray(value)) {
    return Float64Array.from(value, (n) => (Number.isFinite(Number(n)) ? Number(n) : 0));
  }
  const record = asRecord(parseMaybeJson(value));
  if (record) {
    if (record.buffer instanceof ArrayBuffer) {
      return new Float64Array(record.buffer.slice(0));
    }
    const keys = numericKeys(record);
    if (keys.length > 0) {
      return Float64Array.from(keys, (key) => toNumber(record[key], 0));
    }
  }
  return new Float64Array(0);
}

function toKernelParamsArrayBuffer(value: unknown): ArrayBuffer {
  const out = new ArrayBuffer(KERNEL_PARAMS_BYTE_SIZE);
  const target = new Uint8Array(out);
  const parsed = parseMaybeJson(value);
  let source: Uint8Array | null = null;

  if (parsed instanceof ArrayBuffer) {
    source = new Uint8Array(parsed);
  } else if (ArrayBuffer.isView(parsed)) {
    source = new Uint8Array(parsed.buffer, parsed.byteOffset, parsed.byteLength);
  } else if (Array.isArray(parsed)) {
    source = Uint8Array.from(parsed, (n) => toNumber(n, 0) & 0xff);
  } else {
    const record = asRecord(parsed);
    if (record) {
      if (record.buffer instanceof ArrayBuffer) {
        source = new Uint8Array(record.buffer);
      } else if (Array.isArray(record.data)) {
        source = Uint8Array.from(record.data, (n) => toNumber(n, 0) & 0xff);
      } else {
        const keys = numericKeys(record);
        if (keys.length > 0) {
          source = Uint8Array.from(keys, (key) => toNumber(record[key], 0) & 0xff);
        }
      }
    }
  }

  if (source) {
    target.set(source.subarray(0, Math.min(source.length, target.length)));
  }
  return out;
}

function camelToSnake(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function paramKeys(camelKey: string): string[] {
  const snakeKey = camelToSnake(camelKey);
  return snakeKey === camelKey ? [camelKey] : [camelKey, snakeKey];
}

export function normalizeStabilizationParams(
  raw: unknown,
  fallback: StabilizationParams
): StabilizationParams {
  const record = asRecord(parseMaybeJson(raw));
  if (!record) {
    return {
      ...fallback,
      o4ExcludedSpikesMs: Array.isArray(fallback.o4ExcludedSpikesMs)
        ? [...fallback.o4ExcludedSpikesMs]
        : [],
    };
  }

  const bool = (key: string, fb: boolean): boolean => {
    const field = getField(record, paramKeys(key));
    return field.found ? toBoolean(field.value, fb) : fb;
  };
  const num = (key: string, fb: number): number => {
    const field = getField(record, paramKeys(key));
    return field.found ? toNumber(field.value, fb) : fb;
  };
  const str = (key: string, fb: string): string => {
    const field = getField(record, paramKeys(key));
    return field.found ? toStringValue(field.value, fb) : fb;
  };
  const enumValue = <T extends string>(
    key: string,
    allowed: readonly T[],
    fb: T
  ): T => {
    const field = getField(record, paramKeys(key));
    return field.found ? toEnumValue(field.value, allowed, fb) : fb;
  };
  const numArray = (key: string, fb: number[]): number[] => {
    const field = getField(record, paramKeys(key));
    const fallbackCopy = Array.isArray(fb) ? [...fb] : [];
    if (!field.found) return fallbackCopy;
    const parsed = parseMaybeJson(field.value);
    if (Array.isArray(parsed)) {
      return parsed
        .map((item) => toNumber(item, NaN))
        .filter((value) => Number.isFinite(value));
    }
    if (ArrayBuffer.isView(parsed) && !(parsed instanceof DataView)) {
      const source = parsed as unknown as ArrayLike<number>;
      const out: number[] = [];
      for (let i = 0; i < source.length; i += 1) {
        const value = toNumber(source[i], NaN);
        if (Number.isFinite(value)) out.push(value);
      }
      return out;
    }
    return fallbackCopy;
  };

  return {
    enabled: bool('enabled', fallback.enabled),
    smoothingMethod: enumValue(
      'smoothingMethod',
      ['none', 'default', 'plain3d', 'fixed', 'optimal', 'per_axis'] as const,
      fallback.smoothingMethod
    ),
    smoothness: num('smoothness', fallback.smoothness),
    perAxis: bool('perAxis', fallback.perAxis),
    smoothnessPitch: num('smoothnessPitch', fallback.smoothnessPitch),
    smoothnessYaw: num('smoothnessYaw', fallback.smoothnessYaw),
    smoothnessRoll: num('smoothnessRoll', fallback.smoothnessRoll),
    maxSmoothness: num('maxSmoothness', fallback.maxSmoothness),
    maxSmoothnessAtHighVelocity: num(
      'maxSmoothnessAtHighVelocity',
      fallback.maxSmoothnessAtHighVelocity
    ),
    secondPass: bool('secondPass', fallback.secondPass),
    fov: num('fov', fallback.fov),
    fovOverview: bool('fovOverview', fallback.fovOverview),
    showSafeArea: bool('showSafeArea', fallback.showSafeArea),
    lensCorrectionAmount: num('lensCorrectionAmount', fallback.lensCorrectionAmount),
    adaptiveZoom: num('adaptiveZoom', fallback.adaptiveZoom),
    zoomingMethod: enumValue(
      'zoomingMethod',
      ['dynamic', 'static', 'disabled'] as const,
      fallback.zoomingMethod
    ),
    zoomingAlgorithm: enumValue(
      'zoomingAlgorithm',
      ['gaussian', 'envelope'] as const,
      fallback.zoomingAlgorithm
    ),
    zoomLimitPercent: num('zoomLimitPercent', fallback.zoomLimitPercent),
    zoomLimitIterations: num('zoomLimitIterations', fallback.zoomLimitIterations),
    horizonLockEnabled: bool('horizonLockEnabled', fallback.horizonLockEnabled),
    horizonLockAmount: num('horizonLockAmount', fallback.horizonLockAmount),
    horizonRollDeg: num('horizonRollDeg', fallback.horizonRollDeg),
    horizonLockPitchEnabled: bool(
      'horizonLockPitchEnabled',
      fallback.horizonLockPitchEnabled
    ),
    horizonLockPitchDeg: num('horizonLockPitchDeg', fallback.horizonLockPitchDeg),
    horizonAutoLock: bool('horizonAutoLock', fallback.horizonAutoLock),
    turnThreshold: num('turnThreshold', fallback.turnThreshold),
    turnSmoothnessMs: num('turnSmoothnessMs', fallback.turnSmoothnessMs),
    turnMultiplier: num('turnMultiplier', fallback.turnMultiplier),
    frameReadoutTimeMs: num('frameReadoutTimeMs', fallback.frameReadoutTimeMs),
    frameReadoutDirection: enumValue(
      'frameReadoutDirection',
      ['top_to_bottom', 'bottom_to_top', 'left_to_right', 'right_to_left'] as const,
      fallback.frameReadoutDirection
    ),
    videoSpeed: num('videoSpeed', fallback.videoSpeed),
    videoSpeedAffectsSmoothing: bool(
      'videoSpeedAffectsSmoothing',
      fallback.videoSpeedAffectsSmoothing
    ),
    videoSpeedAffectsZooming: bool(
      'videoSpeedAffectsZooming',
      fallback.videoSpeedAffectsZooming
    ),
    additionalRotationPitch: num(
      'additionalRotationPitch',
      fallback.additionalRotationPitch
    ),
    additionalRotationYaw: num('additionalRotationYaw', fallback.additionalRotationYaw),
    additionalRotationRoll: num('additionalRotationRoll', fallback.additionalRotationRoll),
    videoRotationDeg: num('videoRotationDeg', fallback.videoRotationDeg),
    outputProjection: enumValue(
      'outputProjection',
      [
        'automatic',
        'rectilinear',
        'stereographic',
        'equidistant',
        'equisolid',
        'orthographic',
      ] as const,
      fallback.outputProjection
    ),
    underwater: bool('underwater', fallback.underwater),
    lowPassFilterEnabled: bool('lowPassFilterEnabled', fallback.lowPassFilterEnabled),
    lowPassFilterHz: num('lowPassFilterHz', fallback.lowPassFilterHz),
    medianFilterEnabled: bool('medianFilterEnabled', fallback.medianFilterEnabled),
    medianFilterSamples: num('medianFilterSamples', fallback.medianFilterSamples),
    imuRotationEnabled: bool('imuRotationEnabled', fallback.imuRotationEnabled),
    imuRotationPitch: num('imuRotationPitch', fallback.imuRotationPitch),
    imuRotationRoll: num('imuRotationRoll', fallback.imuRotationRoll),
    imuRotationYaw: num('imuRotationYaw', fallback.imuRotationYaw),
    gyroBiasEnabled: bool('gyroBiasEnabled', fallback.gyroBiasEnabled),
    gyroBiasX: num('gyroBiasX', fallback.gyroBiasX),
    gyroBiasY: num('gyroBiasY', fallback.gyroBiasY),
    gyroBiasZ: num('gyroBiasZ', fallback.gyroBiasZ),
    imuOrientation: str('imuOrientation', fallback.imuOrientation),
    integrationMethod: enumValue(
      'integrationMethod',
      [
        'none',
        'complementary',
        'vqf',
        'simple_gyro',
        'simple_gyro_accel',
        'mahony',
        'madgwick',
      ] as const,
      fallback.integrationMethod
    ),
    gyroOffsetMs: num('gyroOffsetMs', fallback.gyroOffsetMs),
    o4GyroScrubEnabled: bool('o4GyroScrubEnabled', fallback.o4GyroScrubEnabled),
    o4ScrubSensitivity: enumValue(
      'o4ScrubSensitivity',
      ['conservative', 'balanced', 'aggressive'] as const,
      fallback.o4ScrubSensitivity
    ),
    o4RemoveTail: bool('o4RemoveTail', fallback.o4RemoveTail),
    o4ExcludedSpikesMs: numArray('o4ExcludedSpikesMs', fallback.o4ExcludedSpikesMs),
    backgroundMode: enumValue(
      'backgroundMode',
      ['solid', 'repeat', 'mirror', 'margin_feather'] as const,
      fallback.backgroundMode
    ),
    backgroundColor: str('backgroundColor', fallback.backgroundColor),
    backgroundMargin: num('backgroundMargin', fallback.backgroundMargin),
    backgroundMarginFeather: num(
      'backgroundMarginFeather',
      fallback.backgroundMarginFeather
    ),
    interpolation: enumValue(
      'interpolation',
      [
        'Bilinear',
        'Bicubic',
        'Lanczos4',
        'EWA: RobidouxSharp',
        'EWA: Robidoux',
        'EWA: Mitchell',
        'EWA: Catmull-Rom',
      ] as const,
      fallback.interpolation
    ),
  };
}

export function normalizeChart(raw: unknown): GyroChartData {
  const outer = asRecord(parseMaybeJson(raw));
  const nested = outer ? asRecord(getField(outer, ['chart', 'gyroChart', 'gyro_chart']).value) : null;
  const record = nested ?? outer ?? {};

  const field = (keys: string[]): unknown => getField(record, keys).value;

  const syncRaw = parseMaybeJson(field(['syncOffsetsMs', 'sync_offsets_ms', 'sync_offsets']));
  const syncOffsetsMs: Array<{ timestampMs: number; offsetMs: number }> = [];
  if (syncRaw instanceof Map) {
    for (const [key, value] of syncRaw.entries()) {
      syncOffsetsMs.push({
        timestampMs: toNumber(key, 0),
        offsetMs: toNumber(value, 0),
      });
    }
  } else if (Array.isArray(syncRaw)) {
    for (const item of syncRaw) {
      const parsedItem = parseMaybeJson(item);
      if (Array.isArray(parsedItem) && parsedItem.length >= 2) {
        syncOffsetsMs.push({
          timestampMs: toNumber(parsedItem[0], 0),
          offsetMs: toNumber(parsedItem[1], 0),
        });
        continue;
      }
      const entry = asRecord(parsedItem);
      if (!entry) continue;
      syncOffsetsMs.push({
        timestampMs: toNumber(
          getField(entry, ['timestampMs', 'timestamp_ms', 'timestamp', 't']).value,
          0
        ),
        offsetMs: toNumber(getField(entry, ['offsetMs', 'offset_ms', 'offset']).value, 0),
      });
    }
  }

  const statsField = getField(record, [
    'stats',
    'stabilizationStats',
    'stabilization_stats',
  ]);
  const statsRecord = statsField.found
    ? asRecord(parseMaybeJson(statsField.value))
    : outer && nested
      ? asRecord(getField(outer, ['stats', 'stabilizationStats', 'stabilization_stats']).value)
      : null;

  const chart: GyroChartData = {
    timestampsMs: toFloat64Array(field(['timestampsMs', 'timestamps_ms', 'timestamps', 't'])),
    rawX: toFloat32Array(field(['rawX', 'raw_x', 'gyroX', 'gyro_x'])),
    rawY: toFloat32Array(field(['rawY', 'raw_y', 'gyroY', 'gyro_y'])),
    rawZ: toFloat32Array(field(['rawZ', 'raw_z', 'gyroZ', 'gyro_z'])),
    smoothX: toFloat32Array(field(['smoothX', 'smooth_x', 'smoothedX', 'smoothed_x'])),
    smoothY: toFloat32Array(field(['smoothY', 'smooth_y', 'smoothedY', 'smoothed_y'])),
    smoothZ: toFloat32Array(field(['smoothZ', 'smooth_z', 'smoothedZ', 'smoothed_z'])),
    spikeTimestampsMs: toFloat64Array(
      field([
        'spikeTimestampsMs',
        'spike_timestamps_ms',
        'spikes',
        'o4SpikesMs',
        'o4_spikes_ms',
      ])
    ),
    syncOffsetsMs,
  };

  const quatX = toFloat32Array(field(['quatX', 'quat_x', 'orgQuatX', 'org_quat_x']));
  const quatY = toFloat32Array(field(['quatY', 'quat_y', 'orgQuatY', 'org_quat_y']));
  const quatZ = toFloat32Array(field(['quatZ', 'quat_z', 'orgQuatZ', 'org_quat_z']));
  const quatW = toFloat32Array(field(['quatW', 'quat_w', 'orgQuatW', 'org_quat_w']));
  if (quatX.length > 0) chart.quatX = quatX;
  if (quatY.length > 0) chart.quatY = quatY;
  if (quatZ.length > 0) chart.quatZ = quatZ;
  if (quatW.length > 0) chart.quatW = quatW;

  const smoothQuatX = toFloat32Array(
    field(['smoothQuatX', 'smooth_quat_x', 'smoothedQuatX', 'smoothed_quat_x'])
  );
  const smoothQuatY = toFloat32Array(
    field(['smoothQuatY', 'smooth_quat_y', 'smoothedQuatY', 'smoothed_quat_y'])
  );
  const smoothQuatZ = toFloat32Array(
    field(['smoothQuatZ', 'smooth_quat_z', 'smoothedQuatZ', 'smoothed_quat_z'])
  );
  const smoothQuatW = toFloat32Array(
    field(['smoothQuatW', 'smooth_quat_w', 'smoothedQuatW', 'smoothed_quat_w'])
  );
  if (smoothQuatX.length > 0) chart.smoothQuatX = smoothQuatX;
  if (smoothQuatY.length > 0) chart.smoothQuatY = smoothQuatY;
  if (smoothQuatZ.length > 0) chart.smoothQuatZ = smoothQuatZ;
  if (smoothQuatW.length > 0) chart.smoothQuatW = smoothQuatW;

  const zoomFov = toFloat32Array(field(['zoomFov', 'zoom_fov', 'fovs', 'zoom']));
  if (zoomFov.length > 0) chart.zoomFov = zoomFov;

  const unscrubbedX = toFloat32Array(field(['unscrubbedX', 'unscrubbed_x']));
  const unscrubbedY = toFloat32Array(field(['unscrubbedY', 'unscrubbed_y']));
  const unscrubbedZ = toFloat32Array(field(['unscrubbedZ', 'unscrubbed_z']));
  if (unscrubbedX.length > 0) chart.unscrubbedX = unscrubbedX;
  if (unscrubbedY.length > 0) chart.unscrubbedY = unscrubbedY;
  if (unscrubbedZ.length > 0) chart.unscrubbedZ = unscrubbedZ;

  if (statsRecord) {
    const statsNum = (keys: string[]): number => {
      const statField = getField(statsRecord, keys);
      return statField.found ? toNumber(statField.value, 0) : 0;
    };
    chart.stats = {
      maxPitchDeg: statsNum(['maxPitchDeg', 'max_pitch_deg', 'maxPitch']),
      maxYawDeg: statsNum(['maxYawDeg', 'max_yaw_deg', 'maxYaw']),
      maxRollDeg: statsNum(['maxRollDeg', 'max_roll_deg', 'maxRoll']),
      maxZoomPercent: statsNum(['maxZoomPercent', 'max_zoom_percent', 'maxZoom']),
    };
  }

  return chart;
}

export function normalizeVideoSummary(
  raw: unknown,
  file: File,
  metaHint?: TelemetryMetaHint
): VideoSummary {
  const outer = asRecord(parseMaybeJson(raw));
  const record = outer ? asRecord(getField(outer, ['summary']).value) ?? outer : null;

  const fallback: VideoSummary = {
    filename: file.name,
    sizeBytes: file.size,
    width: metaHint?.width ?? 0,
    height: metaHint?.height ?? 0,
    fps: metaHint?.fps ?? 30,
    durationMs: metaHint?.durationMs ?? 0,
    frameCount: metaHint?.frameCount ?? 0,
    codec: metaHint?.codec ?? '',
    cameraModel: null,
    hasEmbeddedGyro: false,
    suspectedO4I469d: false,
    o4SpikesDetected: 0,
  };
  if (!record) return fallback;

  const numberField = (keys: string[], fb: number): number => {
    const field = getField(record, keys);
    return field.found ? toNumber(field.value, fb) : fb;
  };
  const stringField = (keys: string[], fb: string): string => {
    const field = getField(record, keys);
    return field.found ? toStringValue(field.value, fb) : fb;
  };
  const boolField = (keys: string[], fb: boolean): boolean => {
    const field = getField(record, keys);
    return field.found ? toBoolean(field.value, fb) : fb;
  };

  const cameraField = getField(record, ['cameraModel', 'camera_model']);
  let cameraModel: string | null = fallback.cameraModel;
  if (cameraField.found) {
    if (cameraField.value === null) cameraModel = null;
    else {
      const text = toStringValue(cameraField.value, '').trim();
      cameraModel = text ? text : null;
    }
  }

  let spikeCount = numberField(
    ['o4SpikesDetected', 'o4_spikes_detected', 'spikesDetected', 'spikes_detected'],
    -1
  );
  if (spikeCount < 0) {
    const spikesField = getField(record, [
      'spikeTimestampsMs',
      'spike_timestamps_ms',
      'spikes',
      'o4SpikeTimestampsMs',
    ]);
    if (spikesField.found) {
      const spikesValue = parseMaybeJson(spikesField.value);
      if (Array.isArray(spikesValue) || ArrayBuffer.isView(spikesValue)) {
        spikeCount = (spikesValue as ArrayLike<unknown>).length;
      } else {
        spikeCount = 0;
      }
    } else {
      spikeCount = fallback.o4SpikesDetected;
    }
  }
  spikeCount = Math.max(0, Math.round(spikeCount));

  const suspectedField = getField(record, [
    'suspectedO4I469d',
    'suspected_o4_i469d',
    'suspected_o4_i_469_d',
    'suspected_o4i469d',
  ]);

  const summary: VideoSummary = {
    filename: stringField(['filename', 'fileName', 'name'], fallback.filename),
    sizeBytes: numberField(['sizeBytes', 'size_bytes', 'size'], fallback.sizeBytes),
    width: numberField(['width'], fallback.width),
    height: numberField(['height'], fallback.height),
    fps: numberField(['fps', 'frameRate', 'frame_rate'], fallback.fps),
    durationMs: numberField(['durationMs', 'duration_ms', 'duration'], fallback.durationMs),
    frameCount: numberField(['frameCount', 'frame_count', 'frames'], fallback.frameCount),
    codec: stringField(['codec', 'codecString', 'codec_string'], fallback.codec),
    cameraModel,
    hasEmbeddedGyro: boolField(
      ['hasEmbeddedGyro', 'has_embedded_gyro', 'embeddedGyro', 'embedded_gyro'],
      fallback.hasEmbeddedGyro || spikeCount > 0
    ),
    suspectedO4I469d: suspectedField.found
      ? toBoolean(suspectedField.value, spikeCount > 0)
      : spikeCount > 0,
    o4SpikesDetected: spikeCount,
  };

  const readoutTimeField = getField(record, [
    'frameReadoutTimeMs',
    'frame_readout_time_ms',
    'frameReadoutTime',
    'frame_readout_time',
  ]);
  if (readoutTimeField.found && readoutTimeField.value !== null) {
    const readoutTimeMs = toNumber(readoutTimeField.value, NaN);
    if (Number.isFinite(readoutTimeMs)) {
      summary.frameReadoutTimeMs = readoutTimeMs;
    }
  }

  const readoutDirField = getField(record, ['frameReadoutDirection', 'frame_readout_direction']);
  if (readoutDirField.found && typeof readoutDirField.value === 'string') {
    const allowedDirs: readonly ReadoutDirection[] = [
      'top_to_bottom',
      'bottom_to_top',
      'left_to_right',
      'right_to_left',
    ];
    const normalized = readoutDirField.value.trim().toLowerCase();
    const matchedDir = allowedDirs.find((dir) => dir === normalized);
    if (matchedDir) {
      summary.frameReadoutDirection = matchedDir;
    }
  }

  const integrationField = getField(record, ['integrationMethod', 'integration_method']);
  if (integrationField.found && typeof integrationField.value === 'string') {
    const allowedMethods: readonly IntegrationMethod[] = [
      'none',
      'complementary',
      'vqf',
      'simple_gyro',
      'simple_gyro_accel',
      'mahony',
      'madgwick',
    ];
    const normalized = integrationField.value.trim().toLowerCase();
    const matchedMethod = allowedMethods.find((method) => method === normalized);
    if (matchedMethod) {
      summary.integrationMethod = matchedMethod;
    }
  }

  const embeddedLensField = getField(record, ['hasEmbeddedLens', 'has_embedded_lens']);
  if (embeddedLensField.found && embeddedLensField.value !== null) {
    summary.hasEmbeddedLens = toBoolean(embeddedLensField.value, false);
  }

  const activeLensField = getField(record, ['activeLensProfile', 'active_lens_profile']);
  if (activeLensField.found && activeLensField.value !== null) {
    const lensRec = asRecord(parseMaybeJson(activeLensField.value));
    if (lensRec) {
      summary.activeLensProfile = parseLensProfileRecord(lensRec);
    }
  }

  return summary;
}

function parseLensProfileRecord(record: UnknownRecord): LensProfileSummary | null {
  const stringField = (keys: string[], fb: string): string => {
    const field = getField(record, keys);
    return field.found ? toStringValue(field.value, fb) : fb;
  };
  const identifier = stringField(['identifier', 'id', 'path', 'file'], '');
  if (!identifier) return null;
  const brand = stringField(['cameraBrand', 'camera_brand', 'brand'], '');
  const model = stringField(['cameraModel', 'camera_model', 'model'], '');
  const displayName = stringField(
    ['displayName', 'display_name', 'title', 'name'],
    [brand, model].filter(Boolean).join(' ') || identifier
  );
  const officialField = getField(record, ['isOfficial', 'is_official', 'official']);
  return {
    identifier,
    displayName,
    cameraBrand: brand,
    cameraModel: model,
    lensModel: stringField(['lensModel', 'lens_model', 'lens'], ''),
    aspectRatio: stringField(['aspectRatio', 'aspect_ratio', 'aspect'], ''),
    isOfficial: officialField.found ? toBoolean(officialField.value, false) : false,
  };
}

export function normalizeLensProfiles(raw: unknown): LensProfileSummary[] {
  const parsed = parseMaybeJson(raw);
  let list: unknown = parsed;
  const outer = asRecord(parsed);
  if (outer) {
    const nested = getField(outer, ['profiles', 'lenses', 'items', 'results', 'data']);
    list = nested.found ? parseMaybeJson(nested.value) : [];
  }
  if (!Array.isArray(list)) return [];

  const profiles: LensProfileSummary[] = [];
  for (const item of list) {
    const record = asRecord(item);
    if (!record) continue;
    const profile = parseLensProfileRecord(record);
    if (profile) profiles.push(profile);
  }
  return profiles;
}

export function normalizeLensProfileSummary(raw: unknown): LensProfileSummary | null {
  const parsed = parseMaybeJson(raw);
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const record = asRecord(item);
      if (!record) continue;
      const profile = parseLensProfileRecord(record);
      if (profile) return profile;
    }
    return null;
  }
  const record = asRecord(parsed);
  if (!record) return null;
  const direct = parseLensProfileRecord(record);
  if (direct) return direct;
  const nested = getField(record, ['summary', 'profile', 'lensProfile', 'lens_profile']);
  if (nested.found) {
    const nestedRecord = asRecord(parseMaybeJson(nested.value));
    if (nestedRecord) {
      const profile = parseLensProfileRecord(nestedRecord);
      if (profile) return profile;
    }
  }
  return normalizeLensProfiles(record)[0] ?? null;
}

export function normalizeFrameUniformPacket(raw: unknown): FrameUniformPacket {
  const record = asRecord(parseMaybeJson(raw));
  if (!record) {
    throw new Error('The WASM engine returned an invalid frame uniform packet.');
  }

  const kernelField = getField(record, [
    'kernelParamsBytes',
    'kernel_params_bytes',
    'kernelParamsBuffer',
    'kernel_params_buffer',
    'kernelParams',
    'kernel_params',
    'paramsBytes',
    'params_bytes',
  ]);
  if (!kernelField.found) {
    throw new Error('The WASM engine did not return KernelParams bytes.');
  }
  const kernelParamsBuffer = toKernelParamsArrayBuffer(kernelField.value);

  const matricesField = getField(record, ['matrices', 'matrixData', 'matrix_data']);
  let matrices = toFloat32Array(matricesField.value);
  if (matrices.length < MATRIX_STRIDE_FLOATS) {
    const padded = new Float32Array(MATRIX_STRIDE_FLOATS);
    padded.set(matrices);
    if (matrices.length === 0) {
      padded[0] = 1;
      padded[5] = 1;
      padded[10] = 1;
      padded[15] = 1;
    }
    matrices = padded;
  }

  const countField = getField(record, ['matrixCount', 'matrix_count', 'matrixLen']);
  const matrixCountRaw = countField.found ? toNumber(countField.value, NaN) : NaN;
  const matrixCount = Number.isFinite(matrixCountRaw) && matrixCountRaw >= 1
    ? Math.max(1, Math.round(matrixCountRaw))
    : Math.max(1, Math.floor(matrices.length / MATRIX_STRIDE_FLOATS));

  const meshField = getField(record, ['meshData', 'mesh_data', 'mesh']);
  const meshData = meshField.found ? toFloat32Array(meshField.value) : undefined;

  const packet: FrameUniformPacket = {
    kernelParamsBuffer,
    matrices,
    matrixCount,
  };
  const zoomField = getField(record, ['zoomPercent', 'zoom_percent', 'zoom']);
  if (zoomField.found) {
    const zoomPercent = toNumber(zoomField.value, NaN);
    if (Number.isFinite(zoomPercent)) packet.zoomPercent = zoomPercent;
  }
  if (meshData && meshData.length > 0) {
    packet.meshData = meshData;
  }
  return packet;
}

export function normalizeUpdateParamsResult(
  raw: unknown,
  baseParams: StabilizationParams,
  patch: Partial<StabilizationParams>
): { params: StabilizationParams; chart: GyroChartData } {
  const record = asRecord(parseMaybeJson(raw));
  const fallbackParams = normalizeStabilizationParams(patch, baseParams);

  if (!record) {
    return { params: fallbackParams, chart: normalizeChart(null) };
  }

  const paramsField = getField(record, ['params', 'stabilization', 'settings']);
  const params = paramsField.found
    ? normalizeStabilizationParams(paramsField.value, fallbackParams)
    : fallbackParams;

  let chartField = getField(record, ['chart', 'gyroChart', 'gyro_chart', 'telemetry']);
  if (!chartField.found) {
    const looksLikeChart = getField(record, ['timestampsMs', 'timestamps_ms', 'timestamps']);
    if (looksLikeChart.found) chartField = { found: true, value: record };
  }

  return {
    params,
    chart: normalizeChart(chartField.found ? chartField.value : null),
  };
}

export function normalizeSyncWindowPlan(raw: unknown): SyncWindowPlan {
  const record = asRecord(parseMaybeJson(raw));
  if (!record) {
    throw new Error('The WASM engine returned an invalid sync window plan.');
  }

  const pointsRaw = parseMaybeJson(getField(record, ['syncPointsMs', 'sync_points_ms']).value);
  const syncPointsMs = Array.isArray(pointsRaw)
    ? pointsRaw.map((value) => toNumber(value, 0))
    : [];

  const rangesRaw = parseMaybeJson(getField(record, ['rangesMs', 'ranges_ms']).value);
  const rangesMs: Array<{ startMs: number; endMs: number }> = [];
  if (Array.isArray(rangesRaw)) {
    for (const item of rangesRaw) {
      const entry = asRecord(parseMaybeJson(item));
      if (!entry) continue;
      rangesMs.push({
        startMs: toNumber(getField(entry, ['startMs', 'start_ms', 'start']).value, 0),
        endMs: toNumber(getField(entry, ['endMs', 'end_ms', 'end']).value, 0),
      });
    }
  }

  return {
    syncPointsMs,
    rangesMs,
    targetHeight: Math.max(1, Math.round(toNumber(getField(record, ['targetHeight', 'target_height']).value, 720))),
    everyNthFrame: Math.max(1, Math.round(toNumber(getField(record, ['everyNthFrame', 'every_nth_frame']).value, 1))),
  };
}

export function normalizeSyncPointsResult(raw: unknown): SyncPointResult[] {
  const parsed = parseMaybeJson(raw);
  let list: unknown = parsed;
  const record = asRecord(parsed);
  if (record) {
    const pointsField = getField(record, ['points', 'syncPoints', 'sync_points']);
    list = pointsField.found ? parseMaybeJson(pointsField.value) : [];
  }
  if (!Array.isArray(list)) return [];

  const points: SyncPointResult[] = [];
  for (const item of list) {
    const entry = asRecord(parseMaybeJson(item));
    if (!entry) continue;
    points.push({
      timestampMs: toNumber(getField(entry, ['timestampMs', 'timestamp_ms', 'timestamp', 't']).value, 0),
      offsetMs: toNumber(getField(entry, ['offsetMs', 'offset_ms', 'offset']).value, 0),
      cost: toNumber(getField(entry, ['cost', 'error']).value, 0),
    });
  }
  return points;
}

function toO4SpikeAxis(value: unknown, fallback: O4SpikeAxis = 'roll'): O4SpikeAxis {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'pitch' || normalized === 'x') return 'pitch';
    if (normalized === 'roll' || normalized === 'y') return 'roll';
    if (normalized === 'yaw' || normalized === 'z') return 'yaw';
  } else if (typeof value === 'number') {
    if (value === 0) return 'pitch';
    if (value === 1) return 'roll';
    if (value === 2) return 'yaw';
  }
  return fallback;
}

export function normalizeO4Diagnostics(raw: unknown): O4Diagnostics | null {
  const outer = asRecord(parseMaybeJson(raw));
  if (!outer) return null;
  const nestedField = getField(outer, ['diagnostics', 'o4Diagnostics', 'o4_diagnostics']);
  const record = nestedField.found
    ? asRecord(parseMaybeJson(nestedField.value)) ?? outer
    : outer;

  const boolField = (keys: string[], fb: boolean): boolean => {
    const field = getField(record, keys);
    return field.found ? toBoolean(field.value, fb) : fb;
  };
  const numField = (keys: string[], fb: number): number => {
    const field = getField(record, keys);
    return field.found ? toNumber(field.value, fb) : fb;
  };
  const strField = (keys: string[], fb: string): string => {
    const field = getField(record, keys);
    return field.found ? toStringValue(field.value, fb) : fb;
  };

  const unitField = getField(record, ['detectedUnit', 'detected_unit']);
  let detectedUnit: string | null = null;
  if (unitField.found && unitField.value !== null) {
    const text = toStringValue(unitField.value, '').trim();
    detectedUnit = text ? text : null;
  }

  const spikesRaw = parseMaybeJson(
    getField(record, ['spikes', 'spikeDetails', 'spike_details']).value
  );
  const spikes: O4SpikeDetail[] = [];
  if (Array.isArray(spikesRaw)) {
    for (const item of spikesRaw) {
      const entry = asRecord(parseMaybeJson(item));
      if (!entry) continue;
      const spikeNum = (keys: string[], fb = 0): number => {
        const f = getField(entry, keys);
        return f.found ? toNumber(f.value, fb) : fb;
      };
      const excludedField = getField(entry, ['excluded', 'isExcluded', 'is_excluded']);
      spikes.push({
        timestampMs: spikeNum(['timestampMs', 'timestamp_ms', 'timestamp', 't']),
        axis: toO4SpikeAxis(getField(entry, ['axis']).value, 'roll'),
        peakJumpDegS: spikeNum(['peakJumpDegS', 'peak_jump_deg_s', 'peakJump', 'peak_jump']),
        madZ: spikeNum(['madZ', 'mad_z']),
        tailAmplitudeDegS: spikeNum([
          'tailAmplitudeDegS',
          'tail_amplitude_deg_s',
          'tailAmplitude',
          'tail_amplitude',
        ]),
        tailTauMs: spikeNum(['tailTauMs', 'tail_tau_ms', 'tailTau', 'tail_tau']),
        excluded: excludedField.found ? toBoolean(excludedField.value, false) : false,
      });
    }
  }

  return {
    detectedUnit,
    isDjiO4: boolField(['isDjiO4', 'is_dji_o4', 'is_dji_o_4'], false),
    suspectedI469d: boolField(
      [
        'suspectedI469d',
        'suspected_i469d',
        'suspected_i_469_d',
        'suspectedO4I469d',
        'suspected_o4_i469d',
      ],
      spikes.length > 0
    ),
    hasEmbeddedLens: boolField(['hasEmbeddedLens', 'has_embedded_lens'], false),
    lensSourceLabel: strField(['lensSourceLabel', 'lens_source_label'], ''),
    gyroSourceLabel: strField(['gyroSourceLabel', 'gyro_source_label'], ''),
    isExternalGyro: boolField(['isExternalGyro', 'is_external_gyro'], false),
    sampleRateHz: numField(['sampleRateHz', 'sample_rate_hz'], 0),
    scrubApplied: boolField(['scrubApplied', 'scrub_applied'], false),
    activeScrubbedCount: Math.max(
      0,
      Math.round(numField(['activeScrubbedCount', 'active_scrubbed_count'], 0))
    ),
    preScrubRmsDegS: numField(['preScrubRmsDegS', 'pre_scrub_rms_deg_s', 'pre_scrub_rms'], 0),
    postScrubRmsDegS: numField(['postScrubRmsDegS', 'post_scrub_rms_deg_s', 'post_scrub_rms'], 0),
    rmsReductionPct: numField(['rmsReductionPct', 'rms_reduction_pct'], 0),
    spikes,
  };
}

export function normalizeOpticalCorrectionInfo(raw: unknown): OpticalCorrectionInfo {
  const outer = asRecord(parseMaybeJson(raw));
  if (!outer) {
    return {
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
    };
  }
  const nestedField = getField(outer, [
    'info',
    'opticalCorrectionInfo',
    'optical_correction_info',
    'opticalCorrection',
    'optical_correction',
  ]);
  const record = nestedField.found
    ? asRecord(parseMaybeJson(nestedField.value)) ?? outer
    : outer;

  const boolField = (keys: string[], fb: boolean): boolean => {
    const field = getField(record, keys);
    return field.found ? toBoolean(field.value, fb) : fb;
  };
  const numField = (keys: string[], fb: number): number => {
    const field = getField(record, keys);
    return field.found ? toNumber(field.value, fb) : fb;
  };

  return {
    available: boolField(['available'], false),
    hasCorrection: boolField(['hasCorrection', 'has_correction'], false),
    enabled: boolField(['enabled'], false),
    applied: boolField(['applied'], false),
    stale: boolField(['stale'], false),
    hasMotion: boolField(['hasMotion', 'has_motion'], false),
    strength: numField(['strength'], 1),
    perFrame: boolField(['perFrame', 'per_frame'], false),
    frames: Math.max(0, Math.round(numField(['frames', 'frameCount', 'frame_count'], 0))),
    measuredFrames: Math.max(
      0,
      Math.round(numField(['measuredFrames', 'measured_frames'], 0))
    ),
    rmsDeg: numField(['rmsDeg', 'rms_deg'], 0),
  };
}

function requireWasmMethod<K extends keyof WasmGyroEngineHandle>(
  wasm: WasmGyroEngineHandle,
  methodName: K,
  feature = 'Auto Sync'
): NonNullable<WasmGyroEngineHandle[K]> {
  const fn = wasm[methodName];
  if (typeof fn !== 'function') {
    throw new Error(
      `The loaded gyroflux WASM build does not implement "${String(methodName)}". Rebuild the WASM package to enable ${feature}.`
    );
  }
  return fn as NonNullable<WasmGyroEngineHandle[K]>;
}

/** Reads and normalizes the latest `GyroChartData` (including `syncOffsetsMs`) from WASM. */
export async function readChartDataFromWasm(wasm: WasmGyroEngineHandle): Promise<GyroChartData> {
  const raw = await Promise.resolve(wasm.update_params('{}'));
  return normalizeChart(raw);
}

export async function beginAutoSyncOnWasm(
  wasm: WasmGyroEngineHandle,
  settings: SyncSettings,
  trimStartMs: number,
  trimEndMs: number
): Promise<SyncWindowPlan> {
  const begin = requireWasmMethod(wasm, 'begin_auto_sync');
  const raw = await Promise.resolve(begin.call(wasm, JSON.stringify(settings), trimStartMs, trimEndMs));
  return normalizeSyncWindowPlan(raw);
}

export async function feedAutoSyncFrameOnWasm(
  wasm: WasmGyroEngineHandle,
  frameNo: number,
  timestampUs: number,
  width: number,
  height: number,
  luma: Uint8Array
): Promise<void> {
  const feed = requireWasmMethod(wasm, 'feed_auto_sync_frame');
  await Promise.resolve(feed.call(wasm, frameNo, timestampUs, width, height, luma));
}

export async function finishAutoSyncOnWasm(
  wasm: WasmGyroEngineHandle
): Promise<{ points: SyncPointResult[]; chart: GyroChartData }> {
  const finish = requireWasmMethod(wasm, 'finish_auto_sync');
  const raw = await Promise.resolve(finish.call(wasm));
  const points = normalizeSyncPointsResult(raw);
  const chart = await readChartDataFromWasm(wasm);
  return { points, chart };
}

export async function clearSyncPointsOnWasm(wasm: WasmGyroEngineHandle): Promise<GyroChartData> {
  const clear = requireWasmMethod(wasm, 'clear_sync_points');
  await Promise.resolve(clear.call(wasm));
  return readChartDataFromWasm(wasm);
}

export async function setSyncPointOffsetOnWasm(
  wasm: WasmGyroEngineHandle,
  timestampMs: number,
  offsetMs: number
): Promise<GyroChartData> {
  const setOffset = requireWasmMethod(wasm, 'set_sync_point_offset');
  await Promise.resolve(setOffset.call(wasm, timestampMs, offsetMs));
  return readChartDataFromWasm(wasm);
}

/**
 * Adapts the snake_case wasm-bindgen engine to the locked camelCase `GyroEngineApi`, normalizing
 * every returned value (JSON strings, plain arrays, typed arrays) into the contract shapes.
 */
export class WasmGyroEngineAdapter implements GyroEngineApi {
  private params: StabilizationParams = { ...DEFAULT_STABILIZATION_PARAMS };

  constructor(private readonly wasm: WasmGyroEngineHandle) {}

  async init(): Promise<void> {
    // Initialization (wasm instantiate + panic hook + lens DB) is performed by the worker host.
  }

  async loadTelemetryFromFile(
    file: File,
    metaHint?: { width: number; height: number; fps: number; durationMs: number; frameCount: number; codec?: string }
  ): Promise<VideoSummary> {
    const width = metaHint?.width ?? 1920;
    const height = metaHint?.height ?? 1080;
    const fps = metaHint?.fps ?? 30;
    const durationMs = metaHint?.durationMs ?? 0;
    const frameCount = metaHint?.frameCount ?? Math.max(0, Math.round((durationMs / 1000) * fps));
    const codec = metaHint?.codec ?? '';
    const raw = await Promise.resolve(
      this.wasm.load_telemetry_from_file(file, width, height, fps, durationMs, frameCount, codec)
    );
    return normalizeVideoSummary(raw, file, metaHint);
  }

  async loadExternalGyroFile(file: File): Promise<void> {
    await Promise.resolve(this.wasm.load_external_gyro_from_file(file));
  }

  async loadCustomLensProfileJson(jsonStr: string): Promise<LensProfileSummary | null> {
    const loadCustom = this.wasm.load_custom_lens_profile_json;
    if (typeof loadCustom !== 'function') return null;
    const raw = await Promise.resolve(loadCustom.call(this.wasm, jsonStr));
    return normalizeLensProfileSummary(raw);
  }

  async clearLensProfile(): Promise<void> {
    const clear = this.wasm.clear_lens_profile;
    if (typeof clear === 'function') {
      await Promise.resolve(clear.call(this.wasm));
    }
  }

  async searchLensProfiles(query: string): Promise<LensProfileSummary[]> {
    const raw = await Promise.resolve(this.wasm.search_lens_profiles(query));
    return normalizeLensProfiles(raw);
  }

  async selectLensProfile(identifier: string): Promise<void> {
    await Promise.resolve(this.wasm.select_lens_profile(identifier));
  }

  async updateParams(patch: Partial<StabilizationParams>): Promise<{
    params: StabilizationParams;
    chart: GyroChartData;
  }> {
    const raw = await Promise.resolve(this.wasm.update_params(JSON.stringify(patch)));
    const result = normalizeUpdateParamsResult(raw, this.params, patch);
    this.params = result.params;
    return result;
  }

  async computeFrameUniforms(
    timestampMs: number,
    outW: number,
    outH: number
  ): Promise<FrameUniformPacket> {
    const raw = await Promise.resolve(
      this.wasm.compute_frame_uniforms(timestampMs, outW, outH)
    );
    return normalizeFrameUniformPacket(raw);
  }

  async exportGyroflowProjectJson(): Promise<string> {
    const raw = await Promise.resolve(this.wasm.export_gyroflow_project_json());
    if (typeof raw === 'string') return raw;
    if (raw === null || raw === undefined) return '';
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  }

  async beginAutoSync(
    settings: SyncSettings,
    trimStartMs: number,
    trimEndMs: number
  ): Promise<SyncWindowPlan> {
    return beginAutoSyncOnWasm(this.wasm, settings, trimStartMs, trimEndMs);
  }

  async feedAutoSyncFrame(
    frameNo: number,
    timestampUs: number,
    width: number,
    height: number,
    luma: Uint8Array
  ): Promise<void> {
    return feedAutoSyncFrameOnWasm(this.wasm, frameNo, timestampUs, width, height, luma);
  }

  async finishAutoSync(): Promise<{ points: SyncPointResult[]; chart: GyroChartData }> {
    return finishAutoSyncOnWasm(this.wasm);
  }

  async clearSyncPoints(): Promise<GyroChartData> {
    return clearSyncPointsOnWasm(this.wasm);
  }

  async setSyncPointOffset(timestampMs: number, offsetMs: number): Promise<GyroChartData> {
    return setSyncPointOffsetOnWasm(this.wasm, timestampMs, offsetMs);
  }

  async getO4Diagnostics(): Promise<O4Diagnostics | null> {
    const getDiagnostics = this.wasm.get_o4_diagnostics;
    if (typeof getDiagnostics !== 'function') return null;
    const raw = await Promise.resolve(getDiagnostics.call(this.wasm));
    return normalizeO4Diagnostics(raw);
  }

  private async normalizeOpticalResult(
    raw: unknown
  ): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
    const record = asRecord(parseMaybeJson(raw));
    if (!record) {
      return {
        info: normalizeOpticalCorrectionInfo(null),
        chart: await readChartDataFromWasm(this.wasm),
      };
    }
    const infoField = getField(record, [
      'info',
      'opticalCorrectionInfo',
      'optical_correction_info',
      'opticalCorrection',
      'optical_correction',
    ]);
    const info = normalizeOpticalCorrectionInfo(infoField.found ? infoField.value : record);

    let chartField = getField(record, ['chart', 'gyroChart', 'gyro_chart', 'telemetry']);
    if (!chartField.found) {
      const looksLikeChart = getField(record, ['timestampsMs', 'timestamps_ms', 'timestamps']);
      if (looksLikeChart.found) chartField = { found: true, value: record };
    }
    const chart = chartField.found
      ? normalizeChart(chartField.value)
      : await readChartDataFromWasm(this.wasm);

    return { info, chart };
  }

  async beginOpticalCorrection(
    trackedWidth: number,
    trackedHeight: number,
    trimStartMs: number,
    trimEndMs: number
  ): Promise<void> {
    const begin = requireWasmMethod(this.wasm, 'begin_optical_correction', 'Optical Correction');
    await Promise.resolve(begin.call(this.wasm, trackedWidth, trackedHeight, trimStartMs, trimEndMs));
  }

  async feedOpticalPairs(pairs: OpticalTrackedPair[]): Promise<void> {
    const feed = requireWasmMethod(this.wasm, 'feed_optical_pair', 'Optical Correction');
    for (const p of pairs) {
      feed.call(this.wasm, p.frameA, p.tsAMs, p.frameB, p.tsBMs, p.ids, p.coords);
    }
  }

  async finishOpticalCorrection(
    strength: number,
    perFrame: boolean
  ): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
    const finish = requireWasmMethod(this.wasm, 'finish_optical_correction', 'Optical Correction');
    const raw = await Promise.resolve(finish.call(this.wasm, strength, perFrame));
    return this.normalizeOpticalResult(raw);
  }

  async updateOpticalCorrection(
    enabled: boolean,
    strength: number,
    perFrame: boolean
  ): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
    const update = requireWasmMethod(this.wasm, 'update_optical_correction', 'Optical Correction');
    const raw = await Promise.resolve(update.call(this.wasm, enabled, strength, perFrame));
    return this.normalizeOpticalResult(raw);
  }

  async clearOpticalCorrection(): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
    const clear = requireWasmMethod(this.wasm, 'clear_optical_correction', 'Optical Correction');
    const raw = await Promise.resolve(clear.call(this.wasm));
    return this.normalizeOpticalResult(raw);
  }

  async getOpticalCorrectionInfo(): Promise<OpticalCorrectionInfo> {
    const getInfo = this.wasm.get_optical_correction_info;
    if (typeof getInfo !== 'function') {
      return normalizeOpticalCorrectionInfo(null);
    }
    const raw = await Promise.resolve(getInfo.call(this.wasm));
    return normalizeOpticalCorrectionInfo(raw);
  }
}
