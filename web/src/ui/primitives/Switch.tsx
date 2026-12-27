// SPDX-License-Identifier: GPL-3.0-or-later
import { useId } from 'react';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { cn } from './cn';

export interface SwitchProps {
  label: string;
  description?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
}

export function Switch({
  label,
  description,
  checked,
  onCheckedChange,
  disabled = false,
  className,
}: SwitchProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const descriptionId = description ? `${id}-description` : undefined;

  return (
    <div
      className={cn(
        'flex items-center justify-between gap-3',
        disabled && 'opacity-45',
        className,
      )}
    >
      <span className="flex min-w-0 flex-col gap-[3px]">
        <span
          id={labelId}
          className="select-none text-[11.5px] font-medium leading-tight text-ink"
        >
          {label}
        </span>
        {description ? (
          <span
            id={descriptionId}
            className="select-none text-[10.5px] leading-snug text-ink-3"
          >
            {description}
          </span>
        ) : null}
      </span>

      <BaseSwitch.Root
        checked={checked}
        onCheckedChange={(next) => onCheckedChange(next)}
        disabled={disabled}
        aria-labelledby={labelId}
        aria-describedby={descriptionId}
        className="gf-ds-switch-root h-[18px] w-8"
      >
        <BaseSwitch.Thumb className="gf-ds-switch-thumb h-3 w-3" />
      </BaseSwitch.Root>
    </div>
  );
}

export default Switch;
