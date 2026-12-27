// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  DistortionModelId,
  KERNEL_PARAMS_BYTE_SIZE,
  MATRIX_STRIDE_FLOATS,
  type FrameUniformPacket,
} from '../contracts/types';
import { packKernelParams } from '../contracts/mockEngine';
import { WebGpuStabilizer } from './stabilizer';
import { checkWebGpuSupport } from './support';
import {
  KERNEL_PARAM_OFFSETS,
  OVERLAY_PARAM_OFFSETS,
  computeKernelParamsLayout,
  computeOverlayParamsLayout,
  runWebGpuSelfTest,
  verifyKernelParamsLayout,
} from './selftest';
import previewShader from './undistort_preview.wgsl?raw';
import tex2dShader from './undistort_tex2d.wgsl?raw';
import undistortShader from './undistort.wgsl?raw';

const SPDX_HEADER = '// SPDX-License-Identifier: GPL-3.0-or-later';

const SHADERS: Array<[string, string]> = [
  ['undistort_preview.wgsl', previewShader],
  ['undistort_tex2d.wgsl', tex2dShader],
  ['undistort.wgsl', undistortShader],
];

describe('KernelParams contract', () => {
  it('has the locked 416-byte uniform size and 16-float matrix stride', () => {
    expect(KERNEL_PARAMS_BYTE_SIZE).toBe(416);
    expect(MATRIX_STRIDE_FLOATS).toBe(16);
  });

  it('packs every critical field at its exact byte offset', () => {
    const k = [0.11, -0.22, 0.33, -0.44, 0.55, -0.66];
    const opts = {
      width: 1920,
      height: 1080,
      outputWidth: 1280,
      outputHeight: 720,
      matrixCount: 7,
      fov: 1.25,
      lensCorrectionAmount: 0.8,
      backgroundMode: 'mirror' as const,
      distortionModel: DistortionModelId.Poly5,
      k,
      fx: 1001.5,
      fy: 1002.5,
      cx: 959.5,
      cy: 539.5,
    };
    const buffer = packKernelParams(opts);
    expect(buffer).toBeInstanceOf(ArrayBuffer);
    expect(buffer.byteLength).toBe(416);

    const dv = new DataView(buffer);
    const g = KERNEL_PARAM_OFFSETS;

    // Header fields (i32)
    expect(dv.getInt32(g.width, true)).toBe(1920);
    expect(dv.getInt32(g.height, true)).toBe(1080);
    expect(dv.getInt32(g.output_width, true)).toBe(1280);
    expect(dv.getInt32(g.output_height, true)).toBe(720);
    expect(dv.getInt32(g.matrix_count, true)).toBe(7);
    expect(dv.getInt32(g.background_mode, true)).toBe(2); // mirror
    // background vec4<f32>
    expect(dv.getFloat32(g.background + 0, true)).toBeCloseTo(0.03, 6);
    expect(dv.getFloat32(g.background + 4, true)).toBeCloseTo(0.03, 6);
    expect(dv.getFloat32(g.background + 8, true)).toBeCloseTo(0.04, 6);
    expect(dv.getFloat32(g.background + 12, true)).toBeCloseTo(1.0, 6);
    // f, c
    expect(dv.getFloat32(g.f, true)).toBeCloseTo(1001.5, 4);
    expect(dv.getFloat32(g.f + 4, true)).toBeCloseTo(1002.5, 4);
    expect(dv.getFloat32(g.c, true)).toBeCloseTo(959.5, 4);
    expect(dv.getFloat32(g.c + 4, true)).toBeCloseTo(539.5, 4);
    // k1, k2
    for (let i = 0; i < 4; i++) {
      expect(dv.getFloat32(g.k1 + i * 4, true)).toBeCloseTo(k[i], 5);
    }
    expect(dv.getFloat32(g.k2, true)).toBeCloseTo(k[4], 5);
    expect(dv.getFloat32(g.k2 + 4, true)).toBeCloseTo(k[5], 5);
    // fov, lens_correction_amount
    expect(dv.getFloat32(g.fov, true)).toBeCloseTo(1.25, 6);
    expect(dv.getFloat32(g.lens_correction_amount, true)).toBeCloseTo(0.8, 6);
    // source_rect / output_rect vec4<i32>
    expect(dv.getInt32(g.source_rect, true)).toBe(0);
    expect(dv.getInt32(g.source_rect + 4, true)).toBe(0);
    expect(dv.getInt32(g.source_rect + 8, true)).toBe(1920);
    expect(dv.getInt32(g.source_rect + 12, true)).toBe(1080);
    expect(dv.getInt32(g.output_rect, true)).toBe(0);
    expect(dv.getInt32(g.output_rect + 4, true)).toBe(0);
    expect(dv.getInt32(g.output_rect + 8, true)).toBe(1280);
    expect(dv.getInt32(g.output_rect + 12, true)).toBe(720);
    // safe_area_rect vec4<f32> (5% margin)
    expect(dv.getFloat32(g.safe_area_rect + 0, true)).toBeCloseTo(64, 4);
    expect(dv.getFloat32(g.safe_area_rect + 4, true)).toBeCloseTo(36, 4);
    expect(dv.getFloat32(g.safe_area_rect + 8, true)).toBeCloseTo(1216, 4);
    expect(dv.getFloat32(g.safe_area_rect + 12, true)).toBeCloseTo(684, 4);
    // distortion_model (i32) and ewa_coeffs_q trailing vec4<f32>
    expect(dv.getInt32(g.distortion_model, true)).toBe(DistortionModelId.Poly5);
    for (let i = 0; i < 4; i++) {
      expect(dv.getFloat32(g.ewa_coeffs_q + i * 4, true)).toBe(0);
    }
    expect(g.ewa_coeffs_q + 16).toBeLessThanOrEqual(buffer.byteLength);
    expect(g.ewa_coeffs_q + 16).toBe(416);
  });

  it('verifies the shader struct layout against packKernelParams', () => {
    const verdict = verifyKernelParamsLayout();
    expect(verdict.errors).toEqual([]);
    expect(verdict.ok).toBe(true);
    expect(verdict.byteSize).toBe(416);
    expect(verdict.offsets).toEqual({ ...KERNEL_PARAM_OFFSETS });
  });

  it('accepts every distortion model id through the packer', () => {
    for (const model of [
      DistortionModelId.None,
      DistortionModelId.OpenCVFisheye,
      DistortionModelId.OpenCVStandard,
      DistortionModelId.Poly3,
      DistortionModelId.Poly5,
      DistortionModelId.PtLens,
      DistortionModelId.Insta360,
      DistortionModelId.GoPro,
    ]) {
      const buffer = packKernelParams({
        width: 640,
        height: 360,
        outputWidth: 640,
        outputHeight: 360,
        matrixCount: 1,
        fov: 1,
        lensCorrectionAmount: 1,
        backgroundMode: 'solid',
        distortionModel: model,
        k: [0, 0, 0, 0],
      });
      expect(buffer.byteLength).toBe(416);
      expect(new DataView(buffer).getInt32(KERNEL_PARAM_OFFSETS.distortion_model, true)).toBe(model);
    }
  });
});

describe('WGSL shader sources', () => {
  it('starts with the GPL-3.0-or-later SPDX header', () => {
    for (const [name, source] of SHADERS) {
      expect(source.startsWith(SPDX_HEADER), `${name} missing SPDX header`).toBe(true);
    }
  });

  it('declares the exact KernelParams layout (416 bytes) in every shader', () => {
    for (const [name, source] of SHADERS) {
      const layout = computeKernelParamsLayout(source);
      expect(layout.size, name).toBe(416);
      expect(layout.offsets, name).toEqual({ ...KERNEL_PARAM_OFFSETS });
    }
  });

  it('declares the exact 16-byte OverlayParams layout', () => {
    for (const [name, source] of SHADERS) {
      const layout = computeOverlayParamsLayout(source);
      expect(layout.size, name).toBe(16);
      expect(layout.offsets, name).toEqual({ ...OVERLAY_PARAM_OFFSETS });
    }
  });

  it('uses standard bindings without legacy @fragment var qualifiers', () => {
    for (const [name, source] of SHADERS) {
      expect(source, name).not.toMatch(/@fragment\s+var\b/);
      expect(source, name).not.toMatch(/@fragment\s+@\w+(?:\([^)]*\))?\s+var\b/);
      expect(source, name).toContain('@group(0) @binding(0) var<uniform> params: KernelParams;');
      expect(source, name).toContain('@group(0) @binding(1) var<storage, read> matrices: array<f32>;');
      expect(source, name).toContain('@group(0) @binding(2) var<uniform> overlay: OverlayParams;');
      expect(source, name).toContain('@group(0) @binding(4) var input_sampler: sampler;');
      expect(source, name).toContain('@group(0) @binding(3) var input_tex:');
    }
  });

  it('binds texture_external in the preview shader and texture_2d in the export shader', () => {
    for (const [name, source] of [SHADERS[0], SHADERS[2]] as Array<[string, string]>) {
      expect(source, name).toContain('texture_external');
      expect(source, name).toContain('@group(0) @binding(3) var input_tex: texture_external;');
      expect(source, name).toContain('textureSampleBaseClampToEdge(input_tex, input_sampler');
    }
    expect(tex2dShader).toContain('@group(0) @binding(3) var input_tex: texture_2d<f32>;');
    expect(tex2dShader).toContain('textureSampleLevel(input_tex, input_sampler, uv_norm, 0.0)');
    expect(tex2dShader).not.toContain('texture_external');
    expect(tex2dShader).toContain('sample_source_bicubic');
    expect(tex2dShader).toContain('catmull_rom_weight');
  });

  it('defines fullscreen vertex and fragment entry points', () => {
    for (const [name, source] of SHADERS) {
      expect(source, name).toMatch(/@vertex\s+fn vs_main\s*\(/);
      expect(source, name).toMatch(/@fragment\s+fn fs_main\s*\(/);
      expect(source, name).toContain('@location(0) vec4<f32>');
      expect(source, name).not.toContain('TODO');
    }
  });

  it('implements all required distortion models, projections and overlay paths', () => {
    for (const [name, source] of SHADERS) {
      expect(source, name).toContain('fn fisheye_distort_point');
      expect(source, name).toContain('fn fisheye_undistort_point');
      expect(source, name).toContain('fn standard_distort_point');
      expect(source, name).toContain('fn standard_undistort_point');
      expect(source, name).toContain('fn poly3_distort_point');
      expect(source, name).toContain('fn poly3_undistort_point');
      expect(source, name).toContain('fn poly5_distort_point');
      expect(source, name).toContain('fn poly5_undistort_point');
      expect(source, name).toContain('fn ptlens_distort_point');
      expect(source, name).toContain('fn ptlens_undistort_point');
      expect(source, name).toContain('fn insta360_distort_point');
      expect(source, name).toContain('fn insta360_undistort_point');
      expect(source, name).toContain('fn gopro_distort_point');
      expect(source, name).toContain('fn gopro_undistort_point');
      expect(source, name).toContain('params.distortion_model');
      expect(source, name).toContain('fn ray_unproject');
      expect(source, name).toContain('fn ray_radius');
      expect(source, name).toContain('fn ray_theta');
      expect(source, name).toContain('fn rotate_and_distort');
      expect(source, name).toContain('fn blend_residual');
      expect(source, name).toContain('fn polish_blend');
      expect(source, name).toContain('params.translation3d');
      expect(source, name).toContain('params.output_projection');
      expect(source, name).toContain('params.lens_correction_amount');
      expect(source, name).toContain('params.background_mode');
      expect(source, name).toContain('overlay.split_ratio');
      expect(source, name).toContain('overlay.bypass');
      expect(source, name).toContain('overlay.show_safe_area');
      expect(source, name).toContain('fn apply_safe_area');
    }
  });

  it('keeps undistort.wgsl in sync with the preview pipeline shader', () => {
    expect(undistortShader).toBe(previewShader);
  });
});

describe('support and stabilizer lifecycle', () => {
  it('checkWebGpuSupport never throws and reports capabilities', async () => {
    const report = await checkWebGpuSupport();
    expect(typeof report.supported).toBe('boolean');
    expect(typeof report.hasAdapter).toBe('boolean');
    expect(typeof report.supportsExternalTexture).toBe('boolean');
    expect(typeof report.supportsWebCodecs).toBe('boolean');
    expect(typeof report.supportsFileSystemAccess).toBe('boolean');
    expect(report.adapterName === null || typeof report.adapterName === 'string').toBe(true);
    const hasGpu = typeof navigator !== 'undefined' && 'gpu' in navigator && Boolean(navigator.gpu);
    if (!hasGpu) {
      expect(report.supported).toBe(false);
      expect(report.hasAdapter).toBe(false);
      expect(report.reason).toBeTruthy();
    }
  });

  it('exposes the self-test function', () => {
    expect(typeof runWebGpuSelfTest).toBe('function');
  });

  it('is inert before init and disposes cleanly and idempotently', () => {
    const stabilizer = new WebGpuStabilizer();
    expect(stabilizer.isInitialized).toBe(false);
    expect(stabilizer.supportReport.supported).toBe(false);
    expect(() => stabilizer.resize(0, -5)).not.toThrow();

    const fakeSource = { videoWidth: 1920, videoHeight: 1080 } as unknown as HTMLVideoElement;
    const uniforms: FrameUniformPacket = {
      kernelParamsBuffer: new ArrayBuffer(KERNEL_PARAMS_BYTE_SIZE),
      matrices: new Float32Array(MATRIX_STRIDE_FLOATS),
      matrixCount: 1,
    };
    expect(() =>
      stabilizer.renderPreviewFrame(fakeSource, uniforms, {
        splitRatio: null,
        showSafeArea: false,
        bypass: false,
      })
    ).toThrow(/not initialized/i);

    expect(() => stabilizer.dispose()).not.toThrow();
    expect(() => stabilizer.dispose()).not.toThrow();
    expect(stabilizer.isInitialized).toBe(false);
  });
});
