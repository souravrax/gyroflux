// SPDX-License-Identifier: GPL-3.0-or-later
import { Switch } from '../../ui';

export interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  description?: string;
  disabled?: boolean;
  className?: string;
  id?: string;
  'aria-label'?: string;
}

export function Toggle({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  className,
}: ToggleProps) {
  return (
    <Switch
      label={label ?? ''}
      description={description}
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled}
      className={className}
    />
  );
}

export default Toggle;
