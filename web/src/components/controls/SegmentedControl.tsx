// SPDX-License-Identifier: GPL-3.0-or-later
import { SegmentedToggle } from '../../ui';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
  title?: string;
}

export interface SegmentedControlProps<T extends string> {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  label?: string;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  label,
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: SegmentedControlProps<T>) {
  return (
    <SegmentedToggle
      label={label}
      options={options.map((option) => ({ value: option.value, label: option.label }))}
      value={value}
      onChange={onChange}
      disabled={disabled}
      className={className}
      ariaLabel={ariaLabel}
    />
  );
}

export default SegmentedControl;
