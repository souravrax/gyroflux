// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from 'react';
import {
  ArrowsClockwise,
  Crosshair,
  Lightning,
  PlusMinus,
  Sliders,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import type {
  SyncOffsetMethod,
  SyncOpticalFlowMethod,
  SyncPoseMethod,
  SyncProcessingResolution,
  SyncProgress,
  SyncSettings,
} from '../../contracts/types';
import {
  Button,
  CollapsibleSection,
  NumberInput,
  Progress,
  Select,
  Slider,
  Switch,
  Tooltip,
} from '@/ui';
import type { SelectOption } from '@/ui';
import { formatTimecode } from '../controls/format';

export interface SynchronizationCardProps {
  id?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled: boolean;
  hasGyro: boolean;
  hasLens: boolean;
  hasSyncedQuaternions?: boolean;
  settings: SyncSettings;
  onSettingsChange: (patch: Partial<SyncSettings>) => void;
  syncing: boolean;
  progress: SyncProgress | null;
  syncPoints: ReadonlyArray<{ timestampMs: number; offsetMs: number; cost?: number }>;
  onStartAutoSync: () => void;
  onCancelAutoSync: () => void;
  onClearSyncPoints: () => void;
  onDeleteSyncPoint?: (timestampMs: number) => void;
}

const PROCESSING_RES_OPTIONS: ReadonlyArray<SelectOption<SyncProcessingResolution>> = [
  { value: 'full', label: 'Full' },
  { value: '2160p', label: '4K' },
  { value: '1080p', label: '1080p' },
  { value: '720p', label: '720p' },
  { value: '480p', label: '480p' },
];

const OF_METHOD_OPTIONS: ReadonlyArray<SelectOption<SyncOpticalFlowMethod>> = [
  { value: 'akaze', label: 'AKAZE (Pure Rust WASM)' },
];

const POSE_METHOD_OPTIONS: ReadonlyArray<SelectOption<SyncPoseMethod>> = [
  { value: 'eight_point', label: 'EightPoint' },
  { value: 'almeida', label: 'Almeida' },
];

const OFFSET_METHOD_OPTIONS: ReadonlyArray<SelectOption<SyncOffsetMethod>> = [
  { value: 'rs_sync', label: 'rs-sync' },
  { value: 'essential_matrix', label: 'Essential matrix' },
  { value: 'visual_features', label: 'Visual features' },
];

const OFFSET_METHOD_HINTS: Record<SyncOffsetMethod, string> = {
  rs_sync: 'Rolling-shutter video-to-gyro synchronization.',
  essential_matrix: 'Matches camera rotation angles derived from optical flow.',
  visual_features: 'Minimizes undistorted optical flow path lengths.',
};

const STAGE_LABELS: Record<SyncProgress['stage'], string> = {
  decoding: 'Decoding…',
  analyzing: 'Analyzing frames…',
  solving: 'Solving offsets…',
  done: 'Complete',
  cancelled: 'Cancelled',
  error: 'Sync error',
};

function formatOffsetMs(offsetMs: number): string {
  if (!Number.isFinite(offsetMs)) return '—';
  if (Math.abs(offsetMs) < 0.05) return '+0.0 ms';
  const sign = offsetMs > 0 ? '+' : '';
  return `${sign}${offsetMs.toFixed(1)} ms`;
}

export function SynchronizationCard({
  id,
  open,
  onOpenChange,
  disabled,
  hasGyro,
  hasLens,
  hasSyncedQuaternions = false,
  settings,
  onSettingsChange,
  syncing,
  progress,
  syncPoints,
  onStartAutoSync,
  onCancelAutoSync,
  onClearSyncPoints,
  onDeleteSyncPoint,
}: SynchronizationCardProps) {
  const controlsDisabled = disabled || syncing;
  const [lpfEnabled, setLpfEnabled] = useState(settings.syncLpfHz > 0);
  const lastLpfHzRef = useRef(settings.syncLpfHz > 0 ? settings.syncLpfHz : 50);

  useEffect(() => {
    if (settings.syncLpfHz > 0) {
      lastLpfHzRef.current = settings.syncLpfHz;
      setLpfEnabled(true);
    }
  }, [settings.syncLpfHz]);

  const countBadge =
    syncPoints.length > 0 ? (
      <span className="gf-mono rounded-full border border-hairline bg-control px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-ink-2">
        {syncPoints.length} {syncPoints.length === 1 ? 'pt' : 'pts'}
      </span>
    ) : undefined;

  const autoSyncBtn = syncing ? (
    <Button
      variant="secondary"
      size="md"
      className="flex-1"
      onClick={onCancelAutoSync}
    >
      <ArrowsClockwise size={14} className="animate-spin" aria-hidden="true" />
      Cancel sync
    </Button>
  ) : (
    <Button
      variant="primary"
      size="md"
      className="flex-1"
      disabled={disabled || !hasGyro}
      onClick={onStartAutoSync}
    >
      <ArrowsClockwise size={14} aria-hidden="true" />
      Auto sync
    </Button>
  );

  const pct = progress ? Math.max(0, Math.min(100, progress.percent)) : 0;

  return (
    <CollapsibleSection
      id={id}
      title="Synchronization"
      icon={<ArrowsClockwise size={14} aria-hidden="true" />}
      open={open}
      onOpenChange={onOpenChange}
      rightSlot={countBadge}
    >
      <div className="flex flex-col gap-2.5">
        {/* Auto sync row */}
        <div className="flex items-center gap-1.5">
          {!syncing && !hasGyro ? (
            <Tooltip content="No motion data loaded, cannot sync." side="top">
              <span className="flex min-w-0 flex-1">{autoSyncBtn}</span>
            </Tooltip>
          ) : (
            autoSyncBtn
          )}

          <Tooltip content="Experimental automatic sync point selection" side="top">
            <Button
              variant="secondary"
              size="md"
              iconOnly
              active={settings.autoSyncPoints}
              disabled={controlsDisabled}
              aria-pressed={settings.autoSyncPoints}
              aria-label="Experimental automatic sync point selection"
              onClick={() => onSettingsChange({ autoSyncPoints: !settings.autoSyncPoints })}
            >
              <Crosshair size={14} aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>

        {/* Live sync progress / error */}
        {syncing ? (
          <div className="flex flex-col gap-1.5 rounded-[7px] border border-hairline bg-control px-2.5 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-[11px] font-medium leading-tight text-ink">
                {progress ? STAGE_LABELS[progress.stage] : 'Decoding…'}
              </span>
              <span className="gf-mono shrink-0 text-[11px] leading-tight tabular-nums text-ink">
                {Math.round(pct)}%
              </span>
            </div>
            <Progress value={pct} max={100} ariaLabel="Synchronization progress" />
            <div className="flex items-center justify-between gap-2">
              <span
                className="min-w-0 truncate text-[10px] leading-tight text-ink-3"
                title={progress?.message}
              >
                {progress?.message ?? ''}
              </span>
              <span className="gf-mono shrink-0 text-[10px] leading-tight tabular-nums text-ink-2">
                {progress ? `${progress.framesProcessed} / ${progress.totalFrames}` : '0 / 0'}
              </span>
            </div>
          </div>
        ) : progress?.stage === 'error' ? (
          <div className="flex items-start gap-2 rounded-[7px] border border-hairline bg-control px-2.5 py-2">
            <WarningCircle
              size={14}
              aria-hidden="true"
              className="mt-[1px] shrink-0 text-ink-2"
            />
            <p className="min-w-0 flex-1 text-[11px] leading-snug text-ink-2">
              {progress.message || 'Synchronization failed.'}
            </p>
          </div>
        ) : null}

        {/* Contextual info banners */}
        {!disabled && hasGyro && !hasLens ? (
          <div className="flex items-start gap-2 rounded-[7px] border border-hairline bg-control px-2.5 py-2">
            <WarningCircle
              size={14}
              aria-hidden="true"
              className="mt-[1px] shrink-0 text-ink-2"
            />
            <p className="min-w-0 flex-1 text-[11px] leading-snug text-ink-2">
              No lens profile loaded — auto sync accuracy may be reduced.
            </p>
          </div>
        ) : null}

        {hasSyncedQuaternions && syncPoints.length > 0 ? (
          <div className="flex items-start gap-2 rounded-[7px] border border-hairline bg-control px-2.5 py-2">
            <WarningCircle
              size={14}
              aria-hidden="true"
              className="mt-[1px] shrink-0 text-ink-2"
            />
            <p className="min-w-0 flex-1 text-[11px] leading-snug text-ink-2">
              This file uses synced built-in motion data; extra sync points may not be needed.
            </p>
          </div>
        ) : null}

        {/* Rough gyro offset */}
        <div className="flex flex-col gap-1.5">
          <span className="gf-label select-none">Rough gyro offset</span>
          <div className="flex items-center gap-1.5">
            <NumberInput
              ariaLabel="Rough gyro offset"
              value={settings.initialOffsetSec}
              onValueChange={(initialOffsetSec) => onSettingsChange({ initialOffsetSec })}
              min={-600}
              max={600}
              step={0.1}
              unit="s"
              disabled={controlsDisabled}
              className="min-w-0 flex-1"
            />
            <Tooltip
              content="Analyze both positive and negative offset (doubles calculation time)."
              side="top"
            >
              <Button
                variant="secondary"
                size="sm"
                iconOnly
                active={settings.checkNegativeOffset}
                disabled={controlsDisabled}
                aria-pressed={settings.checkNegativeOffset}
                aria-label="Analyze both positive and negative offset"
                className="h-[30px] w-[30px] shrink-0"
                onClick={() =>
                  onSettingsChange({ checkNegativeOffset: !settings.checkNegativeOffset })
                }
              >
                <PlusMinus size={13} aria-hidden="true" />
              </Button>
            </Tooltip>
          </div>
        </div>

        {/* Sync search size */}
        <div className="flex flex-col gap-1.5">
          <span className="gf-label select-none">Sync search size</span>
          <div className="flex items-center gap-1.5">
            <NumberInput
              ariaLabel="Sync search size"
              value={settings.searchSizeSec}
              onValueChange={(searchSizeSec) => onSettingsChange({ searchSizeSec })}
              min={0.5}
              max={60}
              step={0.5}
              unit="s"
              disabled={controlsDisabled}
              className="min-w-0 flex-1"
            />
            {settings.offsetMethod !== 'essential_matrix' ? (
              <Tooltip
                content="Calculate initial offset first using essential matrix, then refine."
                side="top"
              >
                <Button
                  variant="secondary"
                  size="sm"
                  iconOnly
                  active={settings.calcInitialFast}
                  disabled={controlsDisabled}
                  aria-pressed={settings.calcInitialFast}
                  aria-label="Calculate initial offset first using essential matrix, then refine"
                  className="h-[30px] w-[30px] shrink-0"
                  onClick={() =>
                    onSettingsChange({ calcInitialFast: !settings.calcInitialFast })
                  }
                >
                  <Lightning size={13} aria-hidden="true" />
                </Button>
              </Tooltip>
            ) : null}
          </div>
        </div>

        {/* Max sync points */}
        <NumberInput
          label="Max sync points"
          value={settings.maxSyncPoints}
          onValueChange={(maxSyncPoints) =>
            onSettingsChange({ maxSyncPoints: Math.round(maxSyncPoints) })
          }
          min={1}
          max={30}
          step={1}
          disabled={controlsDisabled}
        />

        {/* Detected Sync Points list */}
        {syncPoints.length > 0 ? (
          <div className="flex flex-col gap-1.5 border-t border-hairline pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="gf-label select-none">Detected sync points</span>
              <Button
                variant="ghost"
                size="xs"
                disabled={controlsDisabled}
                onClick={onClearSyncPoints}
              >
                Clear all
              </Button>
            </div>
            <ul className="flex max-h-[160px] flex-col gap-1 overflow-y-auto overscroll-contain">
              {syncPoints.map((pt) => (
                <li
                  key={pt.timestampMs}
                  className="flex items-center justify-between gap-1.5 rounded-[6px] border border-hairline bg-control px-2 py-1"
                  title={
                    pt.cost !== undefined
                      ? `Cost: ${pt.cost.toFixed(4)}`
                      : undefined
                  }
                >
                  <span className="gf-mono min-w-0 truncate text-[11px] leading-tight tabular-nums text-ink">
                    @ {formatTimecode(pt.timestampMs)} → {formatOffsetMs(pt.offsetMs)}
                  </span>
                  {onDeleteSyncPoint ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      disabled={controlsDisabled}
                      aria-label={`Delete sync point at ${formatTimecode(pt.timestampMs)}`}
                      className="h-5 w-5 shrink-0 text-ink-3 hover:text-ink"
                      onClick={() => onDeleteSyncPoint(pt.timestampMs)}
                    >
                      <X size={11} aria-hidden="true" />
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {/* Nested Advanced sub-card */}
        <CollapsibleSection
          title="Advanced"
          icon={<Sliders size={13} aria-hidden="true" />}
          defaultOpen={false}
          nested
        >
          <div className="flex flex-col gap-2.5">
            <NumberInput
              label="Analyze every n-th frame"
              value={settings.everyNthFrame}
              onValueChange={(everyNthFrame) =>
                onSettingsChange({ everyNthFrame: Math.round(everyNthFrame) })
              }
              min={1}
              max={10}
              step={1}
              disabled={controlsDisabled}
            />

            <NumberInput
              label="Time per sync point"
              value={settings.timePerSyncPointSec}
              onValueChange={(timePerSyncPointSec) =>
                onSettingsChange({ timePerSyncPointSec })
              }
              min={0.2}
              max={10}
              step={0.1}
              unit="s"
              disabled={controlsDisabled}
            />

            <Select
              label="Processing resolution"
              value={settings.processingResolution}
              options={PROCESSING_RES_OPTIONS}
              onValueChange={(processingResolution) =>
                onSettingsChange({ processingResolution })
              }
              disabled={controlsDisabled}
              size="sm"
            />

            <Select
              label="Optical flow method"
              value={settings.ofMethod}
              options={OF_METHOD_OPTIONS}
              onValueChange={(ofMethod) => onSettingsChange({ ofMethod })}
              disabled={controlsDisabled}
              size="sm"
            />

            <Select
              label="Pose method"
              value={settings.poseMethod}
              options={POSE_METHOD_OPTIONS}
              onValueChange={(poseMethod) => onSettingsChange({ poseMethod })}
              disabled={controlsDisabled}
              size="sm"
            />

            <div className="flex flex-col gap-1">
              <Select
                label="Offset method"
                value={settings.offsetMethod}
                options={OFFSET_METHOD_OPTIONS}
                onValueChange={(offsetMethod) => onSettingsChange({ offsetMethod })}
                disabled={controlsDisabled}
                size="sm"
              />
              <p className="text-[10.5px] leading-snug text-ink-3">
                {OFFSET_METHOD_HINTS[settings.offsetMethod]}
              </p>
            </div>

            <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
              <Switch
                label="Low pass filter"
                checked={lpfEnabled}
                onCheckedChange={(checked) => {
                  setLpfEnabled(checked);
                  if (checked) {
                    onSettingsChange({
                      syncLpfHz:
                        settings.syncLpfHz > 0
                          ? settings.syncLpfHz
                          : lastLpfHzRef.current,
                    });
                  } else {
                    if (settings.syncLpfHz > 0) {
                      lastLpfHzRef.current = settings.syncLpfHz;
                    }
                    onSettingsChange({ syncLpfHz: 0 });
                  }
                }}
                disabled={controlsDisabled}
              />

              {lpfEnabled ? (
                <Slider
                  label="Frequency"
                  value={settings.syncLpfHz}
                  min={0}
                  max={200}
                  step={1}
                  defaultValue={50}
                  precision={0}
                  unit=" Hz"
                  disabled={controlsDisabled}
                  onChange={(syncLpfHz) => {
                    if (syncLpfHz > 0) lastLpfHzRef.current = syncLpfHz;
                    onSettingsChange({ syncLpfHz });
                  }}
                />
              ) : null}

              <Switch
                label="Show detected features"
                checked={settings.showFeatures}
                onCheckedChange={(showFeatures) => onSettingsChange({ showFeatures })}
                disabled={controlsDisabled}
              />

              <Switch
                label="Show optical flow"
                checked={settings.showOpticalFlow}
                onCheckedChange={(showOpticalFlow) => onSettingsChange({ showOpticalFlow })}
                disabled={controlsDisabled}
              />
            </div>
          </div>
        </CollapsibleSection>
      </div>
    </CollapsibleSection>
  );
}

export default SynchronizationCard;
