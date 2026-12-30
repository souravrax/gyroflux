// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import { Crosshair, Play, Trash, X } from '@phosphor-icons/react';
import type {
  OpticalCorrectionInfo,
  OpticalCorrectionProgress,
} from '../../contracts/types';
import { Button, Select, Slider, Switch, Tooltip } from '@/ui';
import type { SelectOption } from '@/ui';

type OpticalModeValue = 'per_row' | 'per_frame';

const MODE_OPTIONS: ReadonlyArray<SelectOption<OpticalModeValue>> = [
  { value: 'per_row', label: 'Per row' },
  { value: 'per_frame', label: 'Per frame' },
];

export function formatOpticalFrameCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  return Math.round(count).toLocaleString('en-US');
}

export function formatOpticalRmsDeg(rmsDeg: number): string {
  if (!Number.isFinite(rmsDeg) || rmsDeg < 0) return '—';
  return `${rmsDeg.toFixed(2)}° RMS`;
}

export function clampOpticalPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.max(0, Math.min(100, percent));
}

export function formatOpticalStatusHint(info: OpticalCorrectionInfo | null): string | null {
  if (!info || !info.hasCorrection) return null;
  if (info.stale) return 'Stale — re-analyze';
  const frameSummary = `${formatOpticalFrameCount(info.measuredFrames)}/${formatOpticalFrameCount(info.frames)} frames`;
  if (info.applied || info.enabled) {
    return `${frameSummary} · ${formatOpticalRmsDeg(info.rmsDeg)}`;
  }
  return `${frameSummary} · Off`;
}

export function formatOpticalProgressLabel(
  progress: OpticalCorrectionProgress | null
): string {
  if (!progress) return 'Preparing…';
  switch (progress.stage) {
    case 'decoding': {
      if (progress.totalFrames > 0) {
        const base = `Decoding ${formatOpticalFrameCount(progress.framesProcessed)} / ${formatOpticalFrameCount(progress.totalFrames)}`;
        return Number.isFinite(progress.fps) && progress.fps > 0
          ? `${base} · ${Math.round(progress.fps)} fps`
          : base;
      }
      return progress.message || 'Decoding video…';
    }
    case 'tracking': {
      if (progress.totalFrames > 0) {
        const base = `Tracking ${formatOpticalFrameCount(progress.framesProcessed)} / ${formatOpticalFrameCount(progress.totalFrames)}`;
        return Number.isFinite(progress.fps) && progress.fps > 0
          ? `${base} · ${Math.round(progress.fps)} fps`
          : base;
      }
      return progress.message || 'Tracking features…';
    }
    case 'solving':
      return 'Solving B-spline…';
    case 'done':
      return 'Complete';
    case 'cancelled':
      return 'Cancelled';
    case 'error':
      return progress.message || 'Optical correction failed.';
  }
}

export interface OpticalCorrectionControlsProps {
  disabled: boolean;
  info: OpticalCorrectionInfo | null;
  analyzing: boolean;
  progress: OpticalCorrectionProgress | null;
  strength: number;
  perFrame: boolean;
  onStartAnalyze: () => void;
  onCancelAnalyze: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onChangeStrength: (strength: number) => void;
  onChangePerFrame: (perFrame: boolean) => void;
  onClear: () => void;
  defaultExpanded?: boolean;
}

export function OpticalCorrectionControls({
  disabled,
  info,
  analyzing,
  progress,
  strength,
  perFrame,
  onStartAnalyze,
  onCancelAnalyze,
  onToggleEnabled,
  onChangeStrength,
  onChangePerFrame,
  onClear,
  defaultExpanded = false,
}: OpticalCorrectionControlsProps) {
  const [open, setOpen] = useState(defaultExpanded);

  const hasCorrection = Boolean(info?.hasCorrection);
  const isExpanded = open || analyzing || Boolean(info?.enabled);
  const switchChecked = open || analyzing || Boolean(info?.enabled);
  const statusHint = formatOpticalStatusHint(info);
  const showStrength = info?.hasMotion !== false;
  const pct = progress ? clampOpticalPercent(progress.percent) : 0;
  const strengthPct = Math.round(
    Math.max(0, Math.min(1, Number.isFinite(strength) ? strength : 0.5)) * 100
  );

  const handleSwitchChange = (checked: boolean) => {
    setOpen(checked);
    if (hasCorrection) {
      onToggleEnabled(checked);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <Switch
        label="Optical correction"
        checked={switchChecked}
        onCheckedChange={handleSwitchChange}
        disabled={disabled || analyzing}
      />

      {statusHint ? (
        <span className="gf-mono text-[10px] leading-snug tabular-nums text-ink-3">
          {statusHint}
        </span>
      ) : null}

      {isExpanded ? (
        <div className="gf-card-nested flex flex-col gap-2.5 p-2.5">
          {/* Action row */}
          <div className="flex items-center gap-1.5">
            {analyzing ? (
              <Button
                variant="secondary"
                size="sm"
                className="flex-1"
                onClick={onCancelAnalyze}
              >
                <X size={12} aria-hidden="true" />
                Cancel
              </Button>
            ) : (
              <>
                <Button
                  variant={!hasCorrection || info?.stale ? 'primary' : 'secondary'}
                  size="sm"
                  className="flex-1"
                  disabled={disabled}
                  onClick={onStartAnalyze}
                >
                  {hasCorrection ? (
                    <Crosshair size={12} aria-hidden="true" />
                  ) : (
                    <Play size={11} weight="fill" aria-hidden="true" />
                  )}
                  {hasCorrection ? 'Re-analyze' : 'Analyze'}
                </Button>
                {hasCorrection ? (
                  <Tooltip content="Clear optical correction" side="top">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={disabled}
                      onClick={onClear}
                      aria-label="Clear optical correction"
                    >
                      <Trash size={11} aria-hidden="true" />
                      Clear
                    </Button>
                  </Tooltip>
                ) : null}
              </>
            )}
          </div>

          {/* Live progress bar */}
          {analyzing && progress ? (
            <div className="flex flex-col gap-1.5 rounded-[6px] border border-hairline bg-control px-2 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="gf-mono min-w-0 truncate text-[10px] leading-tight tabular-nums text-ink-2">
                  {formatOpticalProgressLabel(progress)}
                </span>
                <span className="gf-mono shrink-0 text-[10px] leading-tight tabular-nums text-ink">
                  {Math.round(pct)}%
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="Optical correction progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(pct)}
                className="h-1.5 w-full overflow-hidden rounded-full bg-hover"
              >
                <div
                  className="h-full rounded-full bg-ink transition-[width] duration-150 ease-out"
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          ) : !analyzing && progress?.stage === 'error' ? (
            <p className="rounded-[6px] border border-hairline bg-control px-2 py-1.5 text-[10.5px] leading-snug text-ink-2">
              {progress.message || 'Optical correction failed.'}
            </p>
          ) : null}

          {/* Correction mode */}
          <Select
            label="Correction"
            size="sm"
            options={MODE_OPTIONS}
            value={perFrame ? 'per_frame' : 'per_row'}
            onValueChange={(next) => onChangePerFrame(next === 'per_frame')}
            disabled={disabled || analyzing}
          />

          {/* Strength slider (hidden only in optical-only / no-motion clips) */}
          {showStrength ? (
            <Slider
              label="Strength"
              value={strengthPct}
              min={0}
              max={100}
              step={1}
              defaultValue={50}
              precision={0}
              unit="%"
              disabled={disabled || analyzing}
              onChange={(val) => onChangeStrength(val / 100)}
            />
          ) : null}

          {/* Analysis summary strip */}
          {hasCorrection && info ? (
            <div className="flex items-center justify-between gap-2 rounded-[6px] border border-hairline bg-control px-2 py-1">
              <span className="gf-mono min-w-0 truncate text-[10.5px] leading-tight tabular-nums text-ink">
                {formatOpticalFrameCount(info.measuredFrames)}/
                {formatOpticalFrameCount(info.frames)} frames
              </span>
              <span className="gf-mono flex shrink-0 items-center gap-1.5 text-[10.5px] leading-tight tabular-nums text-ink-2">
                <span>{formatOpticalRmsDeg(info.rmsDeg)}</span>
                {info.stale ? (
                  <span className="rounded-[4px] border border-hairline-strong bg-panel px-1 py-0.5 text-[9.5px] leading-none text-ink-2">
                    Stale
                  </span>
                ) : null}
              </span>
            </div>
          ) : null}

          <p className="text-[10px] leading-snug text-ink-3">
            Measures camera rotation from video pixels to fix vibration, jello, and gyro errors.
          </p>
        </div>
      ) : null}
    </div>
  );
}

export default OpticalCorrectionControls;
