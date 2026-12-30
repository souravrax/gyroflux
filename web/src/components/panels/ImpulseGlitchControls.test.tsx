// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_STABILIZATION_PARAMS,
  type O4Diagnostics,
  type O4SpikeDetail,
  type VideoSummary,
} from '../../contracts/types';
import {
  ImpulseGlitchControls,
  SPIKE_EXCLUSION_TOLERANCE_MS,
  formatActiveGlitchSummary,
  formatGlitchStatusHint,
  formatSpikeAxisCode,
  formatTailTau,
  isSpikeExcluded,
  stepSpikeTimestamp,
  toggleSpikeExclusion,
} from './ImpulseGlitchControls';

const SAMPLE_VIDEO: VideoSummary = {
  filename: 'CLIP_0042.MP4',
  sizeBytes: 142_000_000,
  width: 3840,
  height: 2160,
  fps: 59.94,
  durationMs: 24_000,
  frameCount: 1438,
  codec: 'hevc',
  cameraModel: 'Action Camera',
  hasEmbeddedGyro: true,
  hasAudio: false,
  detectedFormat: 'MP4',
  suspectedO4I469d: true,
  o4SpikesDetected: 3,
};

const SAMPLE_SPIKES: O4SpikeDetail[] = [
  {
    timestampMs: 6000,
    axis: 'pitch',
    peakJumpDegS: 184.2,
    madZ: 24.5,
    tailAmplitudeDegS: 9.4,
    tailTauMs: 3200,
    excluded: false,
  },
  {
    timestampMs: 12450,
    axis: 'roll',
    peakJumpDegS: 142.8,
    madZ: 18.1,
    tailAmplitudeDegS: 0,
    tailTauMs: 0,
    excluded: true,
  },
  {
    timestampMs: 19100,
    axis: 'yaw',
    peakJumpDegS: 98.4,
    madZ: 12.6,
    tailAmplitudeDegS: 6.1,
    tailTauMs: 2400,
    excluded: false,
  },
];

const SAMPLE_DIAGNOSTICS: O4Diagnostics = {
  detectedUnit: null,
  isDjiO4: false,
  suspectedI469d: true,
  hasEmbeddedLens: true,
  lensSourceLabel: 'Embedded calibration',
  gyroSourceLabel: 'VQF',
  isExternalGyro: false,
  sampleRateHz: 200,
  scrubApplied: true,
  activeScrubbedCount: 2,
  preScrubRmsDegS: 44.5,
  postScrubRmsDegS: 4.9,
  rmsReductionPct: 89.0,
  spikes: SAMPLE_SPIKES,
};

describe('ImpulseGlitchControls spike exclusion & stepping helpers', () => {
  it('matches and toggles excluded glitches within 120 ms tolerance', () => {
    expect(SPIKE_EXCLUSION_TOLERANCE_MS).toBe(120);
    expect(isSpikeExcluded(6000, [])).toBe(false);
    expect(isSpikeExcluded(6000, [6119])).toBe(true);
    expect(isSpikeExcluded(6000, [6121])).toBe(false);

    const added = toggleSpikeExclusion(6000, [12000]);
    expect(added).toEqual([6000, 12000]);

    const removed = toggleSpikeExclusion(6050, added);
    expect(removed).toEqual([12000]);
  });

  it('cycles previous and next glitches with wrap-around', () => {
    expect(stepSpikeTimestamp([], null, 1)).toBeNull();
    expect(stepSpikeTimestamp(SAMPLE_SPIKES, null, 1)).toBe(6000);
    expect(stepSpikeTimestamp(SAMPLE_SPIKES, null, -1)).toBe(19100);
    expect(stepSpikeTimestamp(SAMPLE_SPIKES, 6000, 1)).toBe(12450);
    expect(stepSpikeTimestamp(SAMPLE_SPIKES, 19100, 1)).toBe(6000);
    expect(stepSpikeTimestamp(SAMPLE_SPIKES, 6000, -1)).toBe(19100);
  });
});

describe('ImpulseGlitchControls formatting helpers', () => {
  it('formats axis code, tail tau, status hint, and active summary', () => {
    expect(formatSpikeAxisCode('pitch')).toBe('P');
    expect(formatSpikeAxisCode('roll')).toBe('R');
    expect(formatSpikeAxisCode('yaw')).toBe('Y');

    expect(formatTailTau(3200)).toBe('3.2s');
    expect(formatTailTau(0)).toBeNull();
    expect(formatTailTau(-50)).toBeNull();

    expect(formatGlitchStatusHint(SAMPLE_DIAGNOSTICS, SAMPLE_VIDEO, true)).toBe(
      '2 scrubbed · -89% RMS'
    );
    expect(formatGlitchStatusHint(SAMPLE_DIAGNOSTICS, SAMPLE_VIDEO, false)).toBe(
      '3 glitches detected'
    );
    expect(
      formatGlitchStatusHint({ ...SAMPLE_DIAGNOSTICS, spikes: [SAMPLE_SPIKES[0]] }, SAMPLE_VIDEO, false)
    ).toBe('1 glitch detected');
    expect(
      formatGlitchStatusHint({ ...SAMPLE_DIAGNOSTICS, spikes: [] }, SAMPLE_VIDEO, true)
    ).toBeNull();
    expect(formatGlitchStatusHint(null, SAMPLE_VIDEO, false)).toBe('3 glitches detected');
    expect(formatGlitchStatusHint(null, null, false)).toBeNull();

    expect(formatActiveGlitchSummary(SAMPLE_DIAGNOSTICS, [])).toEqual({
      activeLabel: '2/3 active',
      rmsLabel: '-89% RMS',
    });
    expect(formatActiveGlitchSummary(SAMPLE_DIAGNOSTICS, [6000])).toEqual({
      activeLabel: '1/3 active',
      rmsLabel: '-89% RMS',
    });
    expect(formatActiveGlitchSummary({ ...SAMPLE_DIAGNOSTICS, spikes: [] }, [])).toBeNull();
  });
});

describe('ImpulseGlitchControls markup rendering', () => {
  it('renders generic monochrome impulse glitch controls without camera-specific branding', () => {
    const html = renderToStaticMarkup(
      <ImpulseGlitchControls
        disabled={false}
        diagnostics={SAMPLE_DIAGNOSTICS}
        params={{ ...DEFAULT_STABILIZATION_PARAMS, o4GyroScrubEnabled: true }}
        onParamsChange={() => {}}
        selectedSpikeMs={6000}
        onSeekToSpike={() => {}}
        showUnscrubbedGhost={true}
        onToggleUnscrubbedGhost={() => {}}
      />
    );

    expect(html).toContain('gf-card-nested');
    expect(html).toContain('Sensitivity');
    expect(html).toContain('Balanced');
    expect(html).toContain('Drift-tail removal');
    expect(html).toContain('Compare ghost trace');
    expect(html).toContain('2/3 active');
    expect(html).toContain('-89% RMS');
    expect(html).toContain('Detected glitches (3)');
    expect(html).toContain('00:06.000');
    expect(html).toContain('184°/s');
    expect(html).toContain('3.2s');
    expect(html).toContain('line-through');

    // Strictly camera-agnostic: no DJI / O4 / I469D / FPV branding
    expect(html).not.toMatch(/\b(?:DJI|O4|I469D|FPV|Blackbox)\b/i);
    // Strict monochrome guard: no chromatic Tailwind color utility classes
    expect(html).not.toMatch(
      /\b(?:text|bg|border)-(?:cyan|indigo|blue|green|red|amber|orange|emerald|sky|violet|rose|yellow)-/
    );
  });

  it('omits Detected glitches list and summary row when no glitches are detected', () => {
    const html = renderToStaticMarkup(
      <ImpulseGlitchControls
        disabled={false}
        diagnostics={{ ...SAMPLE_DIAGNOSTICS, spikes: [], scrubApplied: false }}
        params={{ ...DEFAULT_STABILIZATION_PARAMS, o4GyroScrubEnabled: true }}
        onParamsChange={() => {}}
        selectedSpikeMs={null}
        onSeekToSpike={() => {}}
        showUnscrubbedGhost={false}
        onToggleUnscrubbedGhost={() => {}}
      />
    );

    expect(html).toContain('Sensitivity');
    expect(html).toContain('Drift-tail removal');
    expect(html).toContain('Compare ghost trace');
    expect(html).not.toContain('Detected glitches');
    expect(html).not.toMatch(/\d+\/\d+\s+active/);
    expect(html).not.toContain('RMS');
  });
});
