// SPDX-License-Identifier: GPL-3.0-or-later

export const KERNEL_PARAMS_BYTE_SIZE = 416;
export const MATRIX_STRIDE_FLOATS = 16;

export const DistortionModelId = {
  None: 0,
  OpenCVFisheye: 1,
  OpenCVStandard: 2,
  Poly3: 3,
  Poly5: 4,
  PtLens: 5,
  Insta360: 6,
  Insta360V6: 7,
  Sony: 8,
  GenericPolynomial: 9,
  GoPro: 10,
  GoProSuperview: 11,
  GoProHyperview: 12,
  GoProWarp: 13,
  DigitalStretch: 14,
} as const;

export const KernelParamsFlag = {
  FIX_COLOR_RANGE: 1 << 0,
  HAS_DIGITAL_LENS: 1 << 1,
  FILL_WITH_BACKGROUND: 1 << 2,
  DRAWING_ENABLED: 1 << 3,
  HORIZONTAL_RS: 1 << 4,
  HAS_SOURCE_RECT: 1 << 5,
  HAS_OUTPUT_RECT: 1 << 6,
  FRAMEBUFFER_INVERTED: 1 << 7,
  HAS_IBIS_DATA: 1 << 8,
  HAS_MESH_DATA: 1 << 9,
  HAS_FPD_DATA: 1 << 10,
  ANY_UNDERWATER: 1 << 11,
} as const;

export type SmoothingMethod = 'none' | 'default' | 'plain3d' | 'fixed' | 'optimal' | 'per_axis';
export type ZoomingMethod = 'dynamic' | 'static' | 'disabled';
export type ZoomingAlgorithm = 'gaussian' | 'envelope';
export type BackgroundMode = 'solid' | 'repeat' | 'mirror' | 'margin_feather';
export type ReadoutDirection = 'top_to_bottom' | 'bottom_to_top' | 'left_to_right' | 'right_to_left';
export type OutputProjection = 'automatic' | 'rectilinear' | 'stereographic' | 'equidistant' | 'equisolid' | 'orthographic';
export type IntegrationMethod =
  | 'none'
  | 'complementary'
  | 'vqf'
  | 'simple_gyro'
  | 'simple_gyro_accel'
  | 'mahony'
  | 'madgwick';
export type InterpolationMethod =
  | 'Bilinear'
  | 'Bicubic'
  | 'Lanczos4'
  | 'EWA: RobidouxSharp'
  | 'EWA: Robidoux'
  | 'EWA: Mitchell'
  | 'EWA: Catmull-Rom';
export type PreviewResolution = 'full' | '2160p' | '1080p' | '720p' | '480p';
export type ExportCodec =
  | 'avc'
  | 'hevc'
  | 'prores'
  | 'dnxhd'
  | 'cineform'
  | 'exr_sequence'
  | 'png_sequence'
  | 'av1'
  | 'vp9';
export type ExportAudioCodec =
  | 'AAC'
  | 'PCM (s16le)'
  | 'PCM (s16be)'
  | 'PCM (s24le)'
  | 'PCM (s24be)'
  | 'Copy';
export type ExportBitrateMode = 'variable' | 'constant';
export type ExportLatencyMode = 'quality' | 'realtime';

export type SyncProcessingResolution = 'full' | '2160p' | '1080p' | '720p' | '480p';
export type SyncOpticalFlowMethod = 'akaze';
export type SyncPoseMethod = 'eight_point' | 'almeida';
export type SyncOffsetMethod = 'rs_sync' | 'essential_matrix' | 'visual_features';

export interface SyncSettings {
  initialOffsetSec: number;
  checkNegativeOffset: boolean;
  searchSizeSec: number;
  calcInitialFast: boolean;
  maxSyncPoints: number;
  autoSyncPoints: boolean;
  everyNthFrame: number;
  timePerSyncPointSec: number;
  processingResolution: SyncProcessingResolution;
  ofMethod: SyncOpticalFlowMethod;
  poseMethod: SyncPoseMethod;
  offsetMethod: SyncOffsetMethod;
  syncLpfHz: number;
  showFeatures: boolean;
  showOpticalFlow: boolean;
}

export const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  initialOffsetSec: 0,
  checkNegativeOffset: false,
  searchSizeSec: 5.0,
  calcInitialFast: false,
  maxSyncPoints: 3,
  autoSyncPoints: false,
  everyNthFrame: 1,
  timePerSyncPointSec: 1.5,
  processingResolution: '720p',
  ofMethod: 'akaze',
  poseMethod: 'eight_point',
  offsetMethod: 'rs_sync',
  syncLpfHz: 0,
  showFeatures: true,
  showOpticalFlow: true,
};

export interface SyncPointResult {
  timestampMs: number;
  offsetMs: number;
  cost: number;
}

export interface SyncWindowPlan {
  syncPointsMs: number[];
  rangesMs: Array<{ startMs: number; endMs: number }>;
  targetHeight: number;
  everyNthFrame: number;
}

export interface OpticalCorrectionInfo {
  available: boolean;
  hasCorrection: boolean;
  enabled: boolean;
  applied: boolean;
  stale: boolean;
  hasMotion: boolean;
  strength: number;
  perFrame: boolean;
  frames: number;
  measuredFrames: number;
  rmsDeg: number;
}

export interface OpticalCorrectionProgress {
  stage: 'decoding' | 'tracking' | 'solving' | 'done' | 'cancelled' | 'error';
  percent: number;
  framesProcessed: number;
  totalFrames: number;
  fps: number;
  message?: string;
}

export interface OpticalTrackedPair {
  frameA: number;
  tsAMs: number;
  frameB: number;
  tsBMs: number;
  ids: Uint32Array;
  coords: Float32Array;
}

export interface SyncProgress {
  stage: 'decoding' | 'analyzing' | 'solving' | 'done' | 'cancelled' | 'error';
  percent: number;
  framesProcessed: number;
  totalFrames: number;
  syncPointIndex: number;
  totalSyncPoints: number;
  message?: string;
}

export type O4ScrubSensitivity = 'conservative' | 'balanced' | 'aggressive';
export type O4SpikeAxis = 'pitch' | 'roll' | 'yaw';

export interface O4SpikeDetail {
  timestampMs: number;
  axis: O4SpikeAxis;
  peakJumpDegS: number;
  madZ: number;
  tailAmplitudeDegS: number;
  tailTauMs: number;
  excluded: boolean;
}

export interface O4Diagnostics {
  detectedUnit: string | null;
  isDjiO4: boolean;
  suspectedI469d: boolean;
  hasEmbeddedLens: boolean;
  lensSourceLabel: string;
  gyroSourceLabel: string;
  isExternalGyro: boolean;
  sampleRateHz: number;
  scrubApplied: boolean;
  activeScrubbedCount: number;
  preScrubRmsDegS: number;
  postScrubRmsDegS: number;
  rmsReductionPct: number;
  spikes: O4SpikeDetail[];
}

export interface VideoSummary {
  filename: string;
  sizeBytes: number;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frameCount: number;
  codec: string;
  cameraModel: string | null;
  hasEmbeddedGyro: boolean;
  hasAudio?: boolean;
  detectedFormat?: string | null;
  suspectedO4I469d: boolean;
  o4SpikesDetected: number;
  frameReadoutTimeMs?: number;
  frameReadoutDirection?: ReadoutDirection;
  integrationMethod?: IntegrationMethod;
  hasEmbeddedLens?: boolean;
  activeLensProfile?: LensProfileSummary | null;
}

export interface StabilizationStats {
  maxPitchDeg: number;
  maxYawDeg: number;
  maxRollDeg: number;
  maxZoomPercent: number;
}

export interface StabilizationParams {
  enabled: boolean;
  // Stabilization
  smoothingMethod: SmoothingMethod;
  smoothness: number;             // 0.0 .. 1.0
  perAxis: boolean;
  smoothnessPitch: number;        // 0.0 .. 1.0
  smoothnessYaw: number;          // 0.0 .. 1.0
  smoothnessRoll: number;         // 0.0 .. 1.0
  maxSmoothness: number;          // 0.0 .. 1.0
  maxSmoothnessAtHighVelocity: number; // 0.0 .. 1.0
  secondPass: boolean;
  fov: number;                    // 0.1 .. 3.0
  fovOverview: boolean;           // Zoom-out lens undistortion + crop overview
  showSafeArea: boolean;
  lensCorrectionAmount: number;   // 0.0 .. 1.0
  adaptiveZoom: number;           // seconds (0.1 .. 15.0)
  zoomingMethod: ZoomingMethod;
  zoomingAlgorithm: ZoomingAlgorithm;
  zoomLimitPercent: number;       // 110 .. 300 (%)
  zoomLimitIterations: number;    // 1 .. 15
  // Horizon Lock
  horizonLockEnabled: boolean;
  horizonLockAmount: number;      // 0 .. 100 (%)
  horizonRollDeg: number;         // -180 .. 180
  horizonLockPitchEnabled: boolean;
  horizonLockPitchDeg: number;    // -90 .. 90
  horizonAutoLock: boolean;
  turnThreshold: number;          // deg/s
  turnSmoothnessMs: number;       // ms
  turnMultiplier: number;         // 0 .. 2
  // Rolling shutter & speed & 3D rotation
  frameReadoutTimeMs: number;     // ms
  frameReadoutDirection: ReadoutDirection;
  videoSpeed: number;             // 0.1 .. 10.0 (1.0 = 100%)
  videoSpeedAffectsSmoothing: boolean;
  videoSpeedAffectsZooming: boolean;
  additionalRotationPitch: number; // -180 .. 180
  additionalRotationYaw: number;   // -180 .. 180
  additionalRotationRoll: number;  // -180 .. 180
  // Video & Lens
  videoRotationDeg: number;       // -360 .. 360
  outputProjection: OutputProjection;
  underwater: boolean;            // light refraction 1.333
  // Motion data
  lowPassFilterEnabled: boolean;
  lowPassFilterHz: number;        // Hz
  medianFilterEnabled: boolean;
  medianFilterSamples: number;    // samples
  imuRotationEnabled: boolean;
  imuRotationPitch: number;       // deg
  imuRotationRoll: number;        // deg
  imuRotationYaw: number;         // deg
  gyroBiasEnabled: boolean;
  gyroBiasX: number;              // deg/s
  gyroBiasY: number;              // deg/s
  gyroBiasZ: number;              // deg/s
  imuOrientation: string;         // e.g. "XYZ"
  integrationMethod: IntegrationMethod;
  gyroOffsetMs: number;           // manual sync offset ms
  o4GyroScrubEnabled: boolean;    // gyro impulse filter
  o4ScrubSensitivity: O4ScrubSensitivity;
  o4RemoveTail: boolean;
  o4ExcludedSpikesMs: number[];
  // Background & Advanced
  backgroundMode: BackgroundMode;
  backgroundColor: string;        // hex e.g. "#111111"
  backgroundMargin: number;       // 0.0 .. 0.5
  backgroundMarginFeather: number;// 0.0 .. 0.5
  interpolation: InterpolationMethod;
}

export const DEFAULT_STABILIZATION_PARAMS: StabilizationParams = {
  enabled: true,
  smoothingMethod: 'default',
  smoothness: 0.5,
  perAxis: false,
  smoothnessPitch: 0.5,
  smoothnessYaw: 0.5,
  smoothnessRoll: 0.5,
  maxSmoothness: 1.0,
  maxSmoothnessAtHighVelocity: 0.1,
  secondPass: true,
  fov: 1.0,
  fovOverview: false,
  showSafeArea: false,
  lensCorrectionAmount: 1.0,
  adaptiveZoom: 4.0,
  zoomingMethod: 'dynamic',
  zoomingAlgorithm: 'envelope',
  zoomLimitPercent: 130,
  zoomLimitIterations: 5,
  horizonLockEnabled: false,
  horizonLockAmount: 100,
  horizonRollDeg: 0,
  horizonLockPitchEnabled: false,
  horizonLockPitchDeg: 0,
  horizonAutoLock: false,
  turnThreshold: 5.0,
  turnSmoothnessMs: 500,
  turnMultiplier: 1.0,
  frameReadoutTimeMs: 0,
  frameReadoutDirection: 'top_to_bottom',
  videoSpeed: 1.0,
  videoSpeedAffectsSmoothing: true,
  videoSpeedAffectsZooming: true,
  additionalRotationPitch: 0,
  additionalRotationYaw: 0,
  additionalRotationRoll: 0,
  videoRotationDeg: 0,
  outputProjection: 'automatic',
  underwater: false,
  lowPassFilterEnabled: false,
  lowPassFilterHz: 50,
  medianFilterEnabled: false,
  medianFilterSamples: 5,
  imuRotationEnabled: false,
  imuRotationPitch: 0,
  imuRotationRoll: 0,
  imuRotationYaw: 0,
  gyroBiasEnabled: false,
  gyroBiasX: 0,
  gyroBiasY: 0,
  gyroBiasZ: 0,
  imuOrientation: 'XYZ',
  integrationMethod: 'vqf',
  gyroOffsetMs: 0,
  o4GyroScrubEnabled: false,
  o4ScrubSensitivity: 'balanced',
  o4RemoveTail: true,
  o4ExcludedSpikesMs: [],
  backgroundMode: 'solid',
  backgroundColor: '#111111',
  backgroundMargin: 0.2,
  backgroundMarginFeather: 0.05,
  interpolation: 'Lanczos4',
};

export interface FrameUniformPacket {
  /** Packed KernelParams matching wgpu_undistort.wgsl layout (416 bytes) */
  kernelParamsBuffer: ArrayBuffer;
  /** Packed rolling-shutter matrices (matrixCount * 16 floats) */
  matrices: Float32Array;
  matrixCount: number;
  /** Live zoom percentage for this frame (100 / fov) */
  zoomPercent?: number;
  /** Optional distortion mesh LUT */
  meshData?: Float32Array;
}

export interface GyroChartData {
  timestampsMs: Float64Array;
  rawX: Float32Array;
  rawY: Float32Array;
  rawZ: Float32Array;
  smoothX: Float32Array;
  smoothY: Float32Array;
  smoothZ: Float32Array;
  quatX?: Float32Array;
  quatY?: Float32Array;
  quatZ?: Float32Array;
  quatW?: Float32Array;
  smoothQuatX?: Float32Array;
  smoothQuatY?: Float32Array;
  smoothQuatZ?: Float32Array;
  smoothQuatW?: Float32Array;
  zoomFov?: Float32Array;
  unscrubbedX?: Float32Array;
  unscrubbedY?: Float32Array;
  unscrubbedZ?: Float32Array;
  spikeTimestampsMs: Float64Array;
  syncOffsetsMs: Array<{ timestampMs: number; offsetMs: number }>;
  stats?: StabilizationStats;
}

export interface LensProfileSummary {
  identifier: string;
  displayName: string;
  cameraBrand: string;
  cameraModel: string;
  lensModel: string;
  aspectRatio: string;
  isOfficial: boolean;
}

export interface ExportOptions {
  codec: ExportCodec;
  codecOptions: string;
  width: number;
  height: number;
  lockAspectRatio: boolean;
  bitrateMbps: number;
  bitrateMode: ExportBitrateMode;
  latencyMode: ExportLatencyMode;
  useGpu: boolean;
  includeAudio: boolean;
  audioCodec: ExportAudioCodec;
  encoderOptions: string;
  metadataComment: string;
  keyframeDistanceSec: number;
  interpolation: InterpolationMethod;
  preserveOtherTracks: boolean;
  padWithBlack: boolean;
  exportTrimsSeparately: boolean;
  renderingDevice: string;
  fileSuffix: string;
  preserveSettings: boolean;
  preserveExportPath: boolean;
  trimStartMs: number;
  trimEndMs: number;
}

export const DEFAULT_EXPORT_OPTIONS: ExportOptions = {
  codec: 'avc',
  codecOptions: 'High (8-bit)',
  width: 3840,
  height: 2160,
  lockAspectRatio: true,
  bitrateMbps: 60,
  bitrateMode: 'variable',
  latencyMode: 'quality',
  useGpu: true,
  includeAudio: true,
  audioCodec: 'AAC',
  encoderOptions: '',
  metadataComment: '',
  keyframeDistanceSec: 1.0,
  interpolation: 'Lanczos4',
  preserveOtherTracks: false,
  padWithBlack: false,
  exportTrimsSeparately: false,
  renderingDevice: '',
  fileSuffix: '_stabilized',
  preserveSettings: false,
  preserveExportPath: false,
  trimStartMs: 0,
  trimEndMs: 0,
};

export interface ExportProgress {
  frame: number;
  totalFrames: number;
  percent: number;
  fps: number;
  etaSeconds: number;
  stage: 'preparing' | 'encoding' | 'muxing' | 'done' | 'cancelled' | 'error';
  error?: string;
}

export interface GyroEngineApi {
  init(): Promise<void>;
  loadTelemetryFromFile(
    file: File,
    metaHint?: { width: number; height: number; fps: number; durationMs: number; frameCount: number; codec?: string }
  ): Promise<VideoSummary>;
  loadExternalGyroFile(file: File): Promise<void>;
  loadCustomLensProfileJson?(jsonStr: string): Promise<LensProfileSummary | null>;
  clearLensProfile?(): Promise<void>;
  searchLensProfiles(query: string): Promise<LensProfileSummary[]>;
  selectLensProfile(identifier: string): Promise<void>;
  updateParams(patch: Partial<StabilizationParams>): Promise<{
    params: StabilizationParams;
    chart: GyroChartData;
  }>;
  computeFrameUniforms(timestampMs: number, outW: number, outH: number): Promise<FrameUniformPacket>;
  exportGyroflowProjectJson(): Promise<string>;
  beginAutoSync?(
    settings: SyncSettings,
    trimStartMs: number,
    trimEndMs: number
  ): Promise<SyncWindowPlan>;
  feedAutoSyncFrame?(
    frameNo: number,
    timestampUs: number,
    width: number,
    height: number,
    luma: Uint8Array
  ): Promise<void>;
  finishAutoSync?(): Promise<{ points: SyncPointResult[]; chart: GyroChartData }>;
  clearSyncPoints?(): Promise<GyroChartData>;
  setSyncPointOffset?(timestampMs: number, offsetMs: number): Promise<GyroChartData>;
  getO4Diagnostics?(): Promise<O4Diagnostics | null>;
  beginOpticalCorrection?(
    trackedWidth: number,
    trackedHeight: number,
    trimStartMs: number,
    trimEndMs: number
  ): Promise<void>;
  feedOpticalPairs?(pairs: OpticalTrackedPair[]): Promise<void>;
  finishOpticalCorrection?(
    strength: number,
    perFrame: boolean
  ): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }>;
  updateOpticalCorrection?(
    enabled: boolean,
    strength: number,
    perFrame: boolean
  ): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }>;
  clearOpticalCorrection?(): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }>;
  getOpticalCorrectionInfo?(): Promise<OpticalCorrectionInfo>;
}
