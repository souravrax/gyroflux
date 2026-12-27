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

export class MockGyroEngine implements GyroEngineApi {
  private params: StabilizationParams = { ...DEFAULT_STABILIZATION_PARAMS };
  private durationMs = 24000;
  private width = 1920;
  private height = 1080;
  private fps = 60;
  private filename = 'DJI_O4_Pro_Sample.mp4';
  private selectedLens = SAMPLE_LENS_PROFILES[0].identifier;
  private spikeTimestampsMs = new Float64Array([4200, 11850, 18900]);
  private syncOffsetsMs: Array<{ timestampMs: number; offsetMs: number }> = [];
  private pendingSyncPlan: SyncWindowPlan | null = null;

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
    this.durationMs = metaHint?.durationMs && metaHint.durationMs > 0 ? metaHint.durationMs : 24000;
    const frameCount = metaHint?.frameCount ?? Math.round((this.durationMs / 1000) * this.fps);
    const isO4 = /dji|o4/i.test(file.name);
    this.spikeTimestampsMs = isO4
      ? new Float64Array([this.durationMs * 0.18, this.durationMs * 0.49, this.durationMs * 0.78])
      : new Float64Array([this.durationMs * 0.32, this.durationMs * 0.71]);
    this.syncOffsetsMs = [];
    this.pendingSyncPlan = null;

    return {
      filename: file.name,
      sizeBytes: file.size,
      width: this.width,
      height: this.height,
      fps: this.fps,
      durationMs: this.durationMs,
      frameCount,
      codec: metaHint?.codec ?? 'avc1.640033',
      cameraModel: isO4 ? 'DJI O4 Air Unit Pro' : 'Action Camera (Simulated)',
      hasEmbeddedGyro: true,
      suspectedO4I469d: this.spikeTimestampsMs.length > 0,
      o4SpikesDetected: this.spikeTimestampsMs.length,
    };
  }

  async loadExternalGyroFile(_file: File): Promise<void> {
    this.spikeTimestampsMs = new Float64Array([]);
    this.syncOffsetsMs = [];
    this.pendingSyncPlan = null;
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
    this.params = { ...this.params, ...patch };
    return {
      params: { ...this.params },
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

  private buildSyntheticChart(): GyroChartData {
    const count = 600;
    const timestampsMs = new Float64Array(count);
    const rawX = new Float32Array(count);
    const rawY = new Float32Array(count);
    const rawZ = new Float32Array(count);
    const smoothX = new Float32Array(count);
    const smoothY = new Float32Array(count);
    const smoothZ = new Float32Array(count);

    const alpha = Math.max(0.05, 1.0 - this.params.smoothness * 0.92);
    let sx = 0, sy = 0, sz = 0;

    for (let i = 0; i < count; i++) {
      const ts = (i / (count - 1)) * this.durationMs;
      const t = ts / 1000;
      timestampsMs[i] = ts;

      let x = Math.sin(t * 1.4) * 18 + Math.sin(t * 7.3) * 6 + Math.cos(t * 19.1) * 2.5;
      let y = Math.cos(t * 0.9) * 24 + Math.sin(t * 5.1) * 7 + Math.sin(t * 14.7) * 3.0;
      let z = Math.sin(t * 0.6) * 32 + Math.cos(t * 3.8) * 5 + Math.sin(t * 11.2) * 2.0;

      // Simulate DJI O4 I469D single-axis impulse spike + exponential decay tail
      let spikeOffsetY = 0;
      for (let s = 0; s < this.spikeTimestampsMs.length; s++) {
        const dt = (ts - this.spikeTimestampsMs[s]) / 1000;
        if (dt >= 0 && dt < 0.08) {
          spikeOffsetY += 62 * Math.exp(-dt * 45);
        } else if (dt >= 0.08 && dt < 6.0) {
          spikeOffsetY -= 8.5 * Math.exp(-(dt - 0.08) / 2.4);
        }
      }

      rawX[i] = x;
      rawY[i] = y + spikeOffsetY;
      rawZ[i] = z;

      const cleanY = this.params.o4GyroScrubEnabled ? y : y + spikeOffsetY;
      sx = i === 0 ? x : sx + alpha * (x - sx);
      sy = i === 0 ? cleanY : sy + alpha * (cleanY - sy);
      sz = i === 0 ? z : sz + alpha * (z - sz);

      smoothX[i] = this.params.enabled ? sx : x;
      smoothY[i] = this.params.enabled ? sy : cleanY;
      smoothZ[i] = this.params.enabled ? sz : z;
    }

    return {
      timestampsMs,
      rawX,
      rawY,
      rawZ,
      smoothX,
      smoothY,
      smoothZ,
      spikeTimestampsMs: this.spikeTimestampsMs,
      syncOffsetsMs: this.syncOffsetsMs.map((entry) => ({ ...entry })),
    };
  }
}
