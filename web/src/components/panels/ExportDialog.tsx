// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useId, useMemo, useState } from 'react';
import {
  DownloadSimple,
  FileCode,
  GearSix,
  Info,
  LockSimple,
  LockSimpleOpen,
  Sliders,
  WarningCircle,
} from '@phosphor-icons/react';
import type {
  ExportBitrateMode,
  ExportCodec,
  ExportLatencyMode,
  ExportOptions,
  ExportProgress,
  StabilizationStats,
  VideoSummary,
} from '../../contracts/types';
import type { WebGpuRenderingDevice } from '../../gpu';
import {
  getExportFormatSpec,
  probeEncoderSupport,
  type EncoderProbeResult,
} from '../../media';
import {
  Button,
  CollapsibleSection,
  ModalDialog,
  NumberInput,
  Popover,
  Progress,
  SegmentedTabs,
  SegmentedToggle,
  Select,
  Slider,
  Switch,
  TextInput,
  Tooltip,
} from '@/ui';
import type { SegmentedOption, SegmentedTabItem, SelectOption } from '@/ui';
import {
  clamp,
  formatEta,
  formatFps,
  formatResolution,
  formatTimecode,
} from '../controls/format';
import {
  AUDIO_CODEC_OPTIONS,
  CODEC_OPTIONS,
  INTERPOLATION_OPTIONS,
  OUTPUT_SIZE_PRESETS_BY_ASPECT,
  roundEven,
  type AspectPresetTab,
  type OutputSizePresetItem,
} from './fields';

export interface ExportDialogProps {
  open: boolean;
  onClose: () => void;
  options: ExportOptions;
  onOptionsChange: (patch: Partial<ExportOptions>) => void;
  onExport: () => void;
  onExportProjectJson?: () => void;
  onCancel: () => void;
  exporting: boolean;
  progress: ExportProgress | null;
  source?: VideoSummary | null;
  stats?: StabilizationStats | null;
  videoSpeed?: number;
  videoRotationDeg?: number;
  renderingDevices?: ReadonlyArray<WebGpuRenderingDevice>;
  error?: string | null;
}

const STAGE_LABEL: Record<ExportProgress['stage'], string> = {
  preparing: 'Preparing',
  encoding: 'Encoding',
  muxing: 'Muxing',
  done: 'Complete',
  cancelled: 'Cancelled',
  error: 'Failed',
};

const ASPECT_TABS: ReadonlyArray<SegmentedTabItem<AspectPresetTab>> = [
  { value: '16:9', label: '16:9' },
  { value: '17:9', label: '17:9' },
  { value: '9:16', label: '9:16' },
  { value: '4:3', label: '4:3' },
  { value: '1:1', label: '1:1' },
];

const BITRATE_MODE_OPTIONS: ReadonlyArray<SegmentedOption<ExportBitrateMode>> = [
  { value: 'variable', label: 'Variable' },
  { value: 'constant', label: 'Constant' },
];

const LATENCY_MODE_OPTIONS: ReadonlyArray<SegmentedOption<ExportLatencyMode>> = [
  { value: 'quality', label: 'Quality' },
  { value: 'realtime', label: 'Realtime' },
];

function floorEven(value: number): number {
  if (!Number.isFinite(value) || value < 2) return 2;
  const rounded = Math.round(value);
  return Math.max(2, rounded % 2 !== 0 ? rounded - 1 : rounded);
}

function buildOutputPreviewName(
  filename: string | undefined,
  options: ExportOptions,
): string {
  const base = (filename ?? 'video.mp4').replace(/\.[^/.]+$/, '') || 'video';
  const suffix = options.fileSuffix.trim();
  const spec = getExportFormatSpec(options.codec);
  if (spec.id === 'exr_sequence') return `${base}${suffix}_00001.exr`;
  if (spec.id === 'png_sequence') return `${base}${suffix}_00001.png`;
  const ext =
    spec.extension === '.mp4' &&
    options.preserveOtherTracks &&
    options.includeAudio &&
    options.audioCodec === 'Copy'
      ? '.mov'
      : spec.extension;
  return `${base}${suffix}${ext}`;
}

function formatEstimatedSize(durationSec: number, bitrateMbps: number): string | null {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || bitrateMbps <= 0) return null;
  const mb = (durationSec * bitrateMbps) / 8;
  if (mb >= 1024) return `~${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 10) return `~${Math.round(mb)} MB`;
  return `~${mb.toFixed(1)} MB`;
}

export function ExportDialog({
  open,
  onClose,
  options,
  onOptionsChange,
  onExport,
  onExportProjectJson,
  onCancel,
  exporting,
  progress,
  source = null,
  stats = null,
  videoSpeed = 1,
  videoRotationDeg = 0,
  renderingDevices = [],
  error = null,
}: ExportDialogProps) {
  const encoderOptsId = useId();
  const commentId = useId();
  const suffixId = useId();

  const [sizePopoverOpen, setSizePopoverOpen] = useState(false);
  const [aspectTab, setAspectTab] = useState<AspectPresetTab>('16:9');
  const [probe, setProbe] = useState<EncoderProbeResult | null>(null);

  const stage = progress?.stage;
  const isBusy =
    exporting || stage === 'preparing' || stage === 'encoding' || stage === 'muxing';
  const showProgress = isBusy || stage === 'done';

  const spec = getExportFormatSpec(options.codec);
  const sourceFps = source && source.fps > 0 ? source.fps : 30;
  const originalWidth =
    source && source.width > 0 ? roundEven(source.width) : roundEven(options.width);
  const originalHeight =
    source && source.height > 0 ? roundEven(source.height) : roundEven(options.height);

  // Live WebCodecs encoder support probe whenever dialog is open & codec/size/options change.
  useEffect(() => {
    if (!open || !spec.browserEncodable || spec.isSequence) {
      setProbe(null);
      return;
    }
    let cancelled = false;
    void probeEncoderSupport(options, sourceFps).then((res) => {
      if (!cancelled) setProbe(res);
    });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    spec.browserEncodable,
    spec.isSequence,
    options.codec,
    options.codecOptions,
    options.width,
    options.height,
    options.bitrateMbps,
    options.bitrateMode,
    options.latencyMode,
    options.useGpu,
    options.encoderOptions,
    sourceFps,
  ]);

  const variantOptions: ReadonlyArray<SelectOption<string>> = useMemo(
    () => spec.variants.map((variant) => ({ value: variant, label: variant })),
    [spec.variants],
  );
  const activeVariant = spec.variants.includes(options.codecOptions)
    ? options.codecOptions
    : spec.defaultVariant;

  const handleCodecChange = (codec: ExportCodec) => {
    const nextSpec = getExportFormatSpec(codec);
    const patch: Partial<ExportOptions> = {
      codec,
      codecOptions: nextSpec.defaultVariant,
    };
    if (!nextSpec.supportsAudio) patch.includeAudio = false;
    if (!nextSpec.supportsGpu) patch.useGpu = false;
    onOptionsChange(patch);
  };

  const handleWidthChange = (raw: number) => {
    const width = Math.max(1, Math.round(clamp(raw, 2, 16384)));
    if (options.lockAspectRatio) {
      const aspect =
        options.width > 0 && options.height > 0
          ? options.width / options.height
          : 16 / 9;
      const height = roundEven(clamp(width / aspect, 2, 16384));
      onOptionsChange({ width: roundEven(width), height });
    } else {
      onOptionsChange({ width: roundEven(width) });
    }
  };

  const handleHeightChange = (raw: number) => {
    const height = Math.max(1, Math.round(clamp(raw, 2, 16384)));
    if (options.lockAspectRatio) {
      const aspect =
        options.width > 0 && options.height > 0
          ? options.width / options.height
          : 16 / 9;
      const width = roundEven(clamp(height * aspect, 2, 16384));
      onOptionsChange({ width, height: roundEven(height) });
    } else {
      onOptionsChange({ height: roundEven(height) });
    }
  };

  const applyPresetSize = (width: number, height: number) => {
    onOptionsChange({ width: floorEven(width), height: floorEven(height) });
    setSizePopoverOpen(false);
  };

  // Build upstream-parity tabbed size presets (Original, Proportional, Based on "Max zoom", + standard sizes).
  const dynamicPresets = useMemo((): ReadonlyArray<OutputSizePresetItem> => {
    const items: OutputSizePresetItem[] = [
      { label: 'Original', width: originalWidth, height: originalHeight },
    ];
    const parts = aspectTab.split(':');
    if (parts.length === 2) {
      const wp = Number(parts[0]);
      const hp = Number(parts[1]);
      if (wp > 0 && hp > 0) {
        const rot = Math.abs(Math.round(videoRotationDeg)) % 360;
        const rotated = rot === 90 || rot === 270;
        const ow = rotated ? originalHeight : originalWidth;
        const oh = rotated ? originalWidth : originalHeight;
        const scale = Math.min(ow / wp, oh / hp);
        const nw = floorEven(wp * scale);
        const nh = floorEven(hp * scale);
        items.push({ label: 'Proportional', width: nw, height: nh });

        if (stats && Number.isFinite(stats.maxZoomPercent) && stats.maxZoomPercent > 100.1) {
          const factor = 100 / stats.maxZoomPercent;
          items.push({
            label: 'Based on "Max zoom"',
            width: floorEven(nw * factor),
            height: floorEven(nh * factor),
          });
        }
      }
    }
    return items;
  }, [aspectTab, originalWidth, originalHeight, videoRotationDeg, stats]);

  // Validation checks matching upstream Export.qml
  const resolutionTooLarge =
    spec.maxSize !== null &&
    (options.width > spec.maxSize[0] || options.height > spec.maxSize[1]);
  const resolutionOdd = options.width % 2 !== 0 || options.height % 2 !== 0;
  const noBrowserEncoder =
    spec.browserEncodable && !spec.isSequence && probe !== null && !probe.gpu && !probe.cpu;
  const desktopOnlyCodec = !spec.browserEncodable;

  const canRenderInBrowser =
    Boolean(source) &&
    !isBusy &&
    !desktopOnlyCodec &&
    !resolutionTooLarge &&
    !resolutionOdd &&
    !noBrowserEncoder;

  const speedModified = Math.abs(videoSpeed - 1) > 0.001;
  const audioDisabled = isBusy || !spec.supportsAudio || speedModified;
  const gpuProbeOnlyOne = probe !== null && probe.gpu !== probe.cpu;
  const gpuDisabled = isBusy || !spec.supportsGpu || gpuProbeOnlyOne;

  const gpuTooltip = !spec.supportsGpu
    ? `${spec.name} does not use GPU video encoding.`
    : probe && !probe.gpu && probe.cpu
      ? 'Your GPU cannot encode this codec/resolution in WebCodecs; software encoding will be used.'
      : probe && probe.gpu && !probe.cpu
        ? 'This format can only be encoded on the GPU in this browser.'
        : 'GPU encoders are significantly faster, while software encoders can yield higher quality per Mbps. Uncheck for software encoding when supported.';

  const audioTooltip = speedModified
    ? 'Audio export is not available when changing video speed.'
    : !spec.supportsAudio
      ? `${spec.name} does not include an audio track.`
      : undefined;

  const renderingDeviceOptions: ReadonlyArray<SelectOption<string>> = useMemo(
    () => renderingDevices.map((d): SelectOption<string> => ({ value: d.id, label: d.label })),
    [renderingDevices],
  );

  const activeRenderingDevice =
    renderingDeviceOptions.find((d) => d.value === options.renderingDevice)?.value ??
    renderingDeviceOptions[0]?.value ??
    '';

  const trimEndMs =
    options.trimEndMs > 0
      ? options.trimEndMs
      : source && source.durationMs > 0
        ? source.durationMs
        : options.trimEndMs;
  const effectiveDurationMs = options.preserveOtherTracks
    ? (source?.durationMs ?? trimEndMs)
    : Math.max(0, trimEndMs - options.trimStartMs);
  const trimDurationSec = effectiveDurationMs / 1000;
  const estFrames =
    source && source.fps > 0 ? Math.max(1, Math.round(trimDurationSec * source.fps)) : null;
  const estSize = spec.isSequence
    ? estFrames
      ? `${estFrames.toLocaleString('en-US')} frames`
      : null
    : spec.hasBitrate
      ? formatEstimatedSize(trimDurationSec, options.bitrateMbps)
      : spec.extension.toUpperCase().replace('.', '');

  const percent = clamp(progress?.percent ?? 0, 0, 100);
  const stageLabel = progress ? STAGE_LABEL[progress.stage] : 'Preparing';
  const frameText = progress
    ? `${progress.frame.toLocaleString('en-US')} / ${progress.totalFrames.toLocaleString('en-US')}`
    : '—';
  const speedText =
    progress && Number.isFinite(progress.fps) ? `${progress.fps.toFixed(1)} fps` : '—';
  const etaText = progress ? formatEta(progress.etaSeconds) : '—';
  const errorMessage =
    error ?? (stage === 'error' ? (progress?.error ?? 'Export failed.') : null);

  const outputPreviewName = buildOutputPreviewName(source?.filename, options);

  const exportLabel = desktopOnlyCodec
    ? 'Export .gyroflow'
    : spec.id === 'exr_sequence'
      ? 'Export EXR Sequence'
      : spec.id === 'png_sequence'
        ? 'Export PNG Sequence'
        : 'Export MP4';

  const errorBanner = errorMessage ? (
    <div className="flex items-start gap-2 rounded-[7px] border border-hairline bg-control px-3 py-2">
      <WarningCircle
        size={14}
        aria-hidden="true"
        className="mt-[1px] shrink-0 text-ink-2"
      />
      <p className="min-w-0 flex-1 text-[11.5px] leading-snug text-ink">{errorMessage}</p>
    </div>
  ) : null;

  const footer = (
    <div className="flex w-full items-center justify-between gap-3">
      <div className="gf-mono min-w-0 truncate text-[10.5px] leading-none tabular-nums text-ink-3">
        {formatResolution(options.width, options.height)}
        {source && source.fps > 0 ? ` · ${formatFps(source.fps)}` : ''}
        {estSize ? ` · ${estSize}` : ''}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button variant="secondary" size="md" onClick={isBusy ? onCancel : onClose}>
          Cancel
        </Button>
        {desktopOnlyCodec ? (
          <Button
            variant="primary"
            size="md"
            onClick={onExportProjectJson}
            disabled={!source || !onExportProjectJson}
          >
            <FileCode size={13} aria-hidden="true" />
            {exportLabel}
          </Button>
        ) : (
          <Button
            variant="primary"
            size="md"
            onClick={onExport}
            disabled={!canRenderInBrowser}
          >
            <DownloadSimple size={13} aria-hidden="true" />
            {isBusy ? 'Exporting…' : exportLabel}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <ModalDialog
      open={open}
      onOpenChange={(next) => {
        if (next || isBusy) return;
        onClose();
      }}
      title="Export settings"
      subtitle={outputPreviewName}
      preventDismiss={isBusy}
      footer={footer}
      className="sm:max-w-[492px]"
    >
      {showProgress ? (
        <div className="flex flex-col gap-4" aria-live="polite">
          <div className="flex items-baseline justify-between gap-3">
            <span className="gf-label">{stageLabel}</span>
            <span className="gf-mono text-[22px] font-medium leading-none tracking-[-0.02em] tabular-nums text-ink">
              {Math.round(percent)}%
            </span>
          </div>

          <Progress value={percent} max={100} ariaLabel="Export progress" />

          <dl className="grid grid-cols-3 gap-2">
            <div className="min-w-0 rounded-[7px] border border-hairline bg-control px-2.5 py-2">
              <dt className="gf-label">Frame</dt>
              <dd className="gf-mono mt-1.5 truncate text-[11px] leading-none tabular-nums text-ink">
                {frameText}
              </dd>
            </div>
            <div className="min-w-0 rounded-[7px] border border-hairline bg-control px-2.5 py-2">
              <dt className="gf-label">Speed</dt>
              <dd className="gf-mono mt-1.5 truncate text-[11px] leading-none tabular-nums text-ink">
                {speedText}
              </dd>
            </div>
            <div className="min-w-0 rounded-[7px] border border-hairline bg-control px-2.5 py-2">
              <dt className="gf-label">ETA</dt>
              <dd className="gf-mono mt-1.5 truncate text-[11px] leading-none tabular-nums text-ink">
                {etaText}
              </dd>
            </div>
          </dl>

          {errorBanner}
        </div>
      ) : (
        <div className="flex flex-col gap-3.5">
          {/* Codec + Codec Variant / Profile */}
          <div
            className={
              variantOptions.length > 0
                ? 'grid grid-cols-1 gap-3 sm:grid-cols-2'
                : 'flex flex-col gap-3'
            }
          >
            <Select
              label="Codec"
              value={options.codec}
              options={CODEC_OPTIONS}
              onValueChange={handleCodecChange}
              disabled={isBusy}
              size="sm"
            />
            {variantOptions.length > 0 ? (
              <Select
                label={spec.isSequence ? 'Bit depth' : 'Profile / Variant'}
                value={activeVariant}
                options={variantOptions}
                onValueChange={(codecOptions) => onOptionsChange({ codecOptions })}
                disabled={isBusy}
                size="sm"
              />
            ) : null}
          </div>

          {/* Inline codec / encoder warnings matching upstream Export.qml */}
          {desktopOnlyCodec ? (
            <div className="flex items-start gap-2 rounded-[7px] border border-hairline bg-control px-3 py-2">
              <WarningCircle
                size={14}
                aria-hidden="true"
                className="mt-[1px] shrink-0 text-ink-2"
              />
              <p className="min-w-0 flex-1 text-[11px] leading-snug text-ink-2">
                <span className="font-medium text-ink">{spec.name}</span> cannot be encoded
                directly by browser WebCodecs. Export a{' '}
                <span className="gf-mono text-ink">.gyroflow</span> project to render in
                Desktop Gyroflow with these exact settings, or choose H.264, H.265, AV1, VP9,
                EXR Sequence, or PNG Sequence.
              </p>
            </div>
          ) : null}

          {noBrowserEncoder ? (
            <div className="flex items-start gap-2 rounded-[7px] border border-hairline bg-control px-3 py-2">
              <WarningCircle
                size={14}
                aria-hidden="true"
                className="mt-[1px] shrink-0 text-ink-2"
              />
              <p className="min-w-0 flex-1 text-[11px] leading-snug text-ink-2">
                No working browser encoder for{' '}
                <span className="font-medium text-ink">{spec.name}</span>
                {probe?.codecString ? (
                  <>
                    {' '}
                    (<span className="gf-mono">{probe.codecString}</span>)
                  </>
                ) : null}{' '}
                at {options.width}×{options.height}. Try an 8-bit profile, lower resolution, or
                H.264/AVC.
              </p>
            </div>
          ) : null}

          {/* Output size: Width × Lock × Height + Tabbed Size Presets Popover */}
          <div className="flex flex-col gap-1.5">
            <span className="gf-label select-none">Output size</span>
            <div className="flex items-center gap-1.5">
              <div className="min-w-0 flex-1">
                <NumberInput
                  ariaLabel="Output width"
                  value={options.width}
                  min={2}
                  max={16384}
                  step={2}
                  disabled={isBusy}
                  onValueChange={handleWidthChange}
                />
              </div>

              <Tooltip
                content={
                  options.lockAspectRatio ? 'Unlock aspect ratio' : 'Lock aspect ratio'
                }
                side="top"
              >
                <Button
                  variant="secondary"
                  size="md"
                  iconOnly
                  active={options.lockAspectRatio}
                  onClick={() =>
                    onOptionsChange({
                      lockAspectRatio: !options.lockAspectRatio,
                    })
                  }
                  disabled={isBusy}
                  aria-pressed={options.lockAspectRatio}
                  aria-label={
                    options.lockAspectRatio ? 'Unlock aspect ratio' : 'Lock aspect ratio'
                  }
                  className="shrink-0"
                >
                  {options.lockAspectRatio ? (
                    <LockSimple size={13} aria-hidden="true" />
                  ) : (
                    <LockSimpleOpen size={13} aria-hidden="true" />
                  )}
                </Button>
              </Tooltip>

              <div className="min-w-0 flex-1">
                <NumberInput
                  ariaLabel="Output height"
                  value={options.height}
                  min={2}
                  max={16384}
                  step={2}
                  disabled={isBusy}
                  onValueChange={handleHeightChange}
                />
              </div>

              <Popover
                open={sizePopoverOpen}
                onOpenChange={setSizePopoverOpen}
                side="bottom"
                align="end"
                ariaLabel="Output size presets"
                className="w-[276px] p-2.5"
                trigger={
                  <Button
                    variant="secondary"
                    size="md"
                    iconOnly
                    active={sizePopoverOpen}
                    disabled={isBusy}
                    aria-label="Output size presets"
                    title="Output size preset"
                    className="shrink-0"
                  >
                    <GearSix size={14} aria-hidden="true" />
                  </Button>
                }
              >
                <div className="flex flex-col gap-2">
                  <SegmentedTabs
                    value={aspectTab}
                    onValueChange={setAspectTab}
                    items={ASPECT_TABS}
                    ariaLabel="Preset aspect ratio"
                    className="w-full"
                  />

                  <div className="flex max-h-[240px] flex-col gap-0.5 overflow-y-auto overscroll-contain">
                    {dynamicPresets.map((item) => {
                      const isCurrent =
                        item.width === options.width && item.height === options.height;
                      return (
                        <button
                          key={`dyn-${item.label}`}
                          type="button"
                          onClick={() => applyPresetSize(item.width, item.height)}
                          className={[
                            'flex h-7 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[11.5px] transition-[background-color,color] duration-100',
                            isCurrent
                              ? 'bg-control font-medium text-ink'
                              : 'text-ink-2 hover:bg-hover hover:text-ink',
                          ].join(' ')}
                        >
                          <span className="truncate">{item.label}</span>
                          <span className="gf-mono shrink-0 text-[10.5px] tabular-nums text-ink-3">
                            {item.width} × {item.height}
                          </span>
                        </button>
                      );
                    })}

                    <div className="my-1 h-px w-full bg-hairline" />

                    {OUTPUT_SIZE_PRESETS_BY_ASPECT[aspectTab].map((item) => {
                      const isCurrent =
                        item.width === options.width && item.height === options.height;
                      return (
                        <button
                          key={`${aspectTab}-${item.label}`}
                          type="button"
                          onClick={() => applyPresetSize(item.width, item.height)}
                          className={[
                            'flex h-7 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[11.5px] transition-[background-color,color] duration-100',
                            isCurrent
                              ? 'bg-control font-medium text-ink'
                              : 'text-ink-2 hover:bg-hover hover:text-ink',
                          ].join(' ')}
                        >
                          <span className="truncate">{item.label}</span>
                          <span className="gf-mono shrink-0 text-[10.5px] tabular-nums text-ink-3">
                            {item.width} × {item.height}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </Popover>
            </div>
          </div>

          {resolutionTooLarge && spec.maxSize ? (
            <div className="flex items-start gap-2 rounded-[7px] border border-hairline bg-control px-3 py-2">
              <WarningCircle
                size={14}
                aria-hidden="true"
                className="mt-[1px] shrink-0 text-ink-2"
              />
              <p className="min-w-0 flex-1 text-[11px] leading-snug text-ink">
                This resolution is not supported by {spec.name}. Maximum supported resolution is{' '}
                <span className="gf-mono">
                  {spec.maxSize[0]}×{spec.maxSize[1]}
                </span>
                .
              </p>
            </div>
          ) : null}

          {resolutionOdd ? (
            <div className="flex items-start gap-2 rounded-[7px] border border-hairline bg-control px-3 py-2">
              <WarningCircle
                size={14}
                aria-hidden="true"
                className="mt-[1px] shrink-0 text-ink-2"
              />
              <p className="min-w-0 flex-1 text-[11px] leading-snug text-ink">
                Resolution must be divisible by 2.
              </p>
            </div>
          ) : null}

          {/* Bitrate + GPU + Audio */}
          <div className="flex flex-col gap-2.5 border-t border-hairline pt-3.5">
            {spec.hasBitrate ? (
              <Slider
                label="Bitrate"
                value={options.bitrateMbps}
                min={5}
                max={400}
                step={1}
                defaultValue={60}
                precision={0}
                unit=" Mbps"
                disabled={isBusy}
                onChange={(bitrateMbps) => onOptionsChange({ bitrateMbps })}
              />
            ) : null}

            <Tooltip content={gpuTooltip} side="top">
              <div>
                <Switch
                  label="Use GPU encoding"
                  checked={spec.supportsGpu ? options.useGpu : false}
                  onCheckedChange={(useGpu) => onOptionsChange({ useGpu })}
                  disabled={gpuDisabled}
                />
              </div>
            </Tooltip>

            {audioTooltip ? (
              <Tooltip content={audioTooltip} side="top">
                <div>
                  <Switch
                    label="Export audio"
                    checked={spec.supportsAudio && !speedModified ? options.includeAudio : false}
                    onCheckedChange={(includeAudio) => onOptionsChange({ includeAudio })}
                    disabled={audioDisabled}
                  />
                </div>
              </Tooltip>
            ) : (
              <Switch
                label="Export audio"
                checked={options.includeAudio}
                onCheckedChange={(includeAudio) => onOptionsChange({ includeAudio })}
                disabled={audioDisabled}
              />
            )}
          </div>

          {/* Trim range strip */}
          <div className="flex items-center justify-between gap-3 rounded-[7px] border border-hairline bg-control px-2.5 py-2">
            <span className="shrink-0 text-[11px] font-medium leading-none text-ink-2">
              Trim range
            </span>
            <span className="gf-mono truncate text-[11px] leading-none tabular-nums text-ink">
              {options.preserveOtherTracks
                ? 'Full clip (Preserve other tracks)'
                : `${formatTimecode(options.trimStartMs)} → ${formatTimecode(trimEndMs)}`}
            </span>
          </div>

          {/* Collapsible Advanced — 100% upstream Export.qml parity */}
          <CollapsibleSection
            title="Advanced"
            icon={<Sliders size={13} aria-hidden="true" />}
            defaultOpen={false}
            nested
          >
              <div className="flex flex-col gap-3">
                {/* Custom encoder options + info popover */}
                <div className="flex min-w-0 flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={encoderOptsId} className="gf-label select-none">
                      Custom encoder options
                    </label>
                    <Popover
                      side="top"
                      align="end"
                      ariaLabel="Available custom encoder options"
                      className="w-[290px] p-3"
                      trigger={
                        <Button
                          variant="ghost"
                          size="xs"
                          iconOnly
                          aria-label="Show available encoder options"
                          title="Show available options"
                        >
                          <Info size={13} aria-hidden="true" />
                        </Button>
                      }
                    >
                      <div className="flex flex-col gap-2 text-[11px] leading-relaxed text-ink-2">
                        <p className="font-medium text-ink">
                          Supported WebCodecs &amp; .gyroflow options
                        </p>
                        <ul className="gf-mono flex flex-col gap-1 text-[10.5px] text-ink-2">
                          <li>bitrateMode=variable | constant | quantizer</li>
                          <li>latencyMode=quality | realtime</li>
                          <li>scalabilityMode=L1T1 | L1T2 | L1T3</li>
                          <li>codec=avc1.640034 | hvc1.1.6.L153.B0</li>
                          <li>-b:v 80M</li>
                        </ul>
                        <p className="text-[10.5px] text-ink-3">
                          Arbitrary FFmpeg flags (e.g. <span className="gf-mono">-crf 18</span>)
                          are also preserved when exporting a{' '}
                          <span className="gf-mono">.gyroflow</span> project.
                        </p>
                      </div>
                    </Popover>
                  </div>
                  <TextInput
                    id={encoderOptsId}
                    type="text"
                    value={options.encoderOptions}
                    onChange={(e) => onOptionsChange({ encoderOptions: e.target.value })}
                    placeholder="e.g. bitrateMode=constant latencyMode=quality"
                    spellCheck={false}
                    autoComplete="off"
                    mono
                    disabled={isBusy}
                  />
                </div>

                {/* Metadata comment */}
                <div className="flex min-w-0 flex-col gap-1.5">
                  <label htmlFor={commentId} className="gf-label select-none">
                    Metadata comment
                  </label>
                  <TextInput
                    id={commentId}
                    type="text"
                    value={options.metadataComment}
                    onChange={(e) => onOptionsChange({ metadataComment: e.target.value })}
                    placeholder="Optional comment"
                    spellCheck={false}
                    autoComplete="off"
                    disabled={isBusy}
                  />
                </div>

                {/* Keyframe distance (2 decimal places matching upstream 1.00 s) */}
                {!spec.isSequence ? (
                  <Slider
                    label="Keyframe distance"
                    value={options.keyframeDistanceSec}
                    min={0.01}
                    max={10}
                    step={0.01}
                    defaultValue={1}
                    precision={2}
                    unit=" s"
                    disabled={isBusy}
                    onChange={(keyframeDistanceSec) =>
                      onOptionsChange({ keyframeDistanceSec })
                    }
                  />
                ) : null}

                {/* WebCodecs Rate Control + Latency */}
                {spec.browserEncodable && !spec.isSequence ? (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <SegmentedToggle
                      label="Rate control"
                      options={BITRATE_MODE_OPTIONS}
                      value={options.bitrateMode}
                      onChange={(bitrateMode) => onOptionsChange({ bitrateMode })}
                      disabled={isBusy}
                    />
                    <SegmentedToggle
                      label="Latency mode"
                      options={LATENCY_MODE_OPTIONS}
                      value={options.latencyMode}
                      onChange={(latencyMode) => onOptionsChange({ latencyMode })}
                      disabled={isBusy}
                    />
                  </div>
                ) : null}

                {/* Track & Trim switches */}
                <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
                  <Tooltip content="This disables trim range" side="top">
                    <div>
                      <Switch
                        label="Preserve other tracks"
                        checked={options.preserveOtherTracks}
                        onCheckedChange={(preserveOtherTracks) =>
                          onOptionsChange({ preserveOtherTracks })
                        }
                        disabled={isBusy}
                      />
                    </div>
                  </Tooltip>

                  <Switch
                    label="Use black frames outside trim range and keep original file duration"
                    checked={options.padWithBlack}
                    onCheckedChange={(padWithBlack) => onOptionsChange({ padWithBlack })}
                    disabled={isBusy || options.preserveOtherTracks}
                  />

                  <Switch
                    label="Export trim ranges as separate videos"
                    checked={options.exportTrimsSeparately}
                    onCheckedChange={(exportTrimsSeparately) =>
                      onOptionsChange({ exportTrimsSeparately })
                    }
                    disabled={isBusy || options.preserveOtherTracks}
                  />
                </div>

                {/* Audio codec + Interpolation method + Device for rendering */}
                <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
                  <Tooltip
                    content={'"Copy" keeps the original audio track without re-encoding it. In MP4, browser export passes through AAC.'}
                    side="top"
                  >
                    <div>
                      <Select
                        label="Audio codec"
                        value={options.audioCodec}
                        options={AUDIO_CODEC_OPTIONS}
                        onValueChange={(audioCodec) => onOptionsChange({ audioCodec })}
                        disabled={audioDisabled || !options.includeAudio}
                        size="sm"
                      />
                    </div>
                  </Tooltip>

                  <Select
                    label="Interpolation method"
                    value={options.interpolation}
                    options={INTERPOLATION_OPTIONS}
                    onValueChange={(interpolation) => onOptionsChange({ interpolation })}
                    disabled={isBusy}
                    size="sm"
                  />

                  {renderingDeviceOptions.length > 0 ? (
                    <Select
                      label="Device for rendering"
                      value={activeRenderingDevice}
                      options={renderingDeviceOptions}
                      onValueChange={(renderingDevice) =>
                        onOptionsChange({ renderingDevice })
                      }
                      disabled={isBusy}
                      size="sm"
                    />
                  ) : null}
                </div>

                {/* Persistence & Filename suffix */}
                <div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
                  <Tooltip
                    content="Save output size and bitrate in settings and use it for all files."
                    side="top"
                  >
                    <div>
                      <Switch
                        label="Preserve export settings"
                        checked={options.preserveSettings}
                        onCheckedChange={(preserveSettings) =>
                          onOptionsChange({ preserveSettings })
                        }
                        disabled={isBusy}
                      />
                    </div>
                  </Tooltip>

                  <Tooltip
                    content="Remember the last chosen export folder across exports."
                    side="top"
                  >
                    <div>
                      <Switch
                        label="Preserve export path"
                        checked={options.preserveExportPath}
                        onCheckedChange={(preserveExportPath) =>
                          onOptionsChange({ preserveExportPath })
                        }
                        disabled={isBusy}
                      />
                    </div>
                  </Tooltip>

                  <div className="flex min-w-0 flex-col gap-1.5">
                    <label htmlFor={suffixId} className="gf-label select-none">
                      File suffix
                    </label>
                    <TextInput
                      id={suffixId}
                      type="text"
                      value={options.fileSuffix}
                      onChange={(e) => onOptionsChange({ fileSuffix: e.target.value })}
                      placeholder="_stabilized"
                      spellCheck={false}
                      autoComplete="off"
                      mono
                      maxLength={48}
                      disabled={isBusy}
                    />
                  </div>
                </div>
              </div>
          </CollapsibleSection>

          {errorBanner}
        </div>
      )}
    </ModalDialog>
  );
}

export default ExportDialog;
