// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Slider as BaseSlider } from '@base-ui/react/slider';
import { cn } from './cn';

export interface SliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  /** Double-clicking the label or track resets to this value. */
  defaultValue?: number;
  /** Suffix appended to the numeric readout (e.g. `%`, ` ms`). Ignored when `formatValue` is set. */
  unit?: string;
  /** Fixed decimal places for the readout. Defaults to the step precision. */
  precision?: number;
  formatValue?: (value: number) => string;
  disabled?: boolean;
  onChange: (value: number) => void;
  className?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function decimalsOf(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const text = value.toString();
  if (text.includes('e-')) {
    const [base, exponent] = text.split('e-');
    const baseDecimals = (base.split('.')[1] ?? '').length;
    return Math.min(8, baseDecimals + Number(exponent));
  }
  return Math.min(8, (text.split('.')[1] ?? '').length);
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** Math.min(8, Math.max(0, digits));
  return Math.round(value * factor) / factor;
}

/** Clamp to `[min, max]` and snap to the nearest step measured from `min`. */
function quantize(value: number, min: number, max: number, step: number): number {
  const safeStep = step > 0 ? step : 1;
  const snapped = Math.round((value - min) / safeStep) * safeStep + min;
  const factor = 10 ** Math.min(8, decimalsOf(safeStep));
  const rounded = Math.round(snapped * factor) / factor;
  return clamp(rounded, min, max);
}

function formatNumber(value: number, precision: number): string {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(precision);
}

export function Slider({
  label,
  value,
  min,
  max,
  step = 1,
  defaultValue,
  unit = '',
  precision,
  disabled = false,
  onChange,
  formatValue,
  className,
}: SliderProps) {
  const cancelEditRef = useRef(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [shiftHeld, setShiftHeld] = useState(false);

  // Holding Shift drops the slider's step to 0.1× for fine pointer and keyboard adjustment.
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Shift') setShiftHeld(true);
    };
    const handleKeyUp = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Shift') setShiftHeld(false);
    };
    const resetModifier = () => setShiftHeld(false);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', resetModifier);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', resetModifier);
    };
  }, []);

  const safeStep = step > 0 ? step : 1;
  const fineStep = roundTo(safeStep * 0.1, decimalsOf(safeStep) + 1);
  const effectiveStep = shiftHeld ? fineStep : safeStep;

  const safeValue = clamp(value, min, max);
  const stepDecimals = decimalsOf(safeStep);
  const valueDecimals = decimalsOf(Number(safeValue.toFixed(4)));
  const displayPrecision = precision ?? Math.max(stepDecimals, valueDecimals);
  const formatted = formatValue
    ? formatValue(safeValue)
    : `${formatNumber(safeValue, displayPrecision)}${unit}`;

  const commit = useCallback(
    (next: number, granularity: number = safeStep) => {
      const quantized = quantize(next, min, max, granularity);
      if (quantized !== value) onChange(quantized);
    },
    [max, min, onChange, safeStep, value],
  );

  const reset = useCallback(() => {
    if (disabled || defaultValue === undefined) return;
    commit(defaultValue, safeStep);
  }, [commit, defaultValue, disabled, safeStep]);

  const startEditing = () => {
    if (disabled) return;
    cancelEditRef.current = false;
    setDraft(String(Number(safeValue.toFixed(4))));
    setEditing(true);
  };

  const commitEdit = () => {
    if (!editing) return;
    setEditing(false);
    const parsed = Number.parseFloat(draft.replace(',', '.'));
    if (!Number.isFinite(parsed)) return;
    const rounded = roundTo(parsed, displayPrecision);
    commit(clamp(rounded, min, max), safeStep);
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      commitEdit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelEditRef.current = true;
      setEditing(false);
    }
  };

  const handleInputBlur = () => {
    if (cancelEditRef.current) {
      cancelEditRef.current = false;
      setEditing(false);
      return;
    }
    commitEdit();
  };

  const handleThumbKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (disabled || !event.shiftKey) return;
    let next: number;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        next = safeValue - fineStep;
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        next = safeValue + fineStep;
        break;
      case 'PageDown':
        next = safeValue - safeStep * 10;
        break;
      case 'PageUp':
        next = safeValue + safeStep * 10;
        break;
      case 'Home':
        next = min;
        break;
      case 'End':
        next = max;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    const digits = Math.max(decimalsOf(fineStep), decimalsOf(safeStep));
    commit(roundTo(clamp(next, min, max), digits), fineStep);
  };

  return (
    <BaseSlider.Root
      value={safeValue}
      min={min}
      max={max}
      step={effectiveStep}
      disabled={disabled}
      onValueChange={(next) => {
        if (!disabled) commit(next, effectiveStep);
      }}
      className={cn('flex flex-col', disabled && 'opacity-45', className)}
    >
      <div className="flex items-center justify-between gap-3">
        <BaseSlider.Label
          className="select-none text-[11.5px] font-medium leading-none text-ink-2"
          onDoubleClick={reset}
          title={defaultValue !== undefined ? 'Double-click to reset' : undefined}
        >
          {label}
        </BaseSlider.Label>

        {editing ? (
          <input
            type="text"
            inputMode="decimal"
            autoFocus
            value={draft}
            aria-label={`${label} value`}
            onChange={(event) => setDraft(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            onKeyDown={handleInputKeyDown}
            onBlur={handleInputBlur}
            style={{ width: `${Math.max(4, draft.length + 1)}ch` }}
            className="gf-mono h-[20px] rounded-[4px] border border-hairline-strong bg-panel px-1.5 text-right text-[11px] leading-none text-ink outline-none"
          />
        ) : (
          <button
            type="button"
            onClick={startEditing}
            disabled={disabled}
            aria-label={`Edit ${label} value`}
            title="Click to type an exact value"
            className="gf-readout-btn gf-mono -mr-1.5 rounded-[4px] px-1.5 py-0.5 text-[11px] leading-none tabular-nums text-ink disabled:cursor-not-allowed"
          >
            {formatted}
          </button>
        )}
      </div>

      <BaseSlider.Control
        className={cn(
          'relative mt-1.5 flex h-5 w-full touch-none select-none items-center',
          disabled ? 'cursor-not-allowed' : 'cursor-ew-resize',
        )}
        onDoubleClick={reset}
        title={defaultValue !== undefined ? 'Double-click to reset' : undefined}
      >
        <BaseSlider.Track className="gf-ds-slider-track">
          <BaseSlider.Indicator className="gf-ds-slider-indicator" />
          <BaseSlider.Thumb
            className="gf-ds-slider-thumb rounded-full"
            onKeyDown={handleThumbKeyDown}
            title={
              defaultValue !== undefined
                ? 'Drag to adjust · Hold Shift for fine precision · Double-click to reset'
                : 'Drag to adjust · Hold Shift for fine precision'
            }
          />
        </BaseSlider.Track>
      </BaseSlider.Control>
    </BaseSlider.Root>
  );
}

export default Slider;
