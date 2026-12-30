// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import {
  Aperture,
  FileCode,
  FilmSlate,
  Trash,
  UploadSimple,
  Waveform,
} from '@phosphor-icons/react';
import type {
  IntegrationMethod,
  LensProfileSummary,
  O4Diagnostics,
  OpticalCorrectionInfo,
  OpticalCorrectionProgress,
  OutputProjection,
  StabilizationParams,
  VideoSummary,
} from '../../contracts/types';
import {
  Button,
  CollapsibleSection,
  SegmentedToggle,
  Select,
  Slider,
  Switch,
  TextInput,
} from '@/ui';
import type { SegmentedOption, SelectOption } from '@/ui';
import { LensCombobox } from '../controls/LensCombobox';
import {
  ImpulseGlitchControls,
  formatGlitchStatusHint,
} from './ImpulseGlitchControls';
import { OpticalCorrectionControls } from './OpticalCorrectionControls';
import {
  formatBytes,
  formatFps,
  formatResolution,
  formatTimecode,
} from '../controls/format';

export interface LeftInspectorProps {
  video: VideoSummary | null;
  params: StabilizationParams;
  onParamsChange: (patch: Partial<StabilizationParams>) => void;
  selectedLens: LensProfileSummary | null;
  onSelectLens: (profile: LensProfileSummary) => void;
  onSearchLens: (query: string) => Promise<LensProfileSummary[]>;
  onLoadExternalGyro: (file: File) => void;
  onExportProjectJson: () => void;
  externalGyroName?: string | null;
  exportingProject?: boolean;
  onLoadCustomLensJson?: (file: File) => void;
  onClearLensProfile?: () => void;
  o4Diagnostics?: O4Diagnostics | null;
  selectedSpikeMs?: number | null;
  showUnscrubbedGhost?: boolean;
  onToggleUnscrubbedGhost?: (show: boolean) => void;
  onSeekToSpike?: (timestampMs: number) => void;
  opticalInfo?: OpticalCorrectionInfo | null;
  opticalAnalyzing?: boolean;
  opticalProgress?: OpticalCorrectionProgress | null;
  opticalStrength?: number;
  opticalPerFrame?: boolean;
  onStartOpticalCorrection?: () => void;
  onCancelOpticalCorrection?: () => void;
  onToggleOpticalEnabled?: (enabled: boolean) => void;
  onChangeOpticalStrength?: (strength: number) => void;
  onChangeOpticalPerFrame?: (perFrame: boolean) => void;
  onClearOpticalCorrection?: () => void;
  focusSection?: { id: string; seq: number } | null;
  className?: string;
}

const PROJECTION_OPTIONS: ReadonlyArray<SelectOption<OutputProjection>> = [
  { value: 'automatic', label: 'Automatic' },
  { value: 'rectilinear', label: 'Rectilinear' },
  { value: 'stereographic', label: 'Stereographic' },
  { value: 'equidistant', label: 'Equidistant' },
  { value: 'equisolid', label: 'Equisolid angle' },
  { value: 'orthographic', label: 'Orthographic' },
];

const INTEGRATION_OPTIONS: ReadonlyArray<SelectOption<IntegrationMethod>> = [
  { value: 'none', label: 'Built-in quaternions' },
  { value: 'complementary', label: 'Complementary' },
  { value: 'vqf', label: 'VQF' },
  { value: 'simple_gyro', label: 'Simple gyro' },
  { value: 'simple_gyro_accel', label: 'Simple gyro + accel' },
  { value: 'mahony', label: 'Mahony' },
  { value: 'madgwick', label: 'Madgwick' },
];

const ROTATION_OPTIONS: ReadonlyArray<SegmentedOption<string>> = [
  { value: '0', label: '0°' },
  { value: '90', label: '90°' },
  { value: '180', label: '180°' },
  { value: '270', label: '270°' },
];

const GYRO_ACCEPT =
  '.gcsv,.bbl,.bfl,.csv,.txt,.json,.mp4,.mov,.insv,.360,.log,.bin';

function InfoRow({
  label,
  children,
  title,
}: {
  label: string;
  children: ReactNode;
  title?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-[3px]">
      <dt className="shrink-0 text-[11px] leading-tight text-ink-2">{label}</dt>
      <dd
        className="gf-mono min-w-0 truncate text-right text-[11px] leading-tight tabular-nums text-ink"
        title={title}
      >
        {children}
      </dd>
    </div>
  );
}

function Presence({ on }: { on: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        aria-hidden="true"
        className={
          on
            ? 'inline-block h-1.5 w-1.5 rounded-full bg-ink'
            : 'inline-block h-1.5 w-1.5 rounded-full border border-ink-3'
        }
      />
      {on ? 'Present' : 'None'}
    </span>
  );
}

function ImuOrientationField({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value.toUpperCase());
  const valid = /^[XYZxyz]{3}$/.test(draft);

  useEffect(() => {
    setDraft(value.toUpperCase());
  }, [value]);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-3">
        <label
          htmlFor={id}
          className="select-none text-[11px] font-medium leading-none text-ink-2"
        >
          IMU orientation
        </label>
        <TextInput
          id={id}
          type="text"
          value={draft}
          maxLength={3}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="characters"
          placeholder="XYZ"
          aria-invalid={!valid || undefined}
          title="Orientation axes, e.g. XYZ"
          mono
          onChange={(e) => {
            const next = e.target.value.toUpperCase();
            setDraft(next);
            if (/^[XYZ]{3}$/.test(next)) onChange(next);
          }}
          onBlur={() => {
            if (!/^[XYZ]{3}$/.test(draft)) setDraft(value.toUpperCase());
          }}
          className={[
            'h-7 w-[64px] shrink-0 px-1.5 text-center text-[11px] uppercase leading-none tracking-[0.14em]',
            valid ? 'border-hairline focus:border-hairline-strong' : 'border-hairline-strong',
          ].join(' ')}
        />
      </div>
      {!valid ? (
        <span className="text-[10px] leading-snug text-ink-3">
          Use three axes — X, Y, Z.
        </span>
      ) : null}
    </div>
  );
}

export function LeftInspector({
  video,
  params,
  onParamsChange,
  selectedLens,
  onSelectLens,
  onSearchLens,
  onLoadExternalGyro,
  externalGyroName = null,
  onLoadCustomLensJson,
  onClearLensProfile,
  o4Diagnostics = null,
  selectedSpikeMs = null,
  showUnscrubbedGhost = true,
  onToggleUnscrubbedGhost,
  onSeekToSpike,
  opticalInfo = null,
  opticalAnalyzing = false,
  opticalProgress = null,
  opticalStrength = 0.5,
  opticalPerFrame = false,
  onStartOpticalCorrection,
  onCancelOpticalCorrection,
  onToggleOpticalEnabled,
  onChangeOpticalStrength,
  onChangeOpticalPerFrame,
  onClearOpticalCorrection,
  focusSection = null,
  className,
}: LeftInspectorProps) {
  const gyroInputRef = useRef<HTMLInputElement>(null);
  const lensJsonInputRef = useRef<HTMLInputElement>(null);
  const disabled = video === null;
  const [videoOpen, setVideoOpen] = useState(true);
  const [lensOpen, setLensOpen] = useState(true);
  const [motionOpen, setMotionOpen] = useState(true);

  useEffect(() => {
    if (!focusSection) return;
    if (focusSection.id === 'video-info') setVideoOpen(true);
    else if (focusSection.id === 'lens-profile') setLensOpen(true);
    else if (focusSection.id === 'motion-data') setMotionOpen(true);
    else return;
    window.requestAnimationFrame(() => {
      document
        .getElementById(`gf-section-${focusSection.id}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }, [focusSection]);

  const glitchStatusHint = formatGlitchStatusHint(
    o4Diagnostics,
    video,
    params.o4GyroScrubEnabled
  );

  const handleGyroFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) onLoadExternalGyro(file);
  };

  const handleLensJsonFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) onLoadCustomLensJson?.(file);
  };

  const normRotation = ((Math.round(params.videoRotationDeg) % 360) + 360) % 360;
  const rotationValue = ['0', '90', '180', '270'].includes(String(normRotation))
    ? String(normRotation)
    : '';

  return (
    <div
      className={[
        'flex h-full w-full flex-col gap-2 overflow-y-auto overscroll-contain bg-transparent px-2 pb-3 pt-0.5',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <CollapsibleSection
        id="gf-section-video-info"
        title="Video information"
        icon={<FilmSlate size={14} aria-hidden="true" />}
        open={videoOpen}
        onOpenChange={setVideoOpen}
      >
        {video ? (
          <div className="flex flex-col gap-2.5">
            <dl className="flex flex-col">
              <InfoRow label="File name" title={video.filename}>
                {video.filename}
              </InfoRow>
              <InfoRow label="Detected camera" title={video.cameraModel ?? undefined}>
                {video.cameraModel ?? '—'}
              </InfoRow>
              <InfoRow label="Dimensions">
                {formatResolution(video.width, video.height)}
              </InfoRow>
              <InfoRow label="Duration">{formatTimecode(video.durationMs)}</InfoRow>
              <InfoRow label="Frame rate">{formatFps(video.fps)} fps</InfoRow>
              <InfoRow label="Codec" title={video.codec}>
                {video.codec}
              </InfoRow>
              <InfoRow label="Size">{formatBytes(video.sizeBytes)}</InfoRow>
              <InfoRow label="Audio">
                <Presence on={Boolean(video.hasAudio)} />
              </InfoRow>
              <InfoRow label="Contains gyro">
                <Presence on={video.hasEmbeddedGyro} />
              </InfoRow>
            </dl>

            <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
              <SegmentedToggle
                label="Rotation"
                options={ROTATION_OPTIONS}
                value={rotationValue}
                onChange={(next) => onParamsChange({ videoRotationDeg: Number(next) })}
                disabled={disabled}
              />
              <Slider
                label="Fine rotation"
                value={params.videoRotationDeg}
                min={-360}
                max={360}
                step={1}
                defaultValue={0}
                precision={0}
                unit="°"
                disabled={disabled}
                onChange={(videoRotationDeg) => onParamsChange({ videoRotationDeg })}
              />
            </div>
          </div>
        ) : (
          <p className="text-[11px] leading-snug text-ink-3">No clip loaded.</p>
        )}
      </CollapsibleSection>

      <CollapsibleSection
        id="gf-section-lens-profile"
        title="Lens profile"
        icon={<Aperture size={14} aria-hidden="true" />}
        open={lensOpen}
        onOpenChange={setLensOpen}
      >
        <div className="flex flex-col gap-2.5">
          <LensCombobox
            selected={selectedLens}
            onSelect={onSelectLens}
            onSearch={onSearchLens}
            disabled={disabled}
          />

          <div className="flex items-center gap-1.5">
            <input
              ref={lensJsonInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              tabIndex={-1}
              aria-hidden="true"
              onChange={handleLensJsonFile}
            />
            <Button
              variant="secondary"
              size="sm"
              className="flex-1 text-[10.5px]"
              onClick={() => lensJsonInputRef.current?.click()}
              disabled={disabled || !onLoadCustomLensJson}
            >
              <FileCode size={11} aria-hidden="true" />
              Open .json
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="flex-1 text-[10.5px]"
              onClick={() => onClearLensProfile?.()}
              disabled={disabled || !selectedLens || !onClearLensProfile}
            >
              <Trash size={11} aria-hidden="true" />
              Clear
            </Button>
          </div>

          {selectedLens ? (
            <dl className="flex flex-col rounded-[7px] border border-hairline bg-control px-2.5 py-1.5">
              <InfoRow
                label="Camera"
                title={`${selectedLens.cameraBrand} ${selectedLens.cameraModel}`}
              >
                {selectedLens.cameraBrand} {selectedLens.cameraModel}
              </InfoRow>
              <InfoRow label="Lens" title={selectedLens.lensModel}>
                {selectedLens.lensModel}
              </InfoRow>
              <InfoRow label="Aspect">{selectedLens.aspectRatio}</InfoRow>
              <InfoRow label="Source">
                {selectedLens.isOfficial ? 'Official' : 'Community'}
              </InfoRow>
            </dl>
          ) : (
            <p className="text-[10.5px] leading-snug text-ink-3">
              Select a calibration profile for your camera and lens.
            </p>
          )}

          <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
            <Select
              label="Output projection"
              value={params.outputProjection}
              options={PROJECTION_OPTIONS}
              onValueChange={(outputProjection) => onParamsChange({ outputProjection })}
              disabled={disabled}
              size="sm"
            />
            <Switch
              label="Underwater (1.333×)"
              checked={params.underwater}
              onCheckedChange={(underwater) => onParamsChange({ underwater })}
              disabled={disabled}
            />
          </div>
        </div>
      </CollapsibleSection>

      <CollapsibleSection
        id="gf-section-motion-data"
        title="Motion data"
        icon={<Waveform size={14} aria-hidden="true" />}
        open={motionOpen}
        onOpenChange={setMotionOpen}
      >
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-1.5">
            <input
              ref={gyroInputRef}
              type="file"
              accept={GYRO_ACCEPT}
              className="hidden"
              tabIndex={-1}
              aria-hidden="true"
              onChange={handleGyroFile}
            />
            <Button
              variant="secondary"
              size="md"
              className="w-full"
              onClick={() => gyroInputRef.current?.click()}
              disabled={disabled}
            >
              <UploadSimple size={13} aria-hidden="true" />
              Open file
            </Button>

            {video || externalGyroName ? (
              <dl className="mt-0.5 flex flex-col rounded-[7px] border border-hairline bg-control px-2.5 py-1.5">
                <InfoRow
                  label="File"
                  title={externalGyroName ?? (video?.hasEmbeddedGyro ? 'Embedded gyro stream' : undefined)}
                >
                  {externalGyroName ?? (video?.hasEmbeddedGyro ? 'Embedded' : '—')}
                </InfoRow>
                <InfoRow label="Format" title={video?.detectedFormat ?? undefined}>
                  {video?.detectedFormat ?? '—'}
                </InfoRow>
              </dl>
            ) : null}
          </div>

          <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
            <Switch
              label="Low pass filter"
              checked={params.lowPassFilterEnabled}
              onCheckedChange={(lowPassFilterEnabled) =>
                onParamsChange({ lowPassFilterEnabled })
              }
              disabled={disabled}
            />
            {params.lowPassFilterEnabled ? (
              <Slider
                label="Frequency"
                value={params.lowPassFilterHz}
                min={1}
                max={250}
                step={1}
                defaultValue={50}
                precision={0}
                unit=" Hz"
                disabled={disabled}
                onChange={(lowPassFilterHz) => onParamsChange({ lowPassFilterHz })}
              />
            ) : null}

            <Switch
              label="Median filter"
              checked={params.medianFilterEnabled}
              onCheckedChange={(medianFilterEnabled) =>
                onParamsChange({ medianFilterEnabled })
              }
              disabled={disabled}
            />
            {params.medianFilterEnabled ? (
              <Slider
                label="Samples"
                value={params.medianFilterSamples}
                min={1}
                max={31}
                step={2}
                defaultValue={5}
                precision={0}
                unit=" samples"
                disabled={disabled}
                onChange={(medianFilterSamples) => onParamsChange({ medianFilterSamples })}
              />
            ) : null}

            <div className="flex flex-col gap-1.5">
              <Switch
                label="Impulse glitch filter"
                checked={params.o4GyroScrubEnabled}
                onCheckedChange={(o4GyroScrubEnabled) =>
                  onParamsChange({ o4GyroScrubEnabled })
                }
                disabled={disabled}
              />
              {glitchStatusHint ? (
                <span className="gf-mono text-[10px] leading-snug tabular-nums text-ink-3">
                  {glitchStatusHint}
                </span>
              ) : null}
              {params.o4GyroScrubEnabled ? (
                <ImpulseGlitchControls
                  disabled={disabled}
                  diagnostics={o4Diagnostics}
                  params={params}
                  onParamsChange={onParamsChange}
                  selectedSpikeMs={selectedSpikeMs}
                  onSeekToSpike={onSeekToSpike ?? (() => {})}
                  showUnscrubbedGhost={showUnscrubbedGhost}
                  onToggleUnscrubbedGhost={onToggleUnscrubbedGhost ?? (() => {})}
                />
              ) : null}
            </div>
          </div>

          <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
            <OpticalCorrectionControls
              disabled={disabled}
              info={opticalInfo}
              analyzing={opticalAnalyzing}
              progress={opticalProgress}
              strength={opticalStrength}
              perFrame={opticalPerFrame}
              onStartAnalyze={onStartOpticalCorrection ?? (() => {})}
              onCancelAnalyze={onCancelOpticalCorrection ?? (() => {})}
              onToggleEnabled={onToggleOpticalEnabled ?? (() => {})}
              onChangeStrength={onChangeOpticalStrength ?? (() => {})}
              onChangePerFrame={onChangeOpticalPerFrame ?? (() => {})}
              onClear={onClearOpticalCorrection ?? (() => {})}
            />
          </div>

          <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
            <Switch
              label="IMU rotation"
              checked={params.imuRotationEnabled}
              onCheckedChange={(imuRotationEnabled) =>
                onParamsChange({ imuRotationEnabled })
              }
              disabled={disabled}
            />
            {params.imuRotationEnabled ? (
              <div className="flex flex-col gap-2.5">
                <Slider
                  label="Pitch"
                  value={params.imuRotationPitch}
                  min={-360}
                  max={360}
                  step={1}
                  defaultValue={0}
                  precision={0}
                  unit="°"
                  disabled={disabled}
                  onChange={(imuRotationPitch) => onParamsChange({ imuRotationPitch })}
                />
                <Slider
                  label="Roll"
                  value={params.imuRotationRoll}
                  min={-360}
                  max={360}
                  step={1}
                  defaultValue={0}
                  precision={0}
                  unit="°"
                  disabled={disabled}
                  onChange={(imuRotationRoll) => onParamsChange({ imuRotationRoll })}
                />
                <Slider
                  label="Yaw"
                  value={params.imuRotationYaw}
                  min={-360}
                  max={360}
                  step={1}
                  defaultValue={0}
                  precision={0}
                  unit="°"
                  disabled={disabled}
                  onChange={(imuRotationYaw) => onParamsChange({ imuRotationYaw })}
                />
              </div>
            ) : null}

            <Switch
              label="Gyro bias"
              checked={params.gyroBiasEnabled}
              onCheckedChange={(gyroBiasEnabled) => onParamsChange({ gyroBiasEnabled })}
              disabled={disabled}
            />
            {params.gyroBiasEnabled ? (
              <div className="flex flex-col gap-2.5">
                <Slider
                  label="X"
                  value={params.gyroBiasX}
                  min={-50}
                  max={50}
                  step={0.1}
                  defaultValue={0}
                  precision={2}
                  unit=" °/s"
                  disabled={disabled}
                  onChange={(gyroBiasX) => onParamsChange({ gyroBiasX })}
                />
                <Slider
                  label="Y"
                  value={params.gyroBiasY}
                  min={-50}
                  max={50}
                  step={0.1}
                  defaultValue={0}
                  precision={2}
                  unit=" °/s"
                  disabled={disabled}
                  onChange={(gyroBiasY) => onParamsChange({ gyroBiasY })}
                />
                <Slider
                  label="Z"
                  value={params.gyroBiasZ}
                  min={-50}
                  max={50}
                  step={0.1}
                  defaultValue={0}
                  precision={2}
                  unit=" °/s"
                  disabled={disabled}
                  onChange={(gyroBiasZ) => onParamsChange({ gyroBiasZ })}
                />
              </div>
            ) : null}
          </div>

          <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
            <ImuOrientationField
              value={params.imuOrientation}
              onChange={(imuOrientation) => onParamsChange({ imuOrientation })}
              disabled={disabled}
            />
            <Select
              label="Integration method"
              value={params.integrationMethod}
              options={INTEGRATION_OPTIONS}
              onValueChange={(integrationMethod) => onParamsChange({ integrationMethod })}
              disabled={disabled}
              size="sm"
            />
            <Slider
              label="Gyro offset"
              value={params.gyroOffsetMs}
              min={-5000}
              max={5000}
              step={1}
              defaultValue={0}
              precision={1}
              unit=" ms"
              disabled={disabled}
              onChange={(gyroOffsetMs) => onParamsChange({ gyroOffsetMs })}
            />
          </div>
        </div>
      </CollapsibleSection>
    </div>
  );
}

export default LeftInspector;
