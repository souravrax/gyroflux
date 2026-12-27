// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react';
import {
  ArrowCounterClockwise,
  CubeFocus,
  Faders,
  FileCode,
  Sliders,
} from '@phosphor-icons/react';
import {
  DEFAULT_SYNC_SETTINGS,
  type BackgroundMode,
  type PreviewResolution,
  type ReadoutDirection,
  type StabilizationParams,
  type StabilizationStats,
  type SyncProgress,
  type SyncSettings,
  type VideoSummary,
} from '../../contracts/types';
import {
  Button,
  CollapsibleSection,
  SegmentedToggle,
  Select,
  Slider,
  Switch,
} from '@/ui';
import type { SegmentedOption, SelectOption } from '@/ui';
import { clamp } from '../controls/format';
import { ColorField } from './fields';
import { SynchronizationCard } from './SynchronizationCard';

export interface RightInspectorProps {
  video: VideoSummary | null;
  params: StabilizationParams;
  onParamsChange: (patch: Partial<StabilizationParams>) => void;
  stats?: StabilizationStats | null;
  hasGyro?: boolean;
  hasLens?: boolean;
  syncSettings?: SyncSettings;
  onSyncSettingsChange?: (patch: Partial<SyncSettings>) => void;
  syncing?: boolean;
  syncProgress?: SyncProgress | null;
  syncPoints?: ReadonlyArray<{ timestampMs: number; offsetMs: number; cost?: number }>;
  onStartAutoSync?: () => void;
  onCancelAutoSync?: () => void;
  onClearSyncPoints?: () => void;
  onDeleteSyncPoint?: (timestampMs: number) => void;
  previewResolution: PreviewResolution;
  onPreviewResolutionChange: (resolution: PreviewResolution) => void;
  showSafeArea: boolean;
  onToggleSafeArea: () => void;
  onExportProjectJson: () => void;
  onResetSettings: () => void;
  focusSection?: { id: string; seq: number } | null;
  className?: string;
}

const NOOP = () => {};

type SmoothingSelectValue = 'none' | 'default' | 'plain3d' | 'fixed' | 'optimal';

const SMOOTHING_OPTIONS: ReadonlyArray<SelectOption<SmoothingSelectValue>> = [
  { value: 'none', label: 'No smoothing' },
  { value: 'default', label: 'Default' },
  { value: 'plain3d', label: 'Plain 3D' },
  { value: 'fixed', label: 'Fixed camera' },
  { value: 'optimal', label: 'Optimal path' },
];

const ZOOMING_OPTIONS: ReadonlyArray<SegmentedOption<StabilizationParams['zoomingMethod']>> = [
  { value: 'disabled', label: 'Off' },
  { value: 'dynamic', label: 'Dynamic' },
  { value: 'static', label: 'Static' },
];

const ZOOM_ALGORITHM_OPTIONS: ReadonlyArray<
  SegmentedOption<StabilizationParams['zoomingAlgorithm']>
> = [
  { value: 'gaussian', label: 'Gaussian' },
  { value: 'envelope', label: 'Envelope' },
];

const READOUT_DIRECTION_OPTIONS: ReadonlyArray<SelectOption<ReadoutDirection>> = [
  { value: 'top_to_bottom', label: 'Top → Bottom' },
  { value: 'bottom_to_top', label: 'Bottom → Top' },
  { value: 'left_to_right', label: 'Left → Right' },
  { value: 'right_to_left', label: 'Right → Left' },
];

const BACKGROUND_OPTIONS: ReadonlyArray<SelectOption<BackgroundMode>> = [
  { value: 'solid', label: 'Solid color' },
  { value: 'repeat', label: 'Repeat edge pixels' },
  { value: 'mirror', label: 'Mirror edge pixels' },
  { value: 'margin_feather', label: 'Margin with feather' },
];

const PREVIEW_RESOLUTION_OPTIONS: ReadonlyArray<SelectOption<PreviewResolution>> = [
  { value: 'full', label: 'Full' },
  { value: '2160p', label: '4K' },
  { value: '1080p', label: '1080p' },
  { value: '720p', label: '720p' },
  { value: '480p', label: '480p' },
];

export function RightInspector({
  video,
  params,
  onParamsChange,
  stats = null,
  hasGyro = false,
  hasLens = false,
  syncSettings = DEFAULT_SYNC_SETTINGS,
  onSyncSettingsChange,
  syncing = false,
  syncProgress = null,
  syncPoints = [],
  onStartAutoSync,
  onCancelAutoSync,
  onClearSyncPoints,
  onDeleteSyncPoint,
  previewResolution,
  onPreviewResolutionChange,
  showSafeArea,
  onToggleSafeArea,
  onExportProjectJson,
  onResetSettings,
  focusSection = null,
  className,
}: RightInspectorProps) {
  const disabled = video === null;
  const horizonDisabled = disabled || !params.horizonLockEnabled;
  const hasSyncedQuaternions = params.integrationMethod === 'none';
  const [syncOpen, setSyncOpen] = useState(false);
  const [stabOpen, setStabOpen] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    if (!focusSection) return;
    if (focusSection.id === 'sync') setSyncOpen(true);
    else if (focusSection.id === 'stabilization') setStabOpen(true);
    else if (focusSection.id === 'advanced') setAdvancedOpen(true);
    else return;
    window.requestAnimationFrame(() => {
      document
        .getElementById(`gf-section-${focusSection.id}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }, [focusSection]);

  const smoothingValue: SmoothingSelectValue =
    params.smoothingMethod === 'per_axis' ? 'default' : params.smoothingMethod;

  return (
    <div
      className={[
        'flex h-full w-full flex-col gap-2 overflow-y-auto overscroll-contain bg-transparent px-2 pb-3 pt-0.5',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <SynchronizationCard
        id="gf-section-sync"
        open={syncOpen}
        onOpenChange={setSyncOpen}
        disabled={disabled}
        hasGyro={hasGyro}
        hasLens={hasLens}
        hasSyncedQuaternions={hasSyncedQuaternions}
        settings={syncSettings}
        onSettingsChange={onSyncSettingsChange ?? NOOP}
        syncing={syncing}
        progress={syncProgress}
        syncPoints={syncPoints}
        onStartAutoSync={onStartAutoSync ?? NOOP}
        onCancelAutoSync={onCancelAutoSync ?? NOOP}
        onClearSyncPoints={onClearSyncPoints ?? NOOP}
        onDeleteSyncPoint={onDeleteSyncPoint}
      />

      <CollapsibleSection
        id="gf-section-stabilization"
        title="Stabilization"
        icon={<CubeFocus size={14} aria-hidden="true" />}
        open={stabOpen}
        onOpenChange={setStabOpen}
      >
        <div className="flex flex-col gap-3">
          <Switch
            label="Enable stabilization"
            checked={params.enabled}
            onCheckedChange={(enabled) => onParamsChange({ enabled })}
            disabled={disabled}
          />

          <Select
            label="Smoothing method"
            value={smoothingValue}
            options={SMOOTHING_OPTIONS}
            onValueChange={(smoothingMethod) => onParamsChange({ smoothingMethod })}
            disabled={disabled}
            size="sm"
          />

          {params.smoothingMethod !== 'none' ? (
            <div className="flex flex-col gap-2.5">
              <Switch
                label="Per axis"
                checked={params.perAxis}
                onCheckedChange={(perAxis) => onParamsChange({ perAxis })}
                disabled={disabled}
              />
              {params.perAxis ? (
                <div className="flex flex-col gap-2.5">
                  <Slider
                    label="Pitch"
                    value={params.smoothnessPitch * 100}
                    min={0}
                    max={100}
                    step={1}
                    defaultValue={50}
                    precision={0}
                    unit="%"
                    disabled={disabled}
                    onChange={(next) =>
                      onParamsChange({ smoothnessPitch: clamp(next / 100, 0, 1) })
                    }
                  />
                  <Slider
                    label="Yaw"
                    value={params.smoothnessYaw * 100}
                    min={0}
                    max={100}
                    step={1}
                    defaultValue={50}
                    precision={0}
                    unit="%"
                    disabled={disabled}
                    onChange={(next) =>
                      onParamsChange({ smoothnessYaw: clamp(next / 100, 0, 1) })
                    }
                  />
                  <Slider
                    label="Roll"
                    value={params.smoothnessRoll * 100}
                    min={0}
                    max={100}
                    step={1}
                    defaultValue={50}
                    precision={0}
                    unit="%"
                    disabled={disabled}
                    onChange={(next) =>
                      onParamsChange({ smoothnessRoll: clamp(next / 100, 0, 1) })
                    }
                  />
                </div>
              ) : (
                <Slider
                  label="Smoothness"
                  value={params.smoothness * 100}
                  min={0}
                  max={100}
                  step={1}
                  defaultValue={50}
                  precision={0}
                  unit="%"
                  disabled={disabled}
                  onChange={(next) =>
                    onParamsChange({ smoothness: clamp(next / 100, 0, 1) })
                  }
                />
              )}

              {params.smoothingMethod === 'default' ? (
                <Switch
                  label="Second smoothing pass"
                  checked={params.secondPass}
                  onCheckedChange={(secondPass) => onParamsChange({ secondPass })}
                  disabled={disabled}
                />
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-col gap-2.5 border-t border-hairline pt-3">
            <Switch
              label="Lock horizon"
              checked={params.horizonLockEnabled}
              onCheckedChange={(horizonLockEnabled) => onParamsChange({ horizonLockEnabled })}
              disabled={disabled}
            />
            {params.horizonLockEnabled ? (
              <div className="flex flex-col gap-2.5">
                <Slider
                  label="Lock amount"
                  value={params.horizonLockAmount}
                  min={0}
                  max={100}
                  step={1}
                  defaultValue={100}
                  precision={0}
                  unit="%"
                  disabled={horizonDisabled || params.horizonAutoLock}
                  onChange={(horizonLockAmount) => onParamsChange({ horizonLockAmount })}
                />
                <Slider
                  label="Roll angle"
                  value={params.horizonRollDeg}
                  min={-180}
                  max={180}
                  step={1}
                  defaultValue={0}
                  precision={0}
                  unit="°"
                  disabled={horizonDisabled}
                  onChange={(horizonRollDeg) => onParamsChange({ horizonRollDeg })}
                />
                <Switch
                  label="Lock pitch angle"
                  checked={params.horizonLockPitchEnabled}
                  onCheckedChange={(horizonLockPitchEnabled) =>
                    onParamsChange({ horizonLockPitchEnabled })
                  }
                  disabled={horizonDisabled}
                />
                {params.horizonLockPitchEnabled ? (
                  <Slider
                    label="Pitch angle"
                    value={params.horizonLockPitchDeg}
                    min={-90}
                    max={90}
                    step={1}
                    defaultValue={0}
                    precision={0}
                    unit="°"
                    disabled={horizonDisabled}
                    onChange={(horizonLockPitchDeg) =>
                      onParamsChange({ horizonLockPitchDeg })
                    }
                  />
                ) : null}
                <Switch
                  label="Automatic lock"
                  checked={params.horizonAutoLock}
                  onCheckedChange={(horizonAutoLock) => onParamsChange({ horizonAutoLock })}
                  disabled={horizonDisabled}
                />
                {params.horizonAutoLock ? (
                  <div className="flex flex-col gap-2.5">
                    <Slider
                      label="Turn threshold"
                      value={params.turnThreshold}
                      min={0}
                      max={50}
                      step={0.5}
                      defaultValue={5}
                      precision={1}
                      unit=" °/s"
                      disabled={horizonDisabled}
                      onChange={(turnThreshold) => onParamsChange({ turnThreshold })}
                    />
                    <Slider
                      label="Turn smoothness"
                      value={params.turnSmoothnessMs}
                      min={0}
                      max={2000}
                      step={10}
                      defaultValue={500}
                      precision={0}
                      unit=" ms"
                      disabled={horizonDisabled}
                      onChange={(turnSmoothnessMs) =>
                        onParamsChange({ turnSmoothnessMs })
                      }
                    />
                    <Slider
                      label="Turn multiplier"
                      value={params.turnMultiplier}
                      min={0}
                      max={2}
                      step={0.05}
                      defaultValue={1}
                      precision={2}
                      unit="×"
                      disabled={horizonDisabled}
                      onChange={(turnMultiplier) => onParamsChange({ turnMultiplier })}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {stats ? (
            <div className="gf-mono flex flex-col gap-1 rounded-[7px] border border-hairline bg-control px-2.5 py-2 text-[10.5px] leading-none tabular-nums text-ink-2">
              <span>
                Max rotation: P {stats.maxPitchDeg.toFixed(1)}° · Y{' '}
                {stats.maxYawDeg.toFixed(1)}° · R {stats.maxRollDeg.toFixed(1)}°
              </span>
              <span>Max zoom: {stats.maxZoomPercent.toFixed(1)}%</span>
            </div>
          ) : null}

          <div className="flex flex-col gap-2.5 border-t border-hairline pt-3">
            <SegmentedToggle
              label="Zooming mode"
              options={ZOOMING_OPTIONS}
              value={params.zoomingMethod}
              onChange={(zoomingMethod) => onParamsChange({ zoomingMethod })}
              disabled={disabled}
            />
            {params.zoomingMethod !== 'disabled' ? (
              <Slider
                label="Zoom limit"
                value={params.zoomLimitPercent}
                min={110}
                max={300}
                step={1}
                defaultValue={130}
                precision={0}
                unit="%"
                disabled={disabled}
                onChange={(zoomLimitPercent) => onParamsChange({ zoomLimitPercent })}
              />
            ) : null}
            {params.zoomingMethod === 'dynamic' ? (
              <Slider
                label="Zooming speed"
                value={params.adaptiveZoom}
                min={0.1}
                max={15}
                step={0.1}
                defaultValue={4}
                precision={1}
                unit=" s"
                disabled={disabled}
                onChange={(adaptiveZoom) => onParamsChange({ adaptiveZoom })}
              />
            ) : null}
          </div>

          <div className="border-t border-hairline pt-3">
            <Slider
              label="Lens correction"
              value={params.lensCorrectionAmount * 100}
              min={0}
              max={100}
              step={1}
              defaultValue={100}
              precision={0}
              unit="%"
              disabled={disabled}
              onChange={(next) =>
                onParamsChange({ lensCorrectionAmount: clamp(next / 100, 0, 1) })
              }
            />
          </div>

          <CollapsibleSection
            title="Advanced"
            icon={<Sliders size={13} aria-hidden="true" />}
            defaultOpen={false}
            nested
          >
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-col gap-1.5">
                  <Slider
                    label="FOV"
                    value={params.fov}
                    min={0.1}
                    max={3}
                    step={0.01}
                    defaultValue={1}
                    precision={2}
                    unit="×"
                    disabled={disabled}
                    onChange={(fov) => onParamsChange({ fov })}
                  />
                  {params.fov > 1.0001 ? (
                    <p className="text-[10px] leading-snug text-ink-3">
                      Above 1.00× reveals more of the source frame.
                    </p>
                  ) : null}
                </div>

                <Slider
                  label="Rolling shutter"
                  value={params.frameReadoutTimeMs}
                  min={0}
                  max={40}
                  step={0.05}
                  defaultValue={0}
                  precision={2}
                  unit=" ms"
                  disabled={disabled}
                  onChange={(frameReadoutTimeMs) =>
                    onParamsChange({ frameReadoutTimeMs })
                  }
                />
                <Select
                  label="Readout direction"
                  value={params.frameReadoutDirection}
                  options={READOUT_DIRECTION_OPTIONS}
                  onValueChange={(frameReadoutDirection) =>
                    onParamsChange({ frameReadoutDirection })
                  }
                  disabled={disabled}
                  size="sm"
                />

                <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
                  <Slider
                    label="Video speed"
                    value={params.videoSpeed * 100}
                    min={10}
                    max={1000}
                    step={1}
                    defaultValue={100}
                    precision={0}
                    unit="%"
                    disabled={disabled}
                    onChange={(next) =>
                      onParamsChange({ videoSpeed: clamp(next / 100, 0.1, 10) })
                    }
                  />
                  <Switch
                    label="Link with smoothing"
                    checked={params.videoSpeedAffectsSmoothing}
                    onCheckedChange={(videoSpeedAffectsSmoothing) =>
                      onParamsChange({ videoSpeedAffectsSmoothing })
                    }
                    disabled={disabled}
                  />
                  <Switch
                    label="Link with zooming"
                    checked={params.videoSpeedAffectsZooming}
                    onCheckedChange={(videoSpeedAffectsZooming) =>
                      onParamsChange({ videoSpeedAffectsZooming })
                    }
                    disabled={disabled}
                  />
                </div>

                <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
                  <SegmentedToggle
                    label="Zooming method"
                    options={ZOOM_ALGORITHM_OPTIONS}
                    value={params.zoomingAlgorithm}
                    onChange={(zoomingAlgorithm) => onParamsChange({ zoomingAlgorithm })}
                    disabled={disabled}
                  />
                  <Slider
                    label="Zoom limit iterations"
                    value={params.zoomLimitIterations}
                    min={1}
                    max={15}
                    step={1}
                    defaultValue={5}
                    precision={0}
                    disabled={disabled}
                    onChange={(zoomLimitIterations) =>
                      onParamsChange({ zoomLimitIterations })
                    }
                  />
                </div>

                <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
                  <span className="gf-label select-none">Additional 3D rotation</span>
                  <Slider
                    label="Pitch"
                    value={params.additionalRotationPitch}
                    min={-180}
                    max={180}
                    step={1}
                    defaultValue={0}
                    precision={0}
                    unit="°"
                    disabled={disabled}
                    onChange={(additionalRotationPitch) =>
                      onParamsChange({ additionalRotationPitch })
                    }
                  />
                  <Slider
                    label="Yaw"
                    value={params.additionalRotationYaw}
                    min={-180}
                    max={180}
                    step={1}
                    defaultValue={0}
                    precision={0}
                    unit="°"
                    disabled={disabled}
                    onChange={(additionalRotationYaw) =>
                      onParamsChange({ additionalRotationYaw })
                    }
                  />
                  <Slider
                    label="Roll"
                    value={params.additionalRotationRoll}
                    min={-180}
                    max={180}
                    step={1}
                    defaultValue={0}
                    precision={0}
                    unit="°"
                    disabled={disabled}
                    onChange={(additionalRotationRoll) =>
                      onParamsChange({ additionalRotationRoll })
                    }
                  />
                </div>
              </div>
          </CollapsibleSection>
        </div>
      </CollapsibleSection>

      <CollapsibleSection
        id="gf-section-advanced"
        title="Advanced"
        icon={<Faders size={14} aria-hidden="true" />}
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
      >
        <div className="flex flex-col gap-3">
          <Select
            label="Preview resolution"
            value={previewResolution}
            options={PREVIEW_RESOLUTION_OPTIONS}
            onValueChange={onPreviewResolutionChange}
            size="sm"
          />

          <div className="flex flex-col gap-2.5">
            <Select
              label="Background mode"
              value={params.backgroundMode}
              options={BACKGROUND_OPTIONS}
              onValueChange={(backgroundMode) => onParamsChange({ backgroundMode })}
              disabled={disabled}
              size="sm"
            />
            {params.backgroundMode === 'solid' ? (
              <ColorField
                label="Render background"
                value={params.backgroundColor}
                onChange={(backgroundColor) => onParamsChange({ backgroundColor })}
                disabled={disabled}
              />
            ) : null}
            {params.backgroundMode === 'margin_feather' ? (
              <div className="flex flex-col gap-2.5">
                <Slider
                  label="Margin"
                  value={params.backgroundMargin * 100}
                  min={0}
                  max={50}
                  step={1}
                  defaultValue={20}
                  precision={0}
                  unit="%"
                  disabled={disabled}
                  onChange={(next) =>
                    onParamsChange({ backgroundMargin: clamp(next / 100, 0, 0.5) })
                  }
                />
                <Slider
                  label="Feather"
                  value={params.backgroundMarginFeather * 100}
                  min={0}
                  max={50}
                  step={1}
                  defaultValue={5}
                  precision={0}
                  unit="%"
                  disabled={disabled}
                  onChange={(next) =>
                    onParamsChange({
                      backgroundMarginFeather: clamp(next / 100, 0, 0.5),
                    })
                  }
                />
              </div>
            ) : null}
          </div>

          <div className="flex flex-col gap-2.5 border-t border-hairline pt-3">
            <Switch
              label="Safe area guide"
              checked={showSafeArea}
              onCheckedChange={onToggleSafeArea}
              disabled={disabled}
            />
            <Switch
              label="FOV overview"
              checked={params.fovOverview}
              onCheckedChange={(fovOverview) => onParamsChange({ fovOverview })}
              disabled={disabled}
            />
          </div>

          <div className="flex flex-col gap-2 border-t border-hairline pt-3">
            <Button
              variant="secondary"
              size="md"
              className="w-full"
              onClick={onExportProjectJson}
              disabled={disabled}
            >
              <FileCode size={13} aria-hidden="true" />
              Export .gyroflow project
            </Button>
            <Button
              variant="secondary"
              size="md"
              className="w-full"
              onClick={onResetSettings}
              disabled={disabled}
            >
              <ArrowCounterClockwise size={13} aria-hidden="true" />
              Reset all settings
            </Button>
          </div>
        </div>
      </CollapsibleSection>
    </div>
  );
}

export default RightInspector;
