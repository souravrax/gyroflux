// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  OpticalCorrectionInfo,
  OpticalCorrectionProgress,
} from '../../contracts/types';
import {
  OpticalCorrectionControls,
  clampOpticalPercent,
  formatOpticalFrameCount,
  formatOpticalProgressLabel,
  formatOpticalRmsDeg,
  formatOpticalStatusHint,
} from './OpticalCorrectionControls';

const APPLIED_INFO: OpticalCorrectionInfo = {
  available: true,
  hasCorrection: true,
  enabled: true,
  applied: true,
  stale: false,
  hasMotion: true,
  strength: 0.5,
  perFrame: false,
  frames: 3738,
  measuredFrames: 3712,
  rmsDeg: 0.84,
};

const STALE_INFO: OpticalCorrectionInfo = {
  ...APPLIED_INFO,
  stale: true,
};

const TRACKING_PROGRESS: OpticalCorrectionProgress = {
  stage: 'tracking',
  percent: 38.2,
  framesProcessed: 1420,
  totalFrames: 3738,
  fps: 160.4,
};

const SOLVING_PROGRESS: OpticalCorrectionProgress = {
  stage: 'solving',
  percent: 92,
  framesProcessed: 3738,
  totalFrames: 3738,
  fps: 0,
};

const CHROMATIC_CLASS_RE =
  /\b(?:text|bg|border)-(?:cyan|indigo|blue|green|red|amber|orange|emerald|sky|violet|rose|yellow)-/;
const CAMERA_BRAND_RE = /\b(?:DJI|O4|I469D|FPV|Blackbox|GoPro|Insta360|Sony)\b/i;

function noop() {}

describe('OpticalCorrectionControls formatting helpers', () => {
  it('formats frame counts, RMS degrees, and clamped percentages', () => {
    expect(formatOpticalFrameCount(3712)).toBe('3,712');
    expect(formatOpticalFrameCount(0)).toBe('0');
    expect(formatOpticalFrameCount(-5)).toBe('0');
    expect(formatOpticalFrameCount(Number.NaN)).toBe('0');

    expect(formatOpticalRmsDeg(0.84)).toBe('0.84° RMS');
    expect(formatOpticalRmsDeg(1.5)).toBe('1.50° RMS');
    expect(formatOpticalRmsDeg(Number.NaN)).toBe('—');
    expect(formatOpticalRmsDeg(-1)).toBe('—');

    expect(clampOpticalPercent(45)).toBe(45);
    expect(clampOpticalPercent(-10)).toBe(0);
    expect(clampOpticalPercent(140)).toBe(100);
    expect(clampOpticalPercent(Number.NaN)).toBe(0);
  });

  it('formats compact status hints for applied, stale, disabled, and unanalyzed states', () => {
    expect(formatOpticalStatusHint(null)).toBeNull();
    expect(
      formatOpticalStatusHint({ ...APPLIED_INFO, hasCorrection: false, enabled: false, applied: false })
    ).toBeNull();
    expect(formatOpticalStatusHint(APPLIED_INFO)).toBe('3,712/3,738 frames · 0.84° RMS');
    expect(formatOpticalStatusHint(STALE_INFO)).toBe('Stale — re-analyze');
    expect(
      formatOpticalStatusHint({ ...APPLIED_INFO, enabled: false, applied: false })
    ).toBe('3,712/3,738 frames · Off');
  });

  it('formats live progress stage labels', () => {
    expect(formatOpticalProgressLabel(null)).toBe('Preparing…');
    expect(formatOpticalProgressLabel(TRACKING_PROGRESS)).toBe(
      'Tracking 1,420 / 3,738 · 160 fps'
    );
    expect(
      formatOpticalProgressLabel({ ...TRACKING_PROGRESS, fps: 0 })
    ).toBe('Tracking 1,420 / 3,738');
    expect(formatOpticalProgressLabel(SOLVING_PROGRESS)).toBe('Solving B-spline…');
    expect(
      formatOpticalProgressLabel({
        stage: 'decoding',
        percent: 5,
        framesProcessed: 100,
        totalFrames: 3738,
        fps: 240,
      })
    ).toBe('Decoding 100 / 3,738 · 240 fps');
    expect(
      formatOpticalProgressLabel({
        stage: 'error',
        percent: 0,
        framesProcessed: 0,
        totalFrames: 0,
        fps: 0,
        message: 'Decoder unavailable',
      })
    ).toBe('Decoder unavailable');
  });
});

describe('OpticalCorrectionControls markup rendering', () => {
  it('renders collapsed state with only top-level switch when unanalyzed', () => {
    const html = renderToStaticMarkup(
      <OpticalCorrectionControls
        disabled={false}
        info={null}
        analyzing={false}
        progress={null}
        strength={0.5}
        perFrame={false}
        onStartAnalyze={noop}
        onCancelAnalyze={noop}
        onToggleEnabled={noop}
        onChangeStrength={noop}
        onChangePerFrame={noop}
        onClear={noop}
      />
    );

    expect(html).toContain('Optical correction');
    expect(html).not.toContain('gf-card-nested');
    expect(html).not.toContain('Analyze');
    expect(html).not.toMatch(CHROMATIC_CLASS_RE);
    expect(html).not.toMatch(CAMERA_BRAND_RE);
  });

  it('renders expanded applied state with Re-analyze, Clear, mode, strength, and RMS summary', () => {
    const html = renderToStaticMarkup(
      <OpticalCorrectionControls
        disabled={false}
        info={APPLIED_INFO}
        analyzing={false}
        progress={null}
        strength={0.5}
        perFrame={false}
        onStartAnalyze={noop}
        onCancelAnalyze={noop}
        onToggleEnabled={noop}
        onChangeStrength={noop}
        onChangePerFrame={noop}
        onClear={noop}
      />
    );

    expect(html).toContain('Optical correction');
    expect(html).toContain('gf-card-nested');
    expect(html).toContain('Re-analyze');
    expect(html).toContain('Clear');
    expect(html).toContain('Correction');
    expect(html).toContain('Per row');
    expect(html).toContain('Strength');
    expect(html).toContain('50%');
    expect(html).toContain('3,712/3,738 frames');
    expect(html).toContain('0.84° RMS');
    expect(html).toContain(
      'Measures camera rotation from video pixels to fix vibration, jello, and gyro errors.'
    );
    expect(html).not.toContain('Stale');
    expect(html).not.toMatch(CHROMATIC_CLASS_RE);
    expect(html).not.toMatch(CAMERA_BRAND_RE);
  });

  it('renders live analyzing state with Cancel button and monochrome progress bar', () => {
    const html = renderToStaticMarkup(
      <OpticalCorrectionControls
        disabled={false}
        info={null}
        analyzing={true}
        progress={TRACKING_PROGRESS}
        strength={0.5}
        perFrame={false}
        onStartAnalyze={noop}
        onCancelAnalyze={noop}
        onToggleEnabled={noop}
        onChangeStrength={noop}
        onChangePerFrame={noop}
        onClear={noop}
      />
    );

    expect(html).toContain('gf-card-nested');
    expect(html).toContain('Cancel');
    expect(html).toContain('Tracking 1,420 / 3,738 · 160 fps');
    expect(html).toContain('38%');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('bg-hover');
    expect(html).toContain('bg-ink');
    expect(html).toContain('width:38.2%');
    expect(html).not.toContain('Clear');
    expect(html).not.toMatch(CHROMATIC_CLASS_RE);
    expect(html).not.toMatch(CAMERA_BRAND_RE);
  });

  it('renders stale badge and hint when optical correction is stale', () => {
    const html = renderToStaticMarkup(
      <OpticalCorrectionControls
        disabled={false}
        info={STALE_INFO}
        analyzing={false}
        progress={null}
        strength={0.75}
        perFrame={true}
        onStartAnalyze={noop}
        onCancelAnalyze={noop}
        onToggleEnabled={noop}
        onChangeStrength={noop}
        onChangePerFrame={noop}
        onClear={noop}
      />
    );

    expect(html).toContain('Stale — re-analyze');
    expect(html).toContain('Stale');
    expect(html).toContain('Per frame');
    expect(html).toContain('75%');
    expect(html).toContain('0.84° RMS');
    expect(html).not.toMatch(CHROMATIC_CLASS_RE);
    expect(html).not.toMatch(CAMERA_BRAND_RE);
  });

  it('hides strength slider when clip has no motion data (optical-only mode)', () => {
    const html = renderToStaticMarkup(
      <OpticalCorrectionControls
        disabled={false}
        info={{ ...APPLIED_INFO, hasMotion: false }}
        analyzing={false}
        progress={null}
        strength={0.5}
        perFrame={false}
        onStartAnalyze={noop}
        onCancelAnalyze={noop}
        onToggleEnabled={noop}
        onChangeStrength={noop}
        onChangePerFrame={noop}
        onClear={noop}
      />
    );

    expect(html).toContain('Correction');
    expect(html).not.toContain('Strength');
    expect(html).not.toMatch(CHROMATIC_CLASS_RE);
    expect(html).not.toMatch(CAMERA_BRAND_RE);
  });

  it('renders pre-analysis Analyze action when expanded without prior correction', () => {
    const html = renderToStaticMarkup(
      <OpticalCorrectionControls
        disabled={false}
        info={null}
        analyzing={false}
        progress={null}
        strength={0.5}
        perFrame={false}
        onStartAnalyze={noop}
        onCancelAnalyze={noop}
        onToggleEnabled={noop}
        onChangeStrength={noop}
        onChangePerFrame={noop}
        onClear={noop}
        defaultExpanded={true}
      />
    );

    expect(html).toContain('gf-card-nested');
    expect(html).toContain('Analyze');
    expect(html).not.toContain('Re-analyze');
    expect(html).not.toContain('Clear');
    expect(html).toContain('Strength');
    expect(html).not.toMatch(CHROMATIC_CLASS_RE);
    expect(html).not.toMatch(CAMERA_BRAND_RE);
  });
});
