// SPDX-License-Identifier: GPL-3.0-or-later
import { CaretLeft, CaretRight, Check } from '@phosphor-icons/react';
import type {
  O4Diagnostics,
  O4ScrubSensitivity,
  O4SpikeAxis,
  O4SpikeDetail,
  StabilizationParams,
  VideoSummary,
} from '../../contracts/types';
import { Button, Select, Switch, Tooltip } from '@/ui';
import type { SelectOption } from '@/ui';
import { formatTimecode } from '../controls/format';

export const SPIKE_EXCLUSION_TOLERANCE_MS = 120;
const SPIKE_MATCH_TOLERANCE_MS = 20;

const SENSITIVITY_OPTIONS: ReadonlyArray<SelectOption<O4ScrubSensitivity>> = [
  { value: 'conservative', label: 'Conservative' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'aggressive', label: 'Aggressive' },
];

export function isSpikeExcluded(
  timestampMs: number,
  excludedSpikesMs: ReadonlyArray<number>,
  toleranceMs = SPIKE_EXCLUSION_TOLERANCE_MS
): boolean {
  return excludedSpikesMs.some((t) => Math.abs(t - timestampMs) <= toleranceMs);
}

export function toggleSpikeExclusion(
  timestampMs: number,
  excludedSpikesMs: ReadonlyArray<number>,
  toleranceMs = SPIKE_EXCLUSION_TOLERANCE_MS
): number[] {
  if (isSpikeExcluded(timestampMs, excludedSpikesMs, toleranceMs)) {
    return excludedSpikesMs.filter((t) => Math.abs(t - timestampMs) > toleranceMs);
  }
  return [...excludedSpikesMs, timestampMs].sort((a, b) => a - b);
}

export function formatSpikeAxisCode(axis: O4SpikeAxis): 'P' | 'R' | 'Y' {
  if (axis === 'pitch') return 'P';
  if (axis === 'roll') return 'R';
  return 'Y';
}

export function formatTailTau(tailTauMs: number): string | null {
  if (!Number.isFinite(tailTauMs) || tailTauMs <= 0) return null;
  return `${(tailTauMs / 1000).toFixed(1)}s`;
}

export function formatGlitchStatusHint(
  diagnostics: O4Diagnostics | null,
  video: VideoSummary | null,
  scrubEnabled: boolean
): string | null {
  if (diagnostics) {
    const total = diagnostics.spikes.length;
    if (total === 0) return null;
    if (
      scrubEnabled &&
      diagnostics.scrubApplied &&
      Number.isFinite(diagnostics.rmsReductionPct) &&
      diagnostics.rmsReductionPct > 0
    ) {
      return `${diagnostics.activeScrubbedCount} scrubbed · -${Math.round(diagnostics.rmsReductionPct)}% RMS`;
    }
    return `${total} ${total === 1 ? 'glitch' : 'glitches'} detected`;
  }
  const fallbackCount = video?.o4SpikesDetected ?? 0;
  if (fallbackCount > 0) {
    return `${fallbackCount} ${fallbackCount === 1 ? 'glitch' : 'glitches'} detected`;
  }
  return null;
}

export function formatActiveGlitchSummary(
  diagnostics: O4Diagnostics | null,
  excludedSpikesMs: ReadonlyArray<number>
): { activeLabel: string; rmsLabel: string | null } | null {
  if (!diagnostics || diagnostics.spikes.length === 0) return null;
  const total = diagnostics.spikes.length;
  const activeCount = diagnostics.spikes.reduce((acc, spike) => {
    const excluded =
      spike.excluded || isSpikeExcluded(spike.timestampMs, excludedSpikesMs);
    return excluded ? acc : acc + 1;
  }, 0);
  const rmsLabel =
    diagnostics.scrubApplied &&
    Number.isFinite(diagnostics.rmsReductionPct) &&
    diagnostics.rmsReductionPct > 0
      ? `-${Math.round(diagnostics.rmsReductionPct)}% RMS`
      : null;
  return {
    activeLabel: `${activeCount}/${total} active`,
    rmsLabel,
  };
}

export function stepSpikeTimestamp(
  spikes: ReadonlyArray<O4SpikeDetail>,
  selectedSpikeMs: number | null,
  direction: -1 | 1
): number | null {
  if (spikes.length === 0) return null;
  if (selectedSpikeMs === null) {
    return direction > 0 ? spikes[0].timestampMs : spikes[spikes.length - 1].timestampMs;
  }
  const idx = spikes.findIndex(
    (s) => Math.abs(s.timestampMs - selectedSpikeMs) <= SPIKE_MATCH_TOLERANCE_MS
  );
  if (idx === -1) {
    return direction > 0 ? spikes[0].timestampMs : spikes[spikes.length - 1].timestampMs;
  }
  const nextIdx = (idx + direction + spikes.length) % spikes.length;
  return spikes[nextIdx].timestampMs;
}

export interface ImpulseGlitchControlsProps {
  disabled: boolean;
  diagnostics: O4Diagnostics | null;
  params: StabilizationParams;
  onParamsChange: (patch: Partial<StabilizationParams>) => void;
  selectedSpikeMs: number | null;
  onSeekToSpike: (timestampMs: number) => void;
  showUnscrubbedGhost: boolean;
  onToggleUnscrubbedGhost: (show: boolean) => void;
}

export function ImpulseGlitchControls({
  disabled,
  diagnostics,
  params,
  onParamsChange,
  selectedSpikeMs,
  onSeekToSpike,
  showUnscrubbedGhost,
  onToggleUnscrubbedGhost,
}: ImpulseGlitchControlsProps) {
  const spikes = diagnostics?.spikes ?? [];
  const activeSummary = formatActiveGlitchSummary(diagnostics, params.o4ExcludedSpikesMs);

  return (
    <div className="gf-card-nested flex flex-col gap-2.5 p-2.5">
      <Select
        label="Sensitivity"
        size="sm"
        options={SENSITIVITY_OPTIONS}
        value={params.o4ScrubSensitivity}
        onValueChange={(o4ScrubSensitivity) => onParamsChange({ o4ScrubSensitivity })}
        disabled={disabled}
      />

      <Switch
        label="Drift-tail removal"
        description="Removes slow post-impulse exponential pull-back decay."
        checked={params.o4RemoveTail}
        onCheckedChange={(o4RemoveTail) => onParamsChange({ o4RemoveTail })}
        disabled={disabled}
      />

      <Switch
        label="Compare ghost trace"
        description="Overlays dashed unscrubbed curve on timeline."
        checked={showUnscrubbedGhost}
        onCheckedChange={onToggleUnscrubbedGhost}
        disabled={disabled}
      />

      {activeSummary ? (
        <div className="flex items-center justify-between gap-2 rounded-[6px] border border-hairline bg-control px-2 py-1">
          <span className="gf-mono text-[10.5px] leading-tight tabular-nums text-ink">
            {activeSummary.activeLabel}
          </span>
          {activeSummary.rmsLabel ? (
            <span className="gf-mono text-[10.5px] leading-tight tabular-nums text-ink-2">
              {activeSummary.rmsLabel}
            </span>
          ) : null}
        </div>
      ) : null}

      {spikes.length > 0 ? (
        <div className="flex flex-col gap-1.5 border-t border-hairline pt-2">
          <div className="flex items-center justify-between gap-2">
            <span className="gf-label select-none tabular-nums">
              Detected glitches ({spikes.length})
            </span>
            <div className="flex items-center gap-1">
              <Tooltip content="Previous glitch" side="top">
                <Button
                  variant="secondary"
                  size="xs"
                  iconOnly
                  disabled={disabled}
                  aria-label="Previous glitch"
                  className="h-6 w-6"
                  onClick={() => {
                    const prevTs = stepSpikeTimestamp(spikes, selectedSpikeMs, -1);
                    if (prevTs !== null) onSeekToSpike(prevTs);
                  }}
                >
                  <CaretLeft size={11} aria-hidden="true" />
                </Button>
              </Tooltip>
              <Tooltip content="Next glitch" side="top">
                <Button
                  variant="secondary"
                  size="xs"
                  iconOnly
                  disabled={disabled}
                  aria-label="Next glitch"
                  className="h-6 w-6"
                  onClick={() => {
                    const nextTs = stepSpikeTimestamp(spikes, selectedSpikeMs, 1);
                    if (nextTs !== null) onSeekToSpike(nextTs);
                  }}
                >
                  <CaretRight size={11} aria-hidden="true" />
                </Button>
              </Tooltip>
            </div>
          </div>

          <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto overscroll-contain">
            {spikes.map((spike) => {
              const excluded =
                spike.excluded ||
                isSpikeExcluded(spike.timestampMs, params.o4ExcludedSpikesMs);
              const selected =
                selectedSpikeMs !== null &&
                Math.abs(spike.timestampMs - selectedSpikeMs) <= SPIKE_MATCH_TOLERANCE_MS;
              const axisCode = formatSpikeAxisCode(spike.axis);
              const tauText = formatTailTau(spike.tailTauMs);
              const timeText = formatTimecode(spike.timestampMs);

              return (
                <li
                  key={`${spike.timestampMs}-${spike.axis}`}
                  className={[
                    'flex items-center gap-1.5 rounded-[6px] border px-1.5 py-1 transition-[background-color,border-color,opacity] duration-150',
                    selected
                      ? 'border-hairline-strong bg-hover text-ink'
                      : 'border-hairline bg-control text-ink hover:bg-hover/70',
                  ].join(' ')}
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={!excluded}
                    aria-label={
                      excluded
                        ? `Include glitch at ${timeText}`
                        : `Exclude glitch at ${timeText}`
                    }
                    title={
                      excluded
                        ? 'Click to include in filter'
                        : 'Click to exclude from filter'
                    }
                    disabled={disabled}
                    onClick={(e) => {
                      e.stopPropagation();
                      onParamsChange({
                        o4ExcludedSpikesMs: toggleSpikeExclusion(
                          spike.timestampMs,
                          params.o4ExcludedSpikesMs
                        ),
                      });
                    }}
                    className={[
                      'flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-[background-color,border-color,color] duration-150',
                      !excluded
                        ? 'border-[var(--solid-bg)] bg-[var(--solid-bg)] text-[var(--solid-fg)]'
                        : 'border-hairline-strong bg-panel text-transparent',
                    ].join(' ')}
                  >
                    <Check size={10} weight="bold" aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onSeekToSpike(spike.timestampMs)}
                    className={[
                      'flex min-w-0 flex-1 items-center justify-between gap-1.5 text-left outline-none',
                      excluded ? 'line-through opacity-45' : '',
                    ].join(' ')}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="gf-mono text-[10.5px] leading-none tabular-nums text-ink">
                        {timeText}
                      </span>
                      <span className="gf-mono rounded-[4px] border border-hairline bg-panel px-1 py-0.5 text-[9.5px] leading-none text-ink-2">
                        {axisCode}
                      </span>
                    </span>
                    <span className="gf-mono flex shrink-0 items-center gap-1.5 text-[10px] leading-none tabular-nums text-ink-2">
                      <span>{Math.round(spike.peakJumpDegS)}°/s</span>
                      {tauText ? <span className="text-ink-3">τ {tauText}</span> : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export default ImpulseGlitchControls;
