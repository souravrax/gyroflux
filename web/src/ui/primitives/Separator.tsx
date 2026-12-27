// SPDX-License-Identifier: GPL-3.0-or-later
import { Separator as BaseSeparator } from '@base-ui/react/separator';
import type { SeparatorProps as BaseSeparatorProps } from '@base-ui/react/separator';
import { cn } from './cn';

export interface SeparatorProps extends Omit<BaseSeparatorProps, 'className' | 'ref'> {
  className?: string;
}

export function Separator({
  orientation = 'horizontal',
  className,
  ...rest
}: SeparatorProps) {
  return (
    <BaseSeparator
      {...rest}
      orientation={orientation}
      className={cn(
        'shrink-0 bg-[var(--border)]',
        orientation === 'vertical' ? 'h-auto w-px self-stretch' : 'h-px w-full',
        className,
      )}
    />
  );
}

export default Separator;
