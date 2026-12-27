// SPDX-License-Identifier: GPL-3.0-or-later
import type { ExportCodec, ExportOptions } from '../contracts/types';

const FULL_HD_PIXELS = 1920 * 1080;
const UHD_PIXELS = 4096 * 2160;

type MuxerVideoCodec = 'avc' | 'hevc' | 'vp9' | 'av1';

interface HevcEncoderOptions {
  hevc?: { format: 'hevc' };
}

export interface ExportFormatSpec {
  id: ExportCodec;
  /** Exact upstream Gyroflow codec display name (used in UI and `.gyroflow` project JSON) */
  name: string;
  extension: string;
  maxSize: readonly [number, number] | null;
  supportsGpu: boolean;
  supportsAudio: boolean;
  hasBitrate: boolean;
  isSequence: boolean;
  browserEncodable: boolean;
  variants: ReadonlyArray<string>;
  defaultVariant: string;
}

export const EXPORT_FORMAT_SPECS: ReadonlyArray<ExportFormatSpec> = [
  {
    id: 'avc',
    name: 'H.264/AVC',
    extension: '.mp4',
    maxSize: [4096, 4096],
    supportsGpu: true,
    supportsAudio: true,
    hasBitrate: true,
    isSequence: false,
    browserEncodable: true,
    variants: ['High (8-bit)', 'Main (8-bit)', 'Baseline (8-bit)'],
    defaultVariant: 'High (8-bit)',
  },
  {
    id: 'hevc',
    name: 'H.265/HEVC',
    extension: '.mp4',
    maxSize: [8192, 8192],
    supportsGpu: true,
    supportsAudio: true,
    hasBitrate: true,
    isSequence: false,
    browserEncodable: true,
    variants: ['Main (8-bit)', 'Main 10 (10-bit)'],
    defaultVariant: 'Main (8-bit)',
  },
  {
    id: 'prores',
    name: 'ProRes',
    extension: '.mov',
    maxSize: [16384, 16384],
    supportsGpu: false,
    supportsAudio: true,
    hasBitrate: false,
    isSequence: false,
    browserEncodable: false,
    variants: ['Proxy', 'LT', 'Standard', 'HQ', '4444', '4444XQ'],
    defaultVariant: 'HQ',
  },
  {
    id: 'dnxhd',
    name: 'DNxHD',
    extension: '.mov',
    maxSize: [8192, 8192],
    supportsGpu: false,
    supportsAudio: true,
    hasBitrate: false,
    isSequence: false,
    browserEncodable: false,
    variants: ['DNxHR LB', 'DNxHR SQ', 'DNxHR HQ', 'DNxHR HQX', 'DNxHR 444'],
    defaultVariant: 'DNxHR HQ',
  },
  {
    id: 'cineform',
    name: 'CineForm',
    extension: '.mov',
    maxSize: [16384, 16384],
    supportsGpu: false,
    supportsAudio: true,
    hasBitrate: false,
    isSequence: false,
    browserEncodable: false,
    variants: [],
    defaultVariant: '',
  },
  {
    id: 'exr_sequence',
    name: 'EXR Sequence',
    extension: '_%05d.exr',
    maxSize: null,
    supportsGpu: false,
    supportsAudio: false,
    hasBitrate: false,
    isSequence: true,
    browserEncodable: true,
    variants: ['16-bit half-float'],
    defaultVariant: '16-bit half-float',
  },
  {
    id: 'png_sequence',
    name: 'PNG Sequence',
    extension: '_%05d.png',
    maxSize: null,
    supportsGpu: false,
    supportsAudio: false,
    hasBitrate: false,
    isSequence: true,
    browserEncodable: true,
    variants: ['8-bit', '16-bit'],
    defaultVariant: '8-bit',
  },
  {
    id: 'av1',
    name: 'AV1',
    extension: '.mp4',
    maxSize: [8192, 8192],
    supportsGpu: true,
    supportsAudio: true,
    hasBitrate: true,
    isSequence: false,
    browserEncodable: true,
    variants: ['Main (8-bit)', 'Main 10 (10-bit)'],
    defaultVariant: 'Main (8-bit)',
  },
  {
    id: 'vp9',
    name: 'VP9',
    extension: '.mp4',
    maxSize: [8192, 8192],
    supportsGpu: true,
    supportsAudio: true,
    hasBitrate: true,
    isSequence: false,
    browserEncodable: true,
    variants: ['Profile 0 (8-bit)', 'Profile 2 (10-bit)'],
    defaultVariant: 'Profile 0 (8-bit)',
  },
];

export function getExportFormatSpec(codec: ExportCodec): ExportFormatSpec {
  return EXPORT_FORMAT_SPECS.find((entry) => entry.id === codec) ?? EXPORT_FORMAT_SPECS[0];
}

export interface ParsedCustomEncoderOptions {
  codec?: string;
  bitrateMode?: VideoEncoderBitrateMode;
  latencyMode?: LatencyMode;
  scalabilityMode?: string;
  bitrateBps?: number;
}

/**
 * Parses recognized WebCodecs and FFmpeg-style flags from the user's Custom encoder options text.
 * Supports `key=value` pairs (e.g. `bitrateMode=constant latencyMode=realtime scalabilityMode=L1T1`)
 * and `-flag value` pairs (e.g. `-b:v 80M`, `-codec avc1.640034`).
 */
export function parseCustomEncoderOptions(raw: string | undefined): ParsedCustomEncoderOptions {
  const result: ParsedCustomEncoderOptions = {};
  if (!raw || !raw.trim()) return result;

  const tokens = raw.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i].replace(/^"|"$/g, '');
    let key = '';
    let value = '';
    const eqIdx = token.indexOf('=');
    if (eqIdx > 0) {
      key = token.slice(0, eqIdx).replace(/^-+/, '').toLowerCase();
      value = token.slice(eqIdx + 1).replace(/^"|"$/g, '');
    } else if (token.startsWith('-') && i + 1 < tokens.length) {
      key = token.replace(/^-+/, '').toLowerCase();
      value = tokens[i + 1].replace(/^"|"$/g, '');
      i += 1;
    } else {
      continue;
    }

    if (key === 'codec' || key === 'c:v') {
      if (value) result.codec = value;
    } else if (key === 'bitratemode' || key === 'bitrate_mode') {
      if (value === 'variable' || value === 'constant' || value === 'quantizer') {
        result.bitrateMode = value;
      }
    } else if (key === 'latencymode' || key === 'latency_mode') {
      if (value === 'quality' || value === 'realtime') {
        result.latencyMode = value;
      }
    } else if (key === 'scalabilitymode' || key === 'scalability_mode') {
      if (value) result.scalabilityMode = value;
    } else if (key === 'b:v' || key === 'bitrate') {
      const m = /^(\d+(?:\.\d+)?)([kmg]?)$/i.exec(value);
      if (m) {
        const num = Number(m[1]);
        const unit = m[2].toLowerCase();
        const mult = unit === 'g' ? 1e9 : unit === 'm' ? 1e6 : unit === 'k' ? 1e3 : 1;
        if (Number.isFinite(num) && num > 0) result.bitrateBps = Math.round(num * mult);
      }
    }
  }
  return result;
}

function normalizeFps(fps: number): number {
  return Number.isFinite(fps) && fps > 0 ? fps : 30;
}

/**
 * Builds a WebCodecs `VideoEncoderConfig` for the selected export codec.
 * Codec profile and level strings are selected from variant, resolution, and frame rate so browsers accept them.
 */
export function buildVideoEncoderConfig(options: ExportOptions, fps: number): VideoEncoderConfig {
  const safeFps = normalizeFps(fps);
  const width = Math.max(2, Math.round(Number.isFinite(options.width) ? options.width : 1920));
  const height = Math.max(2, Math.round(Number.isFinite(options.height) ? options.height : 1080));
  const pixels = width * height;
  const variant = (options.codecOptions ?? '').toLowerCase();
  const is10Bit = variant.includes('10-bit') || variant.includes('profile 2');

  let codec: string;
  if (options.codec === 'hevc') {
    // HEVC Main (profile 1, 8-bit) or Main 10 (profile 2, 10-bit).
    const profilePrefix = is10Bit ? 'hvc1.2.4' : 'hvc1.1.6';
    const level = pixels <= FULL_HD_PIXELS && safeFps <= 30 ? 'L123' : 'L153';
    codec = `${profilePrefix}.${level}.B0`;
  } else if (options.codec === 'av1') {
    const bitDepth = is10Bit ? '10' : '08';
    if (pixels <= FULL_HD_PIXELS) {
      codec = `av01.0.08M.${bitDepth}`; // Main@L4.0 — 1080p
    } else if (pixels <= UHD_PIXELS && safeFps <= 30) {
      codec = `av01.0.12M.${bitDepth}`; // Main@L5.0 — up to 4K30
    } else {
      codec = `av01.0.13M.${bitDepth}`; // Main@L5.1 — 4K60+
    }
  } else if (options.codec === 'vp9') {
    const profile = is10Bit ? '02' : '00';
    const bitDepth = is10Bit ? '10' : '08';
    const level = pixels <= FULL_HD_PIXELS ? '41' : '51';
    codec = `vp09.${profile}.${level}.${bitDepth}`;
  } else {
    // H.264/AVC: High (6400), Main (4d40), Baseline (42e0)
    const profileHex = variant.includes('baseline')
      ? '42e0'
      : variant.includes('main')
        ? '4d40'
        : '6400';
    if (pixels <= FULL_HD_PIXELS && safeFps <= 30) {
      codec = `avc1.${profileHex}28`; // L4.0 — 1080p30
    } else if (pixels <= FULL_HD_PIXELS && safeFps <= 60) {
      codec = `avc1.${profileHex}2a`; // L4.2 — 1080p60
    } else if (pixels <= UHD_PIXELS && safeFps <= 30) {
      codec = `avc1.${profileHex}33`; // L5.1 — 4K30
    } else {
      codec = `avc1.${profileHex}34`; // L5.2 — 4K60+
    }
  }

  const parsedCustom = parseCustomEncoderOptions(options.encoderOptions);
  const bitrateMbps = Number.isFinite(options.bitrateMbps) ? Math.max(0, options.bitrateMbps) : 0;

  const config: VideoEncoderConfig = {
    codec: parsedCustom.codec ?? codec,
    width,
    height,
    bitrate: parsedCustom.bitrateBps ?? Math.round(bitrateMbps * 1_000_000),
    framerate: safeFps,
    hardwareAcceleration: options.useGpu ? 'prefer-hardware' : 'prefer-software',
  };

  const bitrateMode = parsedCustom.bitrateMode ?? options.bitrateMode;
  if (bitrateMode) {
    config.bitrateMode = bitrateMode;
  }

  const latencyMode = parsedCustom.latencyMode ?? options.latencyMode;
  if (latencyMode) {
    config.latencyMode = latencyMode;
  }

  if (parsedCustom.scalabilityMode) {
    config.scalabilityMode = parsedCustom.scalabilityMode;
  }

  if (options.codec === 'avc' && !parsedCustom.codec) {
    config.avc = { format: 'avc' };
  } else if (options.codec === 'hevc' && !parsedCustom.codec) {
    // `hevc` is a valid WebCodecs registration member but is missing from some DOM lib typings.
    (config as VideoEncoderConfig & HevcEncoderOptions).hevc = { format: 'hevc' };
  }
  return config;
}

export interface EncoderProbeResult {
  gpu: boolean;
  cpu: boolean;
  supported: boolean;
  codecString?: string;
}

/**
 * Probes WebCodecs `VideoEncoder.isConfigSupported` for both hardware and software acceleration.
 */
export async function probeEncoderSupport(
  options: ExportOptions,
  fps: number
): Promise<EncoderProbeResult> {
  const spec = getExportFormatSpec(options.codec);
  if (!spec.browserEncodable) {
    return { gpu: false, cpu: false, supported: false };
  }
  if (spec.isSequence) {
    return { gpu: false, cpu: true, supported: true };
  }
  if (typeof VideoEncoder === 'undefined' || typeof VideoEncoder.isConfigSupported !== 'function') {
    return { gpu: false, cpu: false, supported: false };
  }

  const gpuCfg = buildVideoEncoderConfig({ ...options, useGpu: true }, fps);
  const cpuCfg = buildVideoEncoderConfig({ ...options, useGpu: false }, fps);

  const check = async (cfg: VideoEncoderConfig): Promise<boolean> => {
    try {
      const res = await VideoEncoder.isConfigSupported(cfg);
      return Boolean(res.supported);
    } catch {
      return false;
    }
  };

  const [gpu, cpu] = await Promise.all([check(gpuCfg), check(cpuCfg)]);
  return {
    gpu,
    cpu,
    supported: options.useGpu ? gpu || cpu : cpu || gpu,
    codecString: gpuCfg.codec,
  };
}

/**
 * Clamps a trim range in milliseconds into `[0, durationMs]` and guarantees `endMs >= startMs`.
 */
export function clampTrimRange(
  trimStartMs: number,
  trimEndMs: number,
  durationMs: number
): { startMs: number; endMs: number } {
  const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  if (duration === 0) return { startMs: 0, endMs: 0 };

  const clamp = (value: number) => Math.min(Math.max(value, 0), duration);
  const rawStart = Number.isNaN(trimStartMs) ? 0 : trimStartMs;
  const rawEnd = Number.isNaN(trimEndMs) ? duration : trimEndMs;

  const startMs = clamp(rawStart);
  let endMs = clamp(rawEnd);
  if (endMs < startMs) endMs = startMs;

  return { startMs, endMs };
}

/**
 * Computes export progress percentage, encoding speed and ETA from frame counts and elapsed time.
 */
export function computeExportEta(
  frame: number,
  totalFrames: number,
  elapsedMs: number
): { percent: number; fps: number; etaSeconds: number } {
  const total = Number.isFinite(totalFrames) && totalFrames > 0 ? totalFrames : 0;
  const current = Number.isFinite(frame) && frame > 0 ? Math.min(frame, total) : 0;
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;

  if (total === 0) {
    return { percent: 0, fps: 0, etaSeconds: 0 };
  }

  const percent = Math.min(100, Math.max(0, (current / total) * 100));
  if (elapsed === 0 || current === 0) {
    return { percent, fps: 0, etaSeconds: 0 };
  }

  const fps = current / (elapsed / 1000);
  const remainingFrames = Math.max(0, total - current);
  const etaSeconds = remainingFrames > 0 ? remainingFrames / fps : 0;
  return { percent, fps, etaSeconds };
}

/**
 * Maps an export codec to the matching `mp4-muxer` video codec identifier.
 */
export function getMuxerVideoCodec(codec: ExportCodec): MuxerVideoCodec {
  switch (codec) {
    case 'hevc':
      return 'hevc';
    case 'av1':
      return 'av1';
    case 'vp9':
      return 'vp9';
    case 'avc':
    case 'prores':
    case 'dnxhd':
    case 'cineform':
    case 'exr_sequence':
    case 'png_sequence':
    default:
      return 'avc';
  }
}
