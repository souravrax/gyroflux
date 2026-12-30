// SPDX-License-Identifier: GPL-3.0-or-later
import {
  DEFAULT_STABILIZATION_PARAMS,
  DistortionModelId,
  KERNEL_PARAMS_BYTE_SIZE,
  MATRIX_STRIDE_FLOATS,
  type FrameUniformPacket,
  type GyroChartData,
  type GyroEngineApi,
  type LensProfileSummary,
  type O4Diagnostics,
  type O4SpikeDetail,
  type OpticalCorrectionInfo,
  type OpticalTrackedPair,
  type StabilizationParams,
  type SyncPointResult,
  type SyncSettings,
  type SyncWindowPlan,
  type VideoSummary,
} from './types';

const SAMPLE_LENS_PROFILES: LensProfileSummary[] = [
  {
    identifier: 'DJI/DJI_O4_Air_Unit_Pro_Wide_16by9_3840x2160-59.94fps.json',
    displayName: 'DJI O4 Air Unit Pro — Wide 4K 16:9',
    cameraBrand: 'DJI',
    cameraModel: 'O4 Air Unit Pro',
    lensModel: 'Wide 155°',
    aspectRatio: '16:9',
    isOfficial: true,
  },
  {
    identifier: 'DJI/DJI_O4_Air_Unit_Pro_4by3_3840x2880-59.94fps.json',
    displayName: 'DJI O4 Air Unit Pro — 4:3 Open Gate',
    cameraBrand: 'DJI',
    cameraModel: 'O4 Air Unit Pro',
    lensModel: 'Wide 4:3',
    aspectRatio: '4:3',
    isOfficial: true,
  },
  {
    identifier: 'DJI/DJI_O4_Air_Unit_Wide_16by9_3840x2160-59.94fps.json',
    displayName: 'DJI O4 Air Unit (Lite) — Wide 4K 16:9',
    cameraBrand: 'DJI',
    cameraModel: 'O4 Air Unit',
    lensModel: 'Wide 117°',
    aspectRatio: '16:9',
    isOfficial: true,
  },
  {
    identifier: 'DJI/DJI_Avata_2_Wide_16by9_3840x2160-59.94fps.json',
    displayName: 'DJI Avata 2 — Wide 4K 16:9',
    cameraBrand: 'DJI',
    cameraModel: 'Avata 2',
    lensModel: 'Ultra-Wide',
    aspectRatio: '16:9',
    isOfficial: true,
  },
  {
    identifier: 'GoPro/GoPro_HERO13_Black_Wide_16by9_3840x2160-59.94fps.json',
    displayName: 'GoPro HERO13 Black — Wide 4K 16:9',
    cameraBrand: 'GoPro',
    cameraModel: 'HERO13 Black',
    lensModel: 'Wide',
    aspectRatio: '16:9',
    isOfficial: true,
  },
  {
    identifier: 'GoPro/GoPro_HERO12_Black_8by7_5312x4648-29.97fps.json',
    displayName: 'GoPro HERO12 Black — 8:7 Full Sensor',
    cameraBrand: 'GoPro',
    cameraModel: 'HERO12 Black',
    lensModel: 'Wide 8:7',
    aspectRatio: '8:7',
    isOfficial: true,
  },
  {
    identifier: 'Sony/Sony_FX3_FE_16-35mm_F2.8_GM_3840x2160-59.94fps.json',
    displayName: 'Sony FX3 — FE 16-35mm f/2.8 GM',
    cameraBrand: 'Sony',
    cameraModel: 'FX3',
    lensModel: 'FE 16-35mm f/2.8 GM',
    aspectRatio: '16:9',
    isOfficial: true,
  },
  {
    identifier: 'Insta360/Insta360_GO_3S_Wide_3840x2160-29.97fps.json',
    displayName: 'Insta360 GO 3S — ActionView 4K',
    cameraBrand: 'Insta360',
    cameraModel: 'GO 3S',
    lensModel: 'Wide',
    aspectRatio: '16:9',
    isOfficial: true,
  },
];

/**
 * Packs a valid 416-byte KernelParams uniform buffer matching `wgpu_undistort.wgsl`.
 */
export function packKernelParams(opts: {
  width: number;
  height: number;
  outputWidth: number;
  outputHeight: number;
  matrixCount: number;
  fov: number;
  lensCorrectionAmount: number;
  backgroundMode: 'solid' | 'repeat' | 'mirror' | 'margin_feather';
  backgroundColor?: string;
  backgroundMargin?: number;
  backgroundMarginFeather?: number;
  distortionModel?: number;
  k?: number[];
  fx?: number;
  fy?: number;
  cx?: number;
  cy?: number;
  flags?: number;
}): ArrayBuffer {
  const buf = new ArrayBuffer(KERNEL_PARAMS_BYTE_SIZE);
  const dv = new DataView(buf);

  const bgModeInt =
    opts.backgroundMode === 'repeat'
      ? 1
      : opts.backgroundMode === 'mirror'
        ? 2
        : opts.backgroundMode === 'margin_feather'
          ? 3
          : 0;
  const fx = opts.fx ?? opts.width * 0.52;
  const fy = opts.fy ?? opts.width * 0.52;
  const cx = opts.cx ?? opts.width * 0.5;
  const cy = opts.cy ?? opts.height * 0.5;

  // Offset 0..48 (12 x i32)
  dv.setInt32(0, opts.width, true);
  dv.setInt32(4, opts.height, true);
  dv.setInt32(8, opts.width * 4, true);
  dv.setInt32(12, opts.outputWidth, true);
  dv.setInt32(16, opts.outputHeight, true);
  dv.setInt32(20, opts.outputWidth * 4, true);
  dv.setInt32(24, Math.max(1, opts.matrixCount), true);
  dv.setInt32(28, 2, true); // Bilinear default
  dv.setInt32(32, bgModeInt, true);
  dv.setInt32(36, opts.flags ?? 0, true);
  dv.setInt32(40, 4, true);
  dv.setInt32(44, 4, true);

  // Offset 48..64: background vec4<f32> (deep neutral obsidian)
  dv.setFloat32(48, 0.03, true);
  dv.setFloat32(52, 0.03, true);
  dv.setFloat32(56, 0.04, true);
  dv.setFloat32(60, 1.0, true);

  // Offset 64..80: f vec2<f32>, c vec2<f32>
  dv.setFloat32(64, fx, true);
  dv.setFloat32(68, fy, true);
  dv.setFloat32(72, cx, true);
  dv.setFloat32(76, cy, true);

  // Offset 80..176: k1..k6 (24 floats)
  const k = opts.k ?? [-0.025, 0.008, -0.002, 0.0005];
  for (let i = 0; i < Math.min(k.length, 24); i++) {
    dv.setFloat32(80 + i * 4, k[i], true);
  }

  // Offset 176..192
  dv.setFloat32(176, Math.max(0.1, opts.fov), true);
  dv.setFloat32(180, 0.0, true); // field_limit
  dv.setFloat32(184, opts.lensCorrectionAmount, true);
  dv.setFloat32(188, 1.0, true); // input_vertical_stretch

  // Offset 192..208
  dv.setFloat32(192, 1.0, true); // input_horizontal_stretch
  dv.setFloat32(196, opts.backgroundMargin ?? 0.0, true); // background_margin
  dv.setFloat32(200, opts.backgroundMarginFeather ?? 0.0, true); // background_margin_feather
  dv.setFloat32(204, 1.0, true); // canvas_scale

  // Offset 208..224: input_rotation, output_rotation, translation2d
  dv.setFloat32(208, 0.0, true);
  dv.setFloat32(212, 0.0, true);
  dv.setFloat32(216, 0.0, true);
  dv.setFloat32(220, 0.0, true);

  // Offset 224..240: translation3d vec4<f32>
  // Offset 240..256: source_rect vec4<i32>
  dv.setInt32(240, 0, true);
  dv.setInt32(244, 0, true);
  dv.setInt32(248, opts.width, true);
  dv.setInt32(252, opts.height, true);

  // Offset 256..272: output_rect vec4<i32>
  dv.setInt32(256, 0, true);
  dv.setInt32(260, 0, true);
  dv.setInt32(264, opts.outputWidth, true);
  dv.setInt32(268, opts.outputHeight, true);

  // Offset 336..352: safe_area_rect vec4<f32>
  dv.setFloat32(336, opts.outputWidth * 0.05, true);
  dv.setFloat32(340, opts.outputHeight * 0.05, true);
  dv.setFloat32(344, opts.outputWidth * 0.95, true);
  dv.setFloat32(348, opts.outputHeight * 0.95, true);

  // Offset 352..368: max_pixel_value, distortion_model, digital_lens, pixel_value_limit
  dv.setFloat32(352, 1.0, true);
  dv.setInt32(356, opts.distortionModel ?? DistortionModelId.OpenCVFisheye, true);
  dv.setInt32(360, DistortionModelId.None, true);
  dv.setFloat32(364, 1.0, true);

  // Offset 368..384: light_refraction_coefficient, plane_index, output_projection, reserved2
  dv.setFloat32(368, 1.0, true);
  dv.setInt32(372, 0, true);
  dv.setInt32(376, 0, true);
  dv.setFloat32(380, 0.0, true);

  return buf;
}

interface SyntheticO4SpikeSpec {
  timestampMs: number;
  axis: 'pitch' | 'roll' | 'yaw';
  peakJumpDegS: number;
  madZ: number;
  tailAmplitudeDegS: number;
  tailTauMs: number;
  minSensitivity: 'conservative' | 'balanced' | 'aggressive';
}

const SENSITIVITY_RANK: Record<'conservative' | 'balanced' | 'aggressive', number> = {
  conservative: 0,
  balanced: 1,
  aggressive: 2,
};

function isSpikeExcluded(timestampMs: number, excludedMs: readonly number[]): boolean {
  for (let i = 0; i < excludedMs.length; i += 1) {
    if (Math.abs(excludedMs[i] - timestampMs) <= 25) return true;
  }
  return false;
}

export class MockGyroEngine implements GyroEngineApi {
  private params: StabilizationParams = {
    ...DEFAULT_STABILIZATION_PARAMS,
    o4ExcludedSpikesMs: [...DEFAULT_STABILIZATION_PARAMS.o4ExcludedSpikesMs],
  };
  private durationMs = 6000;
  private width = 1920;
  private height = 1080;
  private fps = 60;
  private filename = 'DJI_O4_Pro_Sample.mp4';
  private isDjiO4 = true;
  private detectedUnit: string | null = 'DJI O4 Air Unit Pro';
  private isExternalGyro = false;
  private externalGyroFilename: string | null = null;
  private selectedLens = SAMPLE_LENS_PROFILES[0].identifier;
  private spikeTimestampsMs = new Float64Array([1200, 3100, 4800]);
  private syncOffsetsMs: Array<{ timestampMs: number; offsetMs: number }> = [];
  private pendingSyncPlan: SyncWindowPlan | null = null;
  private opticalHasCorrection = false;
  private opticalEnabled = false;
  private opticalStrength = 1.0;
  private opticalPerFrame = false;
  private opticalFrames = 0;
  private opticalMeasuredFrames = 0;
  private opticalPendingPairs = 0;
  private opticalRmsDeg = 0;
  private opticalStale = false;

  async init(): Promise<void> {
    // Ready immediately
  }

  async loadTelemetryFromFile(
    file: File,
    metaHint?: { width: number; height: number; fps: number; durationMs: number; frameCount: number; codec?: string }
  ): Promise<VideoSummary> {
    this.filename = file.name;
    this.width = metaHint?.width ?? 3840;
    this.height = metaHint?.height ?? 2160;
    this.fps = metaHint?.fps ?? 59.94;
    this.durationMs = metaHint?.durationMs && metaHint.durationMs > 0 ? metaHint.durationMs : 6000;
    const frameCount = metaHint?.frameCount ?? Math.round((this.durationMs / 1000) * this.fps);
    const isO4 = /dji|o4|sample/i.test(file.name);
    this.isDjiO4 = isO4;
    this.isExternalGyro = false;
    this.externalGyroFilename = null;
    this.detectedUnit = /o4.*pro/i.test(file.name)
      ? 'DJI O4 Air Unit Pro'
      : /o4/i.test(file.name)
        ? 'DJI O4 Air Unit'
        : isO4
          ? 'DJI O4 Air Unit Pro'
          : null;

    const detected = this.getDetectedSpikeSpecs();
    this.spikeTimestampsMs = Float64Array.from(detected, (s) => s.timestampMs);
    this.syncOffsetsMs = [];
    this.pendingSyncPlan = null;
    this.resetOpticalCorrectionState();

    return {
      filename: file.name,
      sizeBytes: file.size,
      width: this.width,
      height: this.height,
      fps: this.fps,
      durationMs: this.durationMs,
      frameCount,
      codec: metaHint?.codec ?? 'avc1.640033',
      cameraModel: this.detectedUnit ?? 'Action Camera (Simulated)',
      hasEmbeddedGyro: true,
      suspectedO4I469d: this.spikeTimestampsMs.length > 0,
      o4SpikesDetected: this.spikeTimestampsMs.length,
      frameReadoutTimeMs: isO4 ? 11.4 : 8.5,
      frameReadoutDirection: 'top_to_bottom',
      integrationMethod: 'vqf',
      hasEmbeddedLens: isO4,
    };
  }

  async loadExternalGyroFile(file: File): Promise<void> {
    this.isExternalGyro = true;
    this.externalGyroFilename = file.name;
    this.spikeTimestampsMs = new Float64Array([]);
    this.syncOffsetsMs = [];
    this.pendingSyncPlan = null;
    this.resetOpticalCorrectionState();
  }

  async searchLensProfiles(query: string): Promise<LensProfileSummary[]> {
    const q = query.trim().toLowerCase();
    if (!q) return SAMPLE_LENS_PROFILES;
    return SAMPLE_LENS_PROFILES.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        p.cameraBrand.toLowerCase().includes(q) ||
        p.cameraModel.toLowerCase().includes(q) ||
        p.lensModel.toLowerCase().includes(q)
    );
  }

  async selectLensProfile(identifier: string): Promise<void> {
    this.selectedLens = identifier;
  }

  async updateParams(patch: Partial<StabilizationParams>): Promise<{
    params: StabilizationParams;
    chart: GyroChartData;
  }> {
    this.params = {
      ...this.params,
      ...patch,
      o4ExcludedSpikesMs: Array.isArray(patch.o4ExcludedSpikesMs)
        ? [...patch.o4ExcludedSpikesMs]
        : [...this.params.o4ExcludedSpikesMs],
    };
    return {
      params: {
        ...this.params,
        o4ExcludedSpikesMs: [...this.params.o4ExcludedSpikesMs],
      },
      chart: this.buildSyntheticChart(),
    };
  }

  async computeFrameUniforms(timestampMs: number, outW: number, outH: number): Promise<FrameUniformPacket> {
    const t = timestampMs / 1000;
    const strength = this.params.enabled ? this.params.smoothness : 0;
    const rollRad =
      ((this.params.horizonLockEnabled ? this.params.horizonRollDeg : 0) * Math.PI) / 180 +
      (this.params.enabled ? Math.sin(t * 2.1) * 0.035 * strength : 0);
    const pitchRad = this.params.enabled ? Math.cos(t * 1.7) * 0.025 * strength : 0;
    const yawRad = this.params.enabled ? Math.sin(t * 1.3) * 0.02 * strength : 0;

    // Build 3x3 rotation matrix R = Rz(roll) * Rx(pitch) * Ry(yaw)
    const cr = Math.cos(rollRad), sr = Math.sin(rollRad);
    const cp = Math.cos(pitchRad), sp = Math.sin(pitchRad);
    const cy = Math.cos(yawRad), sy = Math.sin(yawRad);

    const r00 = cr * cy - sr * sp * sy;
    const r01 = -sr * cp;
    const r02 = cr * sy + sr * sp * cy;
    const r10 = sr * cy + cr * sp * sy;
    const r11 = cr * cp;
    const r12 = sr * sy - cr * sp * cy;
    const r20 = -cp * sy;
    const r21 = sp;
    const r22 = cp * cy;

    const matrices = new Float32Array(MATRIX_STRIDE_FLOATS);
    matrices[0] = r00; matrices[1] = r01; matrices[2] = r02;
    matrices[3] = r10; matrices[4] = r11; matrices[5] = r12;
    matrices[6] = r20; matrices[7] = r21; matrices[8] = r22;
    matrices[14] = 1.0;

    const fovVal = this.params.enabled
      ? this.params.fov + (this.params.fovOverview ? 1.0 : 0.0)
      : 1.0;

    const kernelParamsBuffer = packKernelParams({
      width: this.width,
      height: this.height,
      outputWidth: outW,
      outputHeight: outH,
      matrixCount: 1,
      fov: fovVal,
      lensCorrectionAmount: this.params.enabled ? this.params.lensCorrectionAmount : 0.0,
      backgroundMode: this.params.backgroundMode,
      backgroundMargin: this.params.backgroundMargin,
      backgroundMarginFeather: this.params.backgroundMarginFeather,
      distortionModel: DistortionModelId.OpenCVFisheye,
    });

    return {
      kernelParamsBuffer,
      matrices,
      matrixCount: 1,
      zoomPercent: fovVal > 0.001 ? 100 / Math.max(0.1, this.params.fov) : 100,
    };
  }

  async exportGyroflowProjectJson(): Promise<string> {
    return JSON.stringify(
      {
        title: 'Gyroflux Project',
        version: 2,
        videofile: this.filename,
        calibration_data: { identifier: this.selectedLens },
        stabilization: this.params,
      },
      null,
      2
    );
  }

  async beginAutoSync(
    settings: SyncSettings,
    trimStartMs: number,
    trimEndMs: number
  ): Promise<SyncWindowPlan> {
    const startMs = Math.max(0, Number.isFinite(trimStartMs) ? trimStartMs : 0);
    const effectiveEndMs =
      Number.isFinite(trimEndMs) && trimEndMs > startMs ? trimEndMs : Math.max(startMs + 1000, this.durationMs);
    const spanMs = Math.max(100, effectiveEndMs - startMs);

    const maxPoints = Math.max(1, Math.min(20, Math.round(settings.maxSyncPoints || 3)));
    const count = settings.autoSyncPoints
      ? Math.max(1, Math.min(maxPoints, Math.round(spanMs / 10000)))
      : maxPoints;

    const halfWindowMs = Math.max(250, (Math.max(0.2, settings.timePerSyncPointSec || 1.5) * 1000) / 2);
    const syncPointsMs: number[] = [];
    const rangesMs: Array<{ startMs: number; endMs: number }> = [];

    for (let i = 0; i < count; i += 1) {
      const centerMs = Math.round(startMs + ((i + 1) / (count + 1)) * spanMs);
      syncPointsMs.push(centerMs);
      rangesMs.push({
        startMs: Math.max(0, Math.round(centerMs - halfWindowMs)),
        endMs: Math.min(Math.round(effectiveEndMs), Math.round(centerMs + halfWindowMs)),
      });
    }

    const targetHeight =
      settings.processingResolution === 'full'
        ? this.height || 1080
        : settings.processingResolution === '2160p'
          ? 2160
          : settings.processingResolution === '1080p'
            ? 1080
            : settings.processingResolution === '480p'
              ? 480
              : 720;

    const plan: SyncWindowPlan = {
      syncPointsMs,
      rangesMs,
      targetHeight,
      everyNthFrame: Math.max(1, Math.round(settings.everyNthFrame || 1)),
    };
    this.pendingSyncPlan = plan;
    return plan;
  }

  async feedAutoSyncFrame(
    _frameNo: number,
    _timestampUs: number,
    _width: number,
    _height: number,
    _luma: Uint8Array
  ): Promise<void> {
    // Mock engine accepts decoded luma frames without retaining buffers.
  }

  async finishAutoSync(): Promise<{ points: SyncPointResult[]; chart: GyroChartData }> {
    const planPoints = this.pendingSyncPlan?.syncPointsMs;
    const timestamps =
      planPoints && planPoints.length > 0
        ? planPoints
        : [
            Math.round(this.durationMs * 0.2),
            Math.round(this.durationMs * 0.5),
            Math.round(this.durationMs * 0.8),
          ];

    const points: SyncPointResult[] = timestamps.map((timestampMs, index) => ({
      timestampMs,
      offsetMs: Number((12.4 + index * 0.85).toFixed(2)),
      cost: Number((0.018 + index * 0.004).toFixed(4)),
    }));

    this.syncOffsetsMs = points.map(({ timestampMs, offsetMs }) => ({
      timestampMs,
      offsetMs,
    }));
    this.pendingSyncPlan = null;

    return {
      points,
      chart: this.buildSyntheticChart(),
    };
  }

  async clearSyncPoints(): Promise<GyroChartData> {
    this.syncOffsetsMs = [];
    this.pendingSyncPlan = null;
    return this.buildSyntheticChart();
  }

  async setSyncPointOffset(timestampMs: number, offsetMs: number): Promise<GyroChartData> {
    const existingIndex = this.syncOffsetsMs.findIndex(
      (entry) => Math.abs(entry.timestampMs - timestampMs) < 1e-3
    );

    if (!Number.isFinite(offsetMs)) {
      if (existingIndex >= 0) {
        this.syncOffsetsMs.splice(existingIndex, 1);
      }
    } else if (existingIndex >= 0) {
      this.syncOffsetsMs[existingIndex] = { timestampMs, offsetMs };
    } else {
      this.syncOffsetsMs.push({ timestampMs, offsetMs });
      this.syncOffsetsMs.sort((a, b) => a.timestampMs - b.timestampMs);
    }

    return this.buildSyntheticChart();
  }

  async getO4Diagnostics(): Promise<O4Diagnostics | null> {
    const detectedSpecs = this.getDetectedSpikeSpecs();
    const excludedMs = this.params.o4ExcludedSpikesMs;
    const spikes: O4SpikeDetail[] = detectedSpecs.map((spec) => ({
      timestampMs: spec.timestampMs,
      axis: spec.axis,
      peakJumpDegS: spec.peakJumpDegS,
      madZ: spec.madZ,
      tailAmplitudeDegS: spec.tailAmplitudeDegS,
      tailTauMs: spec.tailTauMs,
      excluded: isSpikeExcluded(spec.timestampMs, excludedMs),
    }));

    const activeCount = this.params.o4GyroScrubEnabled
      ? spikes.filter((s) => !s.excluded).length
      : 0;
    const scrubApplied = this.params.o4GyroScrubEnabled && activeCount > 0;
    const { preScrubRmsDegS, postScrubRmsDegS } = this.computeSyntheticRmsMetrics(detectedSpecs);
    const rmsReductionPct =
      scrubApplied && preScrubRmsDegS > 1e-6
        ? Math.max(0, Number((((preScrubRmsDegS - postScrubRmsDegS) / preScrubRmsDegS) * 100).toFixed(1)))
        : 0;

    const selectedProfile = SAMPLE_LENS_PROFILES.find((p) => p.identifier === this.selectedLens);
    const lensSourceLabel = selectedProfile
      ? selectedProfile.displayName
      : this.isDjiO4
        ? 'Embedded DJI O4 calibration'
        : 'None';
    const gyroSourceLabel = this.isExternalGyro
      ? `External IMU (${this.externalGyroFilename ?? 'log'})`
      : this.isDjiO4
        ? 'DJI O4 Embedded IMU (2000 Hz)'
        : 'Embedded Camera IMU (200 Hz)';

    return {
      detectedUnit: this.detectedUnit,
      isDjiO4: this.isDjiO4,
      suspectedI469d: !this.isExternalGyro && spikes.length > 0,
      hasEmbeddedLens: this.isDjiO4,
      lensSourceLabel,
      gyroSourceLabel,
      isExternalGyro: this.isExternalGyro,
      sampleRateHz: this.isExternalGyro ? 500 : this.isDjiO4 ? 2000 : 200,
      scrubApplied,
      activeScrubbedCount: activeCount,
      preScrubRmsDegS: Number(preScrubRmsDegS.toFixed(2)),
      postScrubRmsDegS: Number(postScrubRmsDegS.toFixed(2)),
      rmsReductionPct,
      spikes,
    };
  }

  private resetOpticalCorrectionState(): void {
    this.opticalHasCorrection = false;
    this.opticalEnabled = false;
    this.opticalFrames = 0;
    this.opticalMeasuredFrames = 0;
    this.opticalPendingPairs = 0;
    this.opticalRmsDeg = 0;
    this.opticalStale = false;
  }

  private buildOpticalCorrectionInfo(): OpticalCorrectionInfo {
    const applied =
      this.opticalHasCorrection && this.opticalEnabled && this.opticalStrength > 0;
    return {
      available: true,
      hasCorrection: this.opticalHasCorrection,
      enabled: this.opticalEnabled,
      applied,
      stale: this.opticalHasCorrection && this.opticalStale,
      hasMotion: this.opticalFrames > 0 || this.durationMs > 0,
      strength: this.opticalStrength,
      perFrame: this.opticalPerFrame,
      frames: this.opticalFrames,
      measuredFrames: this.opticalMeasuredFrames,
      rmsDeg: applied
        ? Number((this.opticalRmsDeg * this.opticalStrength).toFixed(3))
        : this.opticalHasCorrection
          ? Number(this.opticalRmsDeg.toFixed(3))
          : 0,
    };
  }

  async beginOpticalCorrection(
    _trackedWidth: number,
    _trackedHeight: number,
    _trimStartMs: number,
    _trimEndMs: number
  ): Promise<void> {
    this.opticalPendingPairs = 0;
    this.opticalMeasuredFrames = 0;
  }

  async feedOpticalPairs(pairs: OpticalTrackedPair[]): Promise<void> {
    this.opticalPendingPairs += pairs.length;
    for (const pair of pairs) {
      if (pair.ids.length >= 4) {
        this.opticalMeasuredFrames += 1;
      }
    }
  }

  async finishOpticalCorrection(
    strength: number,
    perFrame: boolean
  ): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
    const clampedStrength = Number.isFinite(strength)
      ? Math.max(0, Math.min(1, strength))
      : 1.0;
    const estimatedFrames = Math.max(1, Math.round((this.durationMs / 1000) * this.fps));
    this.opticalFrames =
      this.opticalPendingPairs > 0 ? this.opticalPendingPairs + 1 : estimatedFrames;
    this.opticalMeasuredFrames =
      this.opticalPendingPairs > 0
        ? Math.max(1, this.opticalMeasuredFrames)
        : Math.max(1, Math.round(this.opticalFrames * 0.92));
    this.opticalHasCorrection = true;
    this.opticalEnabled = true;
    this.opticalStrength = clampedStrength;
    this.opticalPerFrame = Boolean(perFrame);
    this.opticalStale = false;
    this.opticalRmsDeg = this.opticalPerFrame ? 0.14 : 0.08;

    return {
      info: this.buildOpticalCorrectionInfo(),
      chart: this.buildSyntheticChart(),
    };
  }

  async updateOpticalCorrection(
    enabled: boolean,
    strength: number,
    perFrame: boolean
  ): Promise<{ info: OpticalCorrectionInfo; chart: GyroChartData }> {
    const clampedStrength = Number.isFinite(strength)
      ? Math.max(0, Math.min(1, strength))
      : this.opticalStrength;
    this.opticalEnabled = Boolean(enabled);
    this.opticalStrength = clampedStrength;
    this.opticalPerFrame = Boolean(perFrame);
    if (this.opticalHasCorrection) {
      this.opticalRmsDeg = this.opticalPerFrame ? 0.14 : 0.08;
    }

    return {
      info: this.buildOpticalCorrectionInfo(),
      chart: this.buildSyntheticChart(),
    };
  }

  async clearOpticalCorrection(): Promise<{
    info: OpticalCorrectionInfo;
    chart: GyroChartData;
  }> {
    this.resetOpticalCorrectionState();
    return {
      info: this.buildOpticalCorrectionInfo(),
      chart: this.buildSyntheticChart(),
    };
  }

  async getOpticalCorrectionInfo(): Promise<OpticalCorrectionInfo> {
    return this.buildOpticalCorrectionInfo();
  }

  private getPhysicalSpikeSpecs(): SyntheticO4SpikeSpec[] {
    if (this.isExternalGyro) return [];
    const scale = this.durationMs < 5200 ? this.durationMs / 6000 : 1;
    const t = (ms: number) => Math.round(ms * scale);
    if (!this.isDjiO4) {
      return [
        {
          timestampMs: Math.round(this.durationMs * 0.32),
          axis: 'roll',
          peakJumpDegS: 88.4,
          madZ: 10.6,
          tailAmplitudeDegS: 5.9,
          tailTauMs: 2100,
          minSensitivity: 'balanced',
        },
        {
          timestampMs: Math.round(this.durationMs * 0.71),
          axis: 'roll',
          peakJumpDegS: 102.7,
          madZ: 12.8,
          tailAmplitudeDegS: 7.1,
          tailTauMs: 2250,
          minSensitivity: 'conservative',
        },
      ];
    }
    return [
      {
        timestampMs: t(1200),
        axis: 'roll',
        peakJumpDegS: 124.5,
        madZ: 14.8,
        tailAmplitudeDegS: 8.6,
        tailTauMs: 2400,
        minSensitivity: 'conservative',
      },
      {
        timestampMs: t(2250),
        axis: 'roll',
        peakJumpDegS: 48.5,
        madZ: 6.4,
        tailAmplitudeDegS: 3.4,
        tailTauMs: 1800,
        minSensitivity: 'aggressive',
      },
      {
        timestampMs: t(3100),
        axis: 'roll',
        peakJumpDegS: 118.2,
        madZ: 13.4,
        tailAmplitudeDegS: 8.2,
        tailTauMs: 2350,
        minSensitivity: 'balanced',
      },
      {
        timestampMs: t(4800),
        axis: 'roll',
        peakJumpDegS: 131.0,
        madZ: 16.1,
        tailAmplitudeDegS: 9.1,
        tailTauMs: 2450,
        minSensitivity: 'conservative',
      },
    ];
  }

  private getDetectedSpikeSpecs(): SyntheticO4SpikeSpec[] {
    const rank = SENSITIVITY_RANK[this.params.o4ScrubSensitivity] ?? 1;
    return this.getPhysicalSpikeSpecs().filter(
      (spec) => SENSITIVITY_RANK[spec.minSensitivity] <= rank
    );
  }

  private evalSpikeContribution(
    tsMs: number,
    spec: SyntheticO4SpikeSpec,
    includeImpulse: boolean,
    includeTail: boolean
  ): number {
    const dt = (tsMs - spec.timestampMs) / 1000;
    if (dt < 0 || dt >= 6.0) return 0;
    if (dt < 0.08) {
      return includeImpulse ? spec.peakJumpDegS * 0.52 * Math.exp(-dt * 45) : 0;
    }
    return includeTail
      ? -spec.tailAmplitudeDegS * Math.exp(-(dt - 0.08) / Math.max(0.1, spec.tailTauMs / 1000))
      : 0;
  }

  private computeSyntheticRmsMetrics(detectedSpecs: SyntheticO4SpikeSpec[]): {
    preScrubRmsDegS: number;
    postScrubRmsDegS: number;
  } {
    const physicalSpecs = this.getPhysicalSpikeSpecs();
    const detectedSet = new Set(detectedSpecs.map((s) => s.timestampMs));
    const count = 600;
    let sumSqPre = 0;
    let sumSqPost = 0;

    for (let i = 0; i < count; i++) {
      const ts = (i / (count - 1)) * this.durationMs;
      const t = ts / 1000;
      const baseY = Math.cos(t * 0.9) * 24 + Math.sin(t * 5.1) * 7 + Math.sin(t * 14.7) * 3.0;
      let preOffset = 0;
      let postOffset = 0;
      for (const spec of physicalSpecs) {
        const full = this.evalSpikeContribution(ts, spec, true, true);
        preOffset += full;
        const shouldScrub =
          this.params.o4GyroScrubEnabled &&
          detectedSet.has(spec.timestampMs) &&
          !isSpikeExcluded(spec.timestampMs, this.params.o4ExcludedSpikesMs);
        if (shouldScrub) {
          postOffset += this.evalSpikeContribution(ts, spec, false, !this.params.o4RemoveTail);
        } else {
          postOffset += full;
        }
      }
      const preVal = baseY + preOffset;
      const postVal = baseY + postOffset;
      sumSqPre += preVal * preVal;
      sumSqPost += postVal * postVal;
    }

    return {
      preScrubRmsDegS: Math.sqrt(sumSqPre / count),
      postScrubRmsDegS: Math.sqrt(sumSqPost / count),
    };
  }

  private buildSyntheticChart(): GyroChartData {
    const count = 600;
    const timestampsMs = new Float64Array(count);
    const rawX = new Float32Array(count);
    const rawY = new Float32Array(count);
    const rawZ = new Float32Array(count);
    const smoothX = new Float32Array(count);
    const smoothY = new Float32Array(count);
    const smoothZ = new Float32Array(count);
    const quatX = new Float32Array(count);
    const quatY = new Float32Array(count);
    const quatZ = new Float32Array(count);
    const quatW = new Float32Array(count);
    const smoothQuatX = new Float32Array(count);
    const smoothQuatY = new Float32Array(count);
    const smoothQuatZ = new Float32Array(count);
    const smoothQuatW = new Float32Array(count);
    const zoomFov = new Float32Array(count);

    const physicalSpecs = this.getPhysicalSpikeSpecs();
    const detectedSpecs = this.getDetectedSpikeSpecs();
    const detectedSet = new Set(detectedSpecs.map((s) => s.timestampMs));
    this.spikeTimestampsMs = Float64Array.from(detectedSpecs, (s) => s.timestampMs);

    const scrubEnabled = this.params.o4GyroScrubEnabled;
    const unscrubbedX = scrubEnabled ? new Float32Array(count) : undefined;
    const unscrubbedY = scrubEnabled ? new Float32Array(count) : undefined;
    const unscrubbedZ = scrubEnabled ? new Float32Array(count) : undefined;

    const alpha = Math.max(0.05, 1.0 - this.params.smoothness * 0.92);
    let sx = 0, sy = 0, sz = 0;
    let sPitch = 0, sRoll = 0, sYaw = 0;

    const eulerToUnitQuat = (
      pitch: number,
      roll: number,
      yaw: number
    ): [number, number, number, number] => {
      const cx = Math.cos(pitch * 0.5);
      const sxq = Math.sin(pitch * 0.5);
      const cy = Math.cos(roll * 0.5);
      const syq = Math.sin(roll * 0.5);
      const cz = Math.cos(yaw * 0.5);
      const szq = Math.sin(yaw * 0.5);
      let qw = cx * cy * cz + sxq * syq * szq;
      let qx = sxq * cy * cz - cx * syq * szq;
      let qy = cx * syq * cz + sxq * cy * szq;
      let qz = cx * cy * szq - sxq * syq * cz;
      const norm = Math.hypot(qx, qy, qz, qw) || 1;
      qx /= norm;
      qy /= norm;
      qz /= norm;
      qw /= norm;
      return [qx, qy, qz, qw];
    };

    for (let i = 0; i < count; i++) {
      const ts = (i / (count - 1)) * this.durationMs;
      const t = ts / 1000;
      timestampsMs[i] = ts;

      const x = Math.sin(t * 1.4) * 18 + Math.sin(t * 7.3) * 6 + Math.cos(t * 19.1) * 2.5;
      const y = Math.cos(t * 0.9) * 24 + Math.sin(t * 5.1) * 7 + Math.sin(t * 14.7) * 3.0;
      const z = Math.sin(t * 0.6) * 32 + Math.cos(t * 3.8) * 5 + Math.sin(t * 11.2) * 2.0;

      // Simulate DJI O4 I469D single-axis impulse spikes + exponential decay tails
      let unscrubbedOffsetY = 0;
      let scrubbedOffsetY = 0;
      for (const spec of physicalSpecs) {
        const full = this.evalSpikeContribution(ts, spec, true, true);
        unscrubbedOffsetY += full;
        const shouldScrub =
          scrubEnabled &&
          detectedSet.has(spec.timestampMs) &&
          !isSpikeExcluded(spec.timestampMs, this.params.o4ExcludedSpikesMs);
        if (shouldScrub) {
          scrubbedOffsetY += this.evalSpikeContribution(
            ts,
            spec,
            false,
            !this.params.o4RemoveTail
          );
        } else {
          scrubbedOffsetY += full;
        }
      }

      if (unscrubbedX && unscrubbedY && unscrubbedZ) {
        unscrubbedX[i] = x;
        unscrubbedY[i] = y + unscrubbedOffsetY;
        unscrubbedZ[i] = z;
      }

      const opticalDamping =
        this.opticalHasCorrection && this.opticalEnabled
          ? 1 - 0.18 * this.opticalStrength * (this.opticalPerFrame ? 1.15 : 1.0)
          : 1;
      const activeOffsetY = (scrubEnabled ? scrubbedOffsetY : unscrubbedOffsetY) * opticalDamping;
      const activeY = y + activeOffsetY;
      rawX[i] = x;
      rawY[i] = activeY;
      rawZ[i] = z;

      sx = i === 0 ? x : sx + alpha * (x - sx);
      sy = i === 0 ? activeY : sy + alpha * (activeY - sy);
      sz = i === 0 ? z : sz + alpha * (z - sz);

      smoothX[i] = this.params.enabled ? sx : x;
      smoothY[i] = this.params.enabled ? sy : activeY;
      smoothZ[i] = this.params.enabled ? sz : z;

      // Smooth unit quaternion orientation curves (raw vs stabilized)
      const rawPitch =
        Math.sin(t * 1.4) * 0.22 + Math.sin(t * 7.3) * 0.045 + Math.cos(t * 19.1) * 0.015;
      const rawRoll =
        Math.cos(t * 0.9) * 0.28 +
        Math.sin(t * 5.1) * 0.055 +
        Math.sin(t * 14.7) * 0.018 +
        activeOffsetY * 0.0025;
      const rawYaw =
        Math.sin(t * 0.6) * 0.35 + Math.cos(t * 3.8) * 0.04 + Math.sin(t * 11.2) * 0.012;

      sPitch = i === 0 ? rawPitch : sPitch + alpha * (rawPitch - sPitch);
      sRoll = i === 0 ? rawRoll : sRoll + alpha * (rawRoll - sRoll);
      sYaw = i === 0 ? rawYaw : sYaw + alpha * (rawYaw - sYaw);

      const [rqx, rqy, rqz, rqw] = eulerToUnitQuat(rawPitch, rawRoll, rawYaw);
      quatX[i] = rqx;
      quatY[i] = rqy;
      quatZ[i] = rqz;
      quatW[i] = rqw;

      const [sqx, sqy, sqz, sqw] = this.params.enabled
        ? eulerToUnitQuat(sPitch, sRoll, sYaw)
        : [rqx, rqy, rqz, rqw];
      smoothQuatX[i] = sqx;
      smoothQuatY[i] = sqy;
      smoothQuatZ[i] = sqz;
      smoothQuatW[i] = sqw;

      // Dynamic zooming FOV curve in (0..1]
      if (!this.params.enabled || this.params.zoomingMethod === 'disabled') {
        zoomFov[i] = 1.0;
      } else if (this.params.zoomingMethod === 'static') {
        zoomFov[i] = Math.max(0.55, 1.0 - 0.14 * this.params.smoothness);
      } else {
        const baseFov = 1.0 - 0.1 * this.params.smoothness;
        const wave =
          0.05 *
          this.params.smoothness *
          (0.6 * Math.sin(t * 1.15) + 0.4 * Math.cos(t * 2.4 + 0.7));
        zoomFov[i] = Math.min(1.0, Math.max(0.5, baseFov - Math.abs(wave)));
      }
    }

    const chart: GyroChartData = {
      timestampsMs,
      rawX,
      rawY,
      rawZ,
      smoothX,
      smoothY,
      smoothZ,
      quatX,
      quatY,
      quatZ,
      quatW,
      smoothQuatX,
      smoothQuatY,
      smoothQuatZ,
      smoothQuatW,
      zoomFov,
      spikeTimestampsMs: this.spikeTimestampsMs,
      syncOffsetsMs: this.syncOffsetsMs.map((entry) => ({ ...entry })),
    };
    if (unscrubbedX && unscrubbedY && unscrubbedZ) {
      chart.unscrubbedX = unscrubbedX;
      chart.unscrubbedY = unscrubbedY;
      chart.unscrubbedZ = unscrubbedZ;
    }
    return chart;
  }
}
