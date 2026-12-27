// SPDX-License-Identifier: GPL-3.0-or-later
import { useId } from 'react';
import { ToggleGroup as BaseToggleGroup } from '@base-ui/react/toggle-group';
import { Toggle as BaseToggle } from '@base-ui/react/toggle';
import { cn } from './cn';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

export interface SegmentedToggleProps<T extends string> {
  label?: string;
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  ariaLabel?: string;
}

export function SegmentedToggle<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled = false,
  size = 'md',
  className,
  ariaLabel,
}: SegmentedToggleProps<T>) {
  const id = useId();
  const labelId = label ? `${id}-label` : undefined;

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {label ? (
        <span id={labelId} className="gf-label select-none">
          {label}
        </span>
      ) : null}

      <BaseToggleGroup
        value={[value]}
        onValueChange={(next) => {
          const selected = next[0] as T | undefined;
          if (selected !== undefined && selected !== value) onChange(selected);
        }}
        disabled={disabled}
        aria-label={label ? undefined : ariaLabel}
        aria-labelledby={labelId}
        className={cn(
          'inline-flex w-full items-center gap-0.5 rounded-[8px] border border-hairline bg-control p-0.5',
          disabled && 'opacity-45',
        )}
      >
        {options.map((option) => (
          <BaseToggle
            key={option.value}
            value={option.value}
            className={cn(
              'inline-flex flex-1 items-center justify-center rounded-[6px] border border-transparent px-2',
              'font-medium leading-none whitespace-nowrap select-none text-ink-2',
              'transition-[transform,background-color,border-color,color,opacity] duration-150 ease-[var(--ease-out)]',
              'enabled:hover:bg-hover enabled:hover:text-ink',
              'active:scale-[0.975]',
              'data-pressed:border-[var(--seg-active-border)] data-pressed:bg-[var(--seg-active)] data-pressed:text-ink',
              'disabled:cursor-not-allowed',
              size === 'sm' ? 'h-6 text-[11px]' : 'h-7 text-[11.5px]',
            )}
          >
            {option.label}
          </BaseToggle>
        ))}
      </BaseToggleGroup>
    </div>
  );
}

export default SegmentedToggle;
