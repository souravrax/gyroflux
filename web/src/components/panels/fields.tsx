// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useId, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { ExportAudioCodec, ExportCodec, InterpolationMethod } from '../../contracts/types';
import { EXPORT_FORMAT_SPECS } from '../../media/codecConfig';
import { NumberInput, Select, TextInput } from '../../ui';
import { clamp } from '../controls/format';

export interface SelectOption<T extends string> {
  value: T;
  label: string;
}

export const CODEC_OPTIONS: ReadonlyArray<SelectOption<ExportCodec>> = EXPORT_FORMAT_SPECS.map(
  (spec) => ({
    value: spec.id,
    label: spec.browserEncodable ? spec.name : `${spec.name} (.gyroflow)`,
  })
);

export const AUDIO_CODEC_OPTIONS: ReadonlyArray<SelectOption<ExportAudioCodec>> = [
  { value: 'AAC', label: 'AAC' },
  { value: 'PCM (s16le)', label: 'PCM (s16le)' },
  { value: 'PCM (s16be)', label: 'PCM (s16be)' },
  { value: 'PCM (s24le)', label: 'PCM (s24le)' },
  { value: 'PCM (s24be)', label: 'PCM (s24be)' },
  { value: 'Copy', label: 'Copy' },
];

export const INTERPOLATION_OPTIONS: ReadonlyArray<SelectOption<InterpolationMethod>> = [
  { value: 'Bilinear', label: 'Bilinear' },
  { value: 'Bicubic', label: 'Bicubic' },
  { value: 'Lanczos4', label: 'Lanczos4' },
  { value: 'EWA: RobidouxSharp', label: 'EWA: RobidouxSharp' },
  { value: 'EWA: Robidoux', label: 'EWA: Robidoux' },
  { value: 'EWA: Mitchell', label: 'EWA: Mitchell' },
  { value: 'EWA: Catmull-Rom', label: 'EWA: Catmull-Rom' },
];

export interface ExportSizePreset {
  value: string;
  label: string;
  width: number;
  height: number;
}

export interface OutputSizePresetItem {
  label: string;
  width: number;
  height: number;
}

export type AspectPresetTab = '16:9' | '17:9' | '9:16' | '4:3' | '1:1';

/** Upstream Gyroflow `Export.qml` outputSizePresets table grouped by aspect ratio. */
export const OUTPUT_SIZE_PRESETS_BY_ASPECT: Record<
  AspectPresetTab,
  ReadonlyArray<OutputSizePresetItem>
> = {
  '16:9': [
    { label: '8K', width: 7680, height: 4320 },
    { label: '6K', width: 6016, height: 3384 },
    { label: '4K', width: 3840, height: 2160 },
    { label: '1080p', width: 1920, height: 1080 },
    { label: '720p', width: 1280, height: 720 },
  ],
  '17:9': [
    { label: '4K DCI', width: 4096, height: 2160 },
    { label: '2K DCI', width: 2048, height: 1080 },
  ],
  '9:16': [
    { label: '8K', width: 4320, height: 7680 },
    { label: '6K', width: 3384, height: 6016 },
    { label: '4K', width: 2160, height: 3840 },
    { label: '1080p', width: 1080, height: 1920 },
    { label: '720p', width: 720, height: 1280 },
  ],
  '4:3': [{ label: '480p', width: 640, height: 480 }],
  '1:1': [
    { label: '4K', width: 2160, height: 2160 },
    { label: '1080p', width: 1080, height: 1080 },
  ],
};

export const EXPORT_SIZE_PRESETS: ReadonlyArray<ExportSizePreset> = [
  { value: '4k_16_9', label: '4K 16:9 (3840×2160)', width: 3840, height: 2160 },
  { value: '1080p_16_9', label: '1080p 16:9 (1920×1080)', width: 1920, height: 1080 },
  { value: '720p_16_9', label: '720p 16:9 (1280×720)', width: 1280, height: 720 },
  { value: '4k_9_16', label: '4K 9:16 (2160×3840)', width: 2160, height: 3840 },
  { value: '1080p_9_16', label: '1080p 9:16 (1080×1920)', width: 1080, height: 1920 },
  { value: '4k_1_1', label: '4K 1:1 (2160×2160)', width: 2160, height: 2160 },
];

export function roundEven(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 2;
  return Math.max(2, Math.round(value / 2) * 2);
}

export interface SelectFieldProps<T extends string> {
  label?: string;
  value: T;
  options: ReadonlyArray<SelectOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  hint?: string;
  className?: string;
}

export function SelectField<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  hint,
  className,
}: SelectFieldProps<T>) {
  return (
    <div className={['flex flex-col', className ?? ''].filter(Boolean).join(' ')}>
      <Select
        label={label}
        value={value}
        options={options}
        onValueChange={onChange}
        disabled={disabled}
        size="sm"
      />
      {hint ? <span className="mt-1 text-[10px] leading-snug text-ink-3">{hint}</span> : null}
    </div>
  );
}

export interface NumberFieldProps {
  label?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  even?: boolean;
  disabled?: boolean;
  onChange: (value: number) => void;
  'aria-label'?: string;
}

export function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  even = false,
  disabled = false,
  onChange,
  'aria-label': ariaLabel,
}: NumberFieldProps) {
  const handleValueChange = (next: number) => {
    let normalized = clamp(next, min, max);
    if (even) {
      normalized = clamp(roundEven(normalized), min, max);
    } else if (step > 0) {
      normalized = clamp(Math.round(normalized / step) * step, min, max);
    }
    if (normalized !== value) onChange(normalized);
  };

  return (
    <NumberInput
      label={label}
      value={value}
      onValueChange={handleValueChange}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      ariaLabel={label ? undefined : ariaLabel}
    />
  );
}

export interface TextFieldProps {
  label?: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  mono?: boolean;
  maxLength?: number;
}

export function TextField({
  label,
  value,
  onChange,
  disabled = false,
  placeholder,
  mono = false,
  maxLength,
}: TextFieldProps) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {label ? (
        <label
          htmlFor={id}
          className="select-none text-[11px] font-medium leading-none text-ink-2"
        >
          {label}
        </label>
      ) : null}
      <TextInput
        id={id}
        type="text"
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        mono={mono}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function normalizeHex(raw: string): string | null {
  let value = raw.trim();
  if (!value.startsWith('#')) value = `#${value}`;
  if (/^#[0-9a-fA-F]{3}$/.test(value)) {
    value = `#${value
      .slice(1)
      .split('')
      .map((char) => `${char}${char}`)
      .join('')}`;
  }
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value.toLowerCase() : null;
}

export interface ColorFieldProps {
  label?: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

export function ColorField({
  label,
  value,
  onChange,
  disabled = false,
}: ColorFieldProps) {
  const id = useId();
  const normalized = normalizeHex(value) ?? '#111111';
  const [draft, setDraft] = useState(normalized);

  useEffect(() => {
    setDraft(normalized);
  }, [normalized]);

  const commit = () => {
    const next = normalizeHex(draft);
    if (!next) {
      setDraft(normalized);
      return;
    }
    setDraft(next);
    if (next !== value.toLowerCase()) onChange(next);
  };

  return (
    <div className="flex flex-col gap-1.5">
      {label ? (
        <label
          htmlFor={id}
          className="select-none text-[11px] font-medium leading-none text-ink-2"
        >
          {label}
        </label>
      ) : null}
      <div className="flex items-center gap-1.5">
        <span className="relative block h-7 w-8 shrink-0 overflow-hidden rounded-[6px] border border-hairline bg-control">
          <input
            type="color"
            value={normalized}
            disabled={disabled}
            aria-label="Pick render background color"
            onChange={(e) => onChange(e.target.value)}
            className="absolute -inset-1 h-[calc(100%+8px)] w-[calc(100%+8px)] cursor-pointer border-0 bg-transparent p-0 disabled:cursor-not-allowed"
          />
        </span>
        <TextInput
          id={id}
          type="text"
          value={draft}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          maxLength={7}
          mono
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              setDraft(normalized);
              e.currentTarget.blur();
            }
          }}
          className="min-w-0 flex-1 uppercase tabular-nums"
        />
      </div>
    </div>
  );
}
