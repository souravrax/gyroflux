// SPDX-License-Identifier: GPL-3.0-or-later
import { packKernelParams } from '../contracts/mockEngine';
import { DistortionModelId, KERNEL_PARAMS_BYTE_SIZE } from '../contracts/types';
import previewShaderCode from './undistort_preview.wgsl?raw';
import tex2dShaderCode from './undistort_tex2d.wgsl?raw';

/**
 * Canonical byte offsets of every `KernelParams` member in the 416-byte uniform buffer,
 * shared by `src/core/gpu/wgpu_undistort.wgsl`, `packKernelParams`, and the browser shaders.
 */
export const KERNEL_PARAM_OFFSETS = {
  width: 0,
  height: 4,
  stride: 8,
  output_width: 12,
  output_height: 16,
  output_stride: 20,
  matrix_count: 24,
  interpolation: 28,
  background_mode: 32,
  flags: 36,
  bytes_per_pixel: 40,
  pix_element_count: 44,
  background: 48,
  f: 64,
  c: 72,
  k1: 80,
  k2: 96,
  k3: 112,
  k4: 128,
  k5: 144,
  k6: 160,
  fov: 176,
  field_limit: 180,
  lens_correction_amount: 184,
  input_vertical_stretch: 188,
  input_horizontal_stretch: 192,
  background_margin: 196,
  background_margin_feather: 200,
  canvas_scale: 204,
  input_rotation: 208,
  output_rotation: 212,
  translation2d: 216,
  translation3d: 224,
  source_rect: 240,
  output_rect: 256,
  digital_lens_params: 272,
  safe_area_rect: 336,
  max_pixel_value: 352,
  distortion_model: 356,
  digital_lens: 360,
  pixel_value_limit: 364,
  light_refraction_coefficient: 368,
  plane_index: 372,
  output_projection: 376,
  reserved2: 380,
  ewa_coeffs_p: 384,
  ewa_coeffs_q: 400,
} as const;

export const OVERLAY_PARAM_OFFSETS = {
  split_ratio: 0,
  bypass: 4,
  show_safe_area: 8,
  padding: 12,
} as const;

export const KERNEL_PARAMS_EXPECTED_BYTE_SIZE = 416;

export interface StructLayout {
  size: number;
  offsets: Record<string, number>;
}

export interface KernelLayoutVerification {
  ok: boolean;
  errors: string[];
  byteSize: number;
  offsets: Record<string, number>;
}

export interface WebGpuSelfTestResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

interface WgslField {
  name: string;
  type: string;
}

function parseStructFields(wgsl: string, structName: string): WgslField[] {
  const structRe = new RegExp(`struct\\s+${structName}\\s*\\{([\\s\\S]*?)\\}`);
  const match = structRe.exec(wgsl);
  if (!match) return [];

  const fields: WgslField[] = [];
  for (const rawLine of match[1].split('\n')) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    const withoutComma = line.replace(/,$/, '').trim();
    const colon = withoutComma.indexOf(':');
    if (colon <= 0) continue;
    const name = withoutComma.slice(0, colon).trim();
    const type = withoutComma.slice(colon + 1).trim();
    if (!name || !type) continue;
    fields.push({ name, type });
  }
  return fields;
}

function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

function typeLayout(type: string): { size: number; align: number } {
  const normalized = type.replace(/\s+/g, '');
  const arrayMatch = /^array<(.+),(\d+)>$/.exec(normalized);
  if (arrayMatch) {
    const element = typeLayout(arrayMatch[1]);
    const count = Number(arrayMatch[2]);
    const stride = alignUp(element.size, element.align);
    return { align: element.align, size: stride * count };
  }
  switch (normalized) {
    case 'f32':
    case 'i32':
    case 'u32':
      return { size: 4, align: 4 };
    case 'vec2<f32>':
    case 'vec2<i32>':
    case 'vec2<u32>':
      return { size: 8, align: 8 };
    case 'vec3<f32>':
    case 'vec3<i32>':
    case 'vec3<u32>':
      return { size: 12, align: 16 };
    case 'vec4<f32>':
    case 'vec4<i32>':
    case 'vec4<u32>':
      return { size: 16, align: 16 };
    default:
      throw new Error(`Unsupported WGSL type in layout verification: ${type}`);
  }
}

function computeStructLayout(wgsl: string, structName: string): StructLayout {
  const fields = parseStructFields(wgsl, structName);
  const offsets: Record<string, number> = {};
  let cursor = 0;
  let maxMemberAlign = 1;
  for (const field of fields) {
    const { size, align } = typeLayout(field.type);
    maxMemberAlign = Math.max(maxMemberAlign, align);
    cursor = alignUp(cursor, align);
    offsets[field.name] = cursor;
    cursor += size;
  }
  // Uniform-address-space structs are aligned to a multiple of 16 bytes.
  const structAlign = alignUp(Math.max(16, maxMemberAlign), 16);
  return { size: fields.length === 0 ? 0 : alignUp(cursor, structAlign), offsets };
}

/** Computes the WGSL uniform layout of `struct KernelParams` from a shader source. */
export function computeKernelParamsLayout(wgsl: string): StructLayout {
  return computeStructLayout(wgsl, 'KernelParams');
}

/** Computes the WGSL uniform layout of `struct OverlayParams` from a shader source. */
export function computeOverlayParamsLayout(wgsl: string): StructLayout {
  return computeStructLayout(wgsl, 'OverlayParams');
}

function approxEqual(a: number, b: number): boolean {
  const scale = Math.max(1, Math.abs(b));
  return Math.abs(a - b) <= 1e-6 * scale;
}

/**
 * Validates the 416-byte `KernelParams` layout end to end:
 *  - both WGSL shaders declare the exact field order/types and offsets,
 *  - `packKernelParams` writes every critical field at the WGSL offset,
 *  - the total uniform size is 416 bytes.
 */
export function verifyKernelParamsLayout(): KernelLayoutVerification {
  const errors: string[] = [];

  if (KERNEL_PARAMS_BYTE_SIZE !== KERNEL_PARAMS_EXPECTED_BYTE_SIZE) {
    errors.push(
      `KERNEL_PARAMS_BYTE_SIZE is ${KERNEL_PARAMS_BYTE_SIZE}, expected ${KERNEL_PARAMS_EXPECTED_BYTE_SIZE}.`
    );
  }

  const sources: Array<[string, string]> = [
    ['preview', previewShaderCode],
    ['tex2d', tex2dShaderCode],
  ];

  const layouts = new Map<string, StructLayout>();
  for (const [label, source] of sources) {
    const layout = computeKernelParamsLayout(source);
    layouts.set(label, layout);

    if (layout.size !== KERNEL_PARAMS_EXPECTED_BYTE_SIZE) {
      errors.push(`${label} WGSL KernelParams size is ${layout.size}, expected ${KERNEL_PARAMS_EXPECTED_BYTE_SIZE}.`);
    }
    for (const [field, expected] of Object.entries(KERNEL_PARAM_OFFSETS)) {
      const actual = layout.offsets[field];
      if (actual === undefined) {
        errors.push(`${label} WGSL KernelParams is missing field '${field}'.`);
      } else if (actual !== expected) {
        errors.push(`${label} WGSL KernelParams.${field} is at offset ${actual}, expected ${expected}.`);
      }
    }
    const actualFieldCount = Object.keys(layout.offsets).length;
    const expectedFieldCount = Object.keys(KERNEL_PARAM_OFFSETS).length;
    if (actualFieldCount !== expectedFieldCount) {
      errors.push(`${label} WGSL KernelParams has ${actualFieldCount} fields, expected ${expectedFieldCount}.`);
    }

    const overlayLayout = computeOverlayParamsLayout(source);
    if (overlayLayout.size !== 16) {
      errors.push(`${label} WGSL OverlayParams size is ${overlayLayout.size}, expected 16.`);
    }
    for (const [field, expected] of Object.entries(OVERLAY_PARAM_OFFSETS)) {
      const actual = overlayLayout.offsets[field];
      if (actual !== expected) {
        errors.push(`${label} WGSL OverlayParams.${field} is at offset ${actual}, expected ${expected}.`);
      }
    }
  }

  const offsets: Record<string, number> = { ...KERNEL_PARAM_OFFSETS };
  const previewLayout = layouts.get('preview');
  const packedOpts = {
    width: 1920,
    height: 1080,
    outputWidth: 1280,
    outputHeight: 720,
    matrixCount: 9,
    fov: 1.25,
    lensCorrectionAmount: 0.75,
    backgroundMode: 'mirror' as const,
    distortionModel: DistortionModelId.Poly5,
    k: [0.11, -0.22, 0.33, -0.44, 0.55, -0.66],
    fx: 1001.5,
    fy: 1002.5,
    cx: 959.5,
    cy: 539.5,
  };
  const packed = packKernelParams(packedOpts);
  const byteSize = packed.byteLength;
  if (byteSize !== KERNEL_PARAMS_EXPECTED_BYTE_SIZE) {
    errors.push(`packKernelParams returned ${byteSize} bytes, expected ${KERNEL_PARAMS_EXPECTED_BYTE_SIZE}.`);
  }

  const dv = new DataView(packed);
  const resolveOffset = (field: string): number | undefined => {
    const fromShader = previewLayout?.offsets[field];
    return fromShader !== undefined ? fromShader : offsets[field];
  };

  const checkI32 = (field: string, expected: number, component = 0): void => {
    const base = resolveOffset(field);
    if (base === undefined) return;
    const at = base + component * 4;
    if (at + 4 > packed.byteLength) {
      errors.push(`packKernelParams: field '${field}' (offset ${at}) falls outside the buffer.`);
      return;
    }
    const actual = dv.getInt32(at, true);
    if (actual !== expected) {
      errors.push(`packKernelParams: ${field}[${component}] at offset ${at} is ${actual}, expected ${expected}.`);
    }
  };

  const checkF32 = (field: string, expected: number, component = 0): void => {
    const base = resolveOffset(field);
    if (base === undefined) return;
    const at = base + component * 4;
    if (at + 4 > packed.byteLength) {
      errors.push(`packKernelParams: field '${field}' (offset ${at}) falls outside the buffer.`);
      return;
    }
    const actual = dv.getFloat32(at, true);
    if (!approxEqual(actual, expected)) {
      errors.push(`packKernelParams: ${field}[${component}] at offset ${at} is ${actual}, expected ${expected}.`);
    }
  };

  checkI32('width', packedOpts.width);
  checkI32('height', packedOpts.height);
  checkI32('output_width', packedOpts.outputWidth);
  checkI32('output_height', packedOpts.outputHeight);
  checkI32('matrix_count', packedOpts.matrixCount);
  checkI32('interpolation', 2);
  checkI32('background_mode', 2); // 'mirror'
  checkI32('flags', 0);

  checkF32('background', 0.03, 0);
  checkF32('background', 0.03, 1);
  checkF32('background', 0.04, 2);
  checkF32('background', 1.0, 3);
  checkF32('f', packedOpts.fx, 0);
  checkF32('f', packedOpts.fy, 1);
  checkF32('c', packedOpts.cx, 0);
  checkF32('c', packedOpts.cy, 1);
  for (let i = 0; i < 4; i++) checkF32('k1', packedOpts.k[i], i);
  checkF32('k2', packedOpts.k[4], 0);
  checkF32('k2', packedOpts.k[5], 1);
  checkF32('fov', packedOpts.fov);
  checkF32('field_limit', 0);
  checkF32('lens_correction_amount', packedOpts.lensCorrectionAmount);
  checkI32('source_rect', 0, 0);
  checkI32('source_rect', 0, 1);
  checkI32('source_rect', packedOpts.width, 2);
  checkI32('source_rect', packedOpts.height, 3);
  checkI32('output_rect', 0, 0);
  checkI32('output_rect', 0, 1);
  checkI32('output_rect', packedOpts.outputWidth, 2);
  checkI32('output_rect', packedOpts.outputHeight, 3);
  checkF32('safe_area_rect', packedOpts.outputWidth * 0.05, 0);
  checkF32('safe_area_rect', packedOpts.outputHeight * 0.05, 1);
  checkF32('safe_area_rect', packedOpts.outputWidth * 0.95, 2);
  checkF32('safe_area_rect', packedOpts.outputHeight * 0.95, 3);
  checkI32('distortion_model', packedOpts.distortionModel);
  for (let i = 0; i < 4; i++) checkF32('ewa_coeffs_q', 0, i);

  return {
    ok: errors.length === 0,
    errors,
    byteSize,
    offsets,
  };
}

/**
 * Creates a shader module and waits for `getCompilationInfo()`. Logs warnings and throws with
 * full line/column details when the shader reports any `error` messages.
 */
export async function compileShaderModule(
  device: GPUDevice,
  label: string,
  code: string
): Promise<GPUShaderModule> {
  const module = device.createShaderModule({ label, code });
  const info = await module.getCompilationInfo();
  const errors: string[] = [];

  for (const message of info.messages) {
    const where = `${label} ${message.lineNum}:${message.linePos}`;
    if (message.type === 'error') {
      errors.push(`${where} ${message.message}`);
    } else if (message.type === 'warning') {
      console.warn(`[WebGPU] Shader warning in ${where}: ${message.message}`);
    }
  }

  if (errors.length > 0) {
    const details = errors.map((entry) => `  ${entry}`).join('\n');
    console.error(`[WebGPU] Shader compilation failed for ${label}:\n${details}`);
    throw new Error(`${label} WGSL shader compilation failed with ${errors.length} error(s):\n${details}`);
  }

  return module;
}

/**
 * Compiles both WGSL shaders (preview external-texture pipeline and tex2d export pipeline) on
 * the given device and asserts zero `error` messages from `getCompilationInfo()`.
 */
export async function runWebGpuSelfTest(device: GPUDevice): Promise<WebGpuSelfTestResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const shaders: Array<[string, string]> = [
    ['preview', previewShaderCode],
    ['tex2d', tex2dShaderCode],
  ];

  for (const [label, code] of shaders) {
    const module = device.createShaderModule({ label: `gyroflux-selftest-${label}`, code });
    const info = await module.getCompilationInfo();
    for (const message of info.messages) {
      const entry = `${label} ${message.lineNum}:${message.linePos} ${message.message}`;
      if (message.type === 'error') {
        errors.push(entry);
      } else if (message.type === 'warning') {
        warnings.push(entry);
      }
    }
  }

  if (errors.length > 0) {
    const details = errors.map((entry) => `  ${entry}`).join('\n');
    throw new Error(`WebGPU shader self-test failed with ${errors.length} error(s):\n${details}`);
  }

  return { ok: true, errors, warnings };
}
