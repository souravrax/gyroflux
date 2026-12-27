// SPDX-License-Identifier: GPL-3.0-or-later
import { useId } from 'react';
import { NumberField as BaseNumberField } from '@base-ui/react/number-field';
import { cn } from './cn';

export interface NumberInputProps {
  label?: string;
  value: number;
  onValueChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}

export function NumberInput({
  label,
  value,
  onValueChange,
  min,
  max,
  step,
  unit,
  disabled = false,
  className,
  ariaLabel,
}: NumberInputProps) {
  const inputId = useId();

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {label ? (
        <label htmlFor={inputId} className="gf-label select-none">
          {label}
        </label>
      ) : null}

      <BaseNumberField.Root
        id={inputId}
        value={Number.isFinite(value) ? value : null}
        onValueChange={(next) => {
          if (next !== null && Number.isFinite(next)) onValueChange(next);
        }}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        className="w-full"
      >
        <BaseNumberField.Group className="relative flex w-full items-center">
          <BaseNumberField.Input
            aria-label={ariaLabel}
            className={cn(
              'gf-ds-input gf-mono font-mono tabular-nums',
              unit ? 'pr-9' : undefined,
            )}
          />
          {unit ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 select-none text-[10px] font-medium leading-none text-ink-3"
            >
              {unit}
            </span>
          ) : null}
        </BaseNumberField.Group>
      </BaseNumberField.Root>
    </div>
  );
}

export default NumberInput;
