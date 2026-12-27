// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { DEFAULT_EXPORT_OPTIONS, type ExportOptions } from '../contracts/types';
import {
  buildVideoEncoderConfig,
  clampTrimRange,
  computeExportEta,
  getExportFormatSpec,
  getMuxerVideoCodec,
  parseCustomEncoderOptions,
} from './codecConfig';
import { encodeRgbaToExr, float32ToFloat16 } from './exrEncoder';

function exportOptions(patch: Partial<ExportOptions> = {}): ExportOptions {
  return {
    ...DEFAULT_EXPORT_OPTIONS,
    codec: 'avc',
    codecOptions: 'High (8-bit)',
    width: 1920,
    height: 1080,
    bitrateMbps: 20,
    ...patch,
  };
}

describe('buildVideoEncoderConfig', () => {
  it('selects High@L4.0 for 1080p30 AVC', () => {
    const config = buildVideoEncoderConfig(exportOptions(), 30);
    expect(config.codec).toBe('avc1.640028');
    expect(config.width).toBe(1920);
    expect(config.height).toBe(1080);
    expect(config.framerate).toBe(30);
    expect(config.hardwareAcceleration).toBe('prefer-hardware');
    expect(config.avc).toEqual({ format: 'avc' });
  });

  it('selects High@L4.2 for 1080p60 AVC', () => {
    const config = buildVideoEncoderConfig(exportOptions(), 60);
    expect(config.codec).toBe('avc1.64002a');
    expect(config.avc).toEqual({ format: 'avc' });
  });

  it('selects High@L5.1 for 4K30 AVC', () => {
    const config = buildVideoEncoderConfig(exportOptions({ width: 3840, height: 2160 }), 30);
    expect(config.codec).toBe('avc1.640033');
  });

  it('selects High@L5.2 for 4K60 and above AVC', () => {
    expect(buildVideoEncoderConfig(exportOptions({ width: 3840, height: 2160 }), 60).codec).toBe(
      'avc1.640034'
    );
    expect(buildVideoEncoderConfig(exportOptions({ width: 3840, height: 2160 }), 120).codec).toBe(
      'avc1.640034'
    );
  });

  it('treats 720p30 as the 1080p30 tier', () => {
    expect(buildVideoEncoderConfig(exportOptions({ width: 1280, height: 720 }), 30).codec).toBe(
      'avc1.640028'
    );
    expect(buildVideoEncoderConfig(exportOptions({ width: 1280, height: 720 }), 60).codec).toBe(
      'avc1.64002a'
    );
  });

  it('selects HEVC Main level strings and omits the avc option', () => {
    const hd = buildVideoEncoderConfig(exportOptions({ codec: 'hevc', bitrateMbps: 12.5 }), 30);
    expect(hd.codec).toBe('hvc1.1.6.L123.B0');
    expect(hd.bitrate).toBe(12_500_000);
    expect(hd.avc).toBeUndefined();
    expect(hd).not.toHaveProperty('avc');
    expect(hd.hardwareAcceleration).toBe('prefer-hardware');

    const uhd = buildVideoEncoderConfig(
      exportOptions({ codec: 'hevc', width: 3840, height: 2160, bitrateMbps: 60 }),
      60
    );
    expect(uhd.codec).toBe('hvc1.1.6.L153.B0');
    expect(uhd.bitrate).toBe(60_000_000);
    expect(uhd).not.toHaveProperty('avc');
  });

  it('rounds bitrate and falls back to 30 fps for invalid frame rates', () => {
    const config = buildVideoEncoderConfig(exportOptions({ bitrateMbps: 18.3456 }), Number.NaN);
    expect(config.bitrate).toBe(18_345_600);
    expect(config.framerate).toBe(30);
    expect(config.codec).toBe('avc1.640028');
  });

  it('selects AV1 Main level strings by resolution and frame rate', () => {
    const hd = buildVideoEncoderConfig(exportOptions({ codec: 'av1' }), 60);
    expect(hd.codec).toBe('av01.0.08M.08');
    expect(hd.avc).toBeUndefined();
    expect(hd).not.toHaveProperty('hevc');
    expect(hd.hardwareAcceleration).toBe('prefer-hardware');

    const uhd30 = buildVideoEncoderConfig(
      exportOptions({ codec: 'av1', width: 3840, height: 2160 }),
      30
    );
    expect(uhd30.codec).toBe('av01.0.12M.08');

    const uhd60 = buildVideoEncoderConfig(
      exportOptions({ codec: 'av1', width: 3840, height: 2160 }),
      60
    );
    expect(uhd60.codec).toBe('av01.0.13M.08');
    expect(uhd60).not.toHaveProperty('avc');
  });

  it('selects VP9 level strings by resolution', () => {
    const hd = buildVideoEncoderConfig(exportOptions({ codec: 'vp9' }), 30);
    expect(hd.codec).toBe('vp09.00.41.08');
    expect(hd).not.toHaveProperty('avc');
    expect(hd).not.toHaveProperty('hevc');

    const uhd = buildVideoEncoderConfig(
      exportOptions({ codec: 'vp9', width: 3840, height: 2160 }),
      60
    );
    expect(uhd.codec).toBe('vp09.00.51.08');
  });

  it('sets HEVC format metadata and prefers software encoding when GPU is disabled', () => {
    const hevc = buildVideoEncoderConfig(exportOptions({ codec: 'hevc' }), 30);
    expect((hevc as VideoEncoderConfig & { hevc?: { format: string } }).hevc).toEqual({
      format: 'hevc',
    });
    expect(hevc).not.toHaveProperty('avc');

    const software = buildVideoEncoderConfig(exportOptions({ codec: 'av1', useGpu: false }), 30);
    expect(software.hardwareAcceleration).toBe('prefer-software');

    const softwareAvc = buildVideoEncoderConfig(exportOptions({ codec: 'avc', useGpu: false }), 30);
    expect(softwareAvc.hardwareAcceleration).toBe('prefer-software');
  });
});

describe('clampTrimRange', () => {
  it('keeps an in-range trim unchanged', () => {
    expect(clampTrimRange(1000, 5000, 10000)).toEqual({ startMs: 1000, endMs: 5000 });
  });

  it('clamps negative start and end beyond duration', () => {
    expect(clampTrimRange(-500, 12000, 10000)).toEqual({ startMs: 0, endMs: 10000 });
  });

  it('collapses an inverted range to the clamped start', () => {
    expect(clampTrimRange(8000, 2000, 10000)).toEqual({ startMs: 8000, endMs: 8000 });
    expect(clampTrimRange(9000, -100, 10000)).toEqual({ startMs: 9000, endMs: 9000 });
  });

  it('clamps start beyond duration to duration', () => {
    expect(clampTrimRange(15000, 16000, 10000)).toEqual({ startMs: 10000, endMs: 10000 });
  });

  it('handles zero/invalid duration', () => {
    expect(clampTrimRange(100, 200, 0)).toEqual({ startMs: 0, endMs: 0 });
    expect(clampTrimRange(100, 200, -50)).toEqual({ startMs: 0, endMs: 0 });
    expect(clampTrimRange(100, 200, Number.NaN)).toEqual({ startMs: 0, endMs: 0 });
  });

  it('handles NaN and infinite bounds', () => {
    expect(clampTrimRange(Number.NaN, Number.NaN, 10000)).toEqual({ startMs: 0, endMs: 10000 });
    expect(clampTrimRange(Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 10000)).toEqual({
      startMs: 0,
      endMs: 10000,
    });
    expect(clampTrimRange(2000, Number.POSITIVE_INFINITY, 10000)).toEqual({ startMs: 2000, endMs: 10000 });
    expect(clampTrimRange(2000, Number.NEGATIVE_INFINITY, 10000)).toEqual({ startMs: 2000, endMs: 2000 });
  });
});

describe('computeExportEta', () => {
  it('returns zeroed stats at the start', () => {
    expect(computeExportEta(0, 300, 0)).toEqual({ percent: 0, fps: 0, etaSeconds: 0 });
    expect(computeExportEta(0, 300, 1000)).toEqual({ percent: 0, fps: 0, etaSeconds: 0 });
  });

  it('computes percent, fps and ETA mid-export', () => {
    const eta = computeExportEta(30, 100, 1000);
    expect(eta.percent).toBeCloseTo(30);
    expect(eta.fps).toBeCloseTo(30);
    expect(eta.etaSeconds).toBeCloseTo(70 / 30);
  });

  it('reports 100% and zero ETA when complete', () => {
    const eta = computeExportEta(300, 300, 10000);
    expect(eta.percent).toBe(100);
    expect(eta.fps).toBeCloseTo(30);
    expect(eta.etaSeconds).toBe(0);
  });

  it('clamps overshooting frame counts and invalid elapsed time', () => {
    expect(computeExportEta(500, 300, 5000).percent).toBe(100);
    expect(computeExportEta(500, 300, 5000).etaSeconds).toBe(0);
    const noElapsed = computeExportEta(10, 100, 0);
    expect(noElapsed.percent).toBeCloseTo(10);
    expect(noElapsed.fps).toBe(0);
    expect(noElapsed.etaSeconds).toBe(0);
    expect(computeExportEta(-5, 100, 1000).percent).toBe(0);
  });

  it('handles zero or invalid totals without dividing by zero', () => {
    expect(computeExportEta(0, 0, 1000)).toEqual({ percent: 0, fps: 0, etaSeconds: 0 });
    expect(computeExportEta(5, -10, 1000)).toEqual({ percent: 0, fps: 0, etaSeconds: 0 });
  });
});

describe('getMuxerVideoCodec', () => {
  it('maps every video export codec to the matching mp4-muxer identifier', () => {
    expect(getMuxerVideoCodec('avc')).toBe('avc');
    expect(getMuxerVideoCodec('hevc')).toBe('hevc');
    expect(getMuxerVideoCodec('av1')).toBe('av1');
    expect(getMuxerVideoCodec('vp9')).toBe('vp9');
  });

  it('falls back to avc for png_sequence and desktop-only codecs', () => {
    expect(getMuxerVideoCodec('png_sequence')).toBe('avc');
    expect(getMuxerVideoCodec('exr_sequence')).toBe('avc');
    expect(getMuxerVideoCodec('prores')).toBe('avc');
    expect(getMuxerVideoCodec('dnxhd')).toBe('avc');
    expect(getMuxerVideoCodec('cineform')).toBe('avc');
  });
});

describe('codec variants, custom encoder options, and EXR encoding', () => {
  it('supports 10-bit HEVC/AV1/VP9 variants and Main/Baseline AVC profiles', () => {
    expect(
      buildVideoEncoderConfig(exportOptions({ codec: 'avc', codecOptions: 'Main (8-bit)' }), 30).codec
    ).toBe('avc1.4d4028');
    expect(
      buildVideoEncoderConfig(exportOptions({ codec: 'hevc', codecOptions: 'Main 10 (10-bit)' }), 30)
        .codec
    ).toBe('hvc1.2.4.L123.B0');
    expect(
      buildVideoEncoderConfig(exportOptions({ codec: 'av1', codecOptions: 'Main 10 (10-bit)' }), 30)
        .codec
    ).toBe('av01.0.08M.10');
    expect(
      buildVideoEncoderConfig(exportOptions({ codec: 'vp9', codecOptions: 'Profile 2 (10-bit)' }), 30)
        .codec
    ).toBe('vp09.02.41.10');
  });

  it('parses custom encoder options and applies them to VideoEncoderConfig', () => {
    const parsed = parseCustomEncoderOptions(
      'bitrateMode=constant latencyMode=realtime scalabilityMode=L1T2 -b:v 85M'
    );
    expect(parsed).toEqual({
      bitrateMode: 'constant',
      latencyMode: 'realtime',
      scalabilityMode: 'L1T2',
      bitrateBps: 85_000_000,
    });

    const cfg = buildVideoEncoderConfig(
      exportOptions({
        encoderOptions: 'bitrateMode=constant latencyMode=realtime -b:v 85M',
      }),
      30
    );
    expect(cfg.bitrateMode).toBe('constant');
    expect(cfg.latencyMode).toBe('realtime');
    expect(cfg.bitrate).toBe(85_000_000);
  });

  it('exposes full upstream Gyroflow codec specs including ProRes, DNxHD, CineForm, and EXR', () => {
    expect(getExportFormatSpec('prores').variants).toEqual([
      'Proxy',
      'LT',
      'Standard',
      'HQ',
      '4444',
      '4444XQ',
    ]);
    expect(getExportFormatSpec('dnxhd').defaultVariant).toBe('DNxHR HQ');
    expect(getExportFormatSpec('exr_sequence').browserEncodable).toBe(true);
    expect(getExportFormatSpec('cineform').browserEncodable).toBe(false);
  });

  it('writes a valid OpenEXR 2.0 half-float scanline file', () => {
    expect(float32ToFloat16(0)).toBe(0x0000);
    expect(float32ToFloat16(1)).toBe(0x3c00);

    const rgba = new Uint8ClampedArray([
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
      255, 255, 255, 128,
    ]);
    const exr = encodeRgbaToExr(rgba, 2, 2, 'Gyroflux test');
    const view = new DataView(exr.buffer);
    expect(view.getInt32(0, true)).toBe(20000630); // OpenEXR magic
    expect(view.getInt32(4, true)).toBe(2); // version 2
    expect(exr.byteLength).toBeGreaterThan(100);
  });
});
