// SPDX-License-Identifier: GPL-3.0-or-later
import { Progress as BaseProgress } from '@base-ui/react/progress';
import { cn } from './cn';

export interface ProgressProps {
  /** Current progress value in the `0..max` range (default `0..100`). */
  value: number;
  max?: number;
  className?: string;
  ariaLabel?: string;
}

export function Progress({ value, max, className, ariaLabel }: ProgressProps) {
  return (
    <BaseProgress.Root
      value={value}
      max={max}
      aria-label={ariaLabel}
      className={cn('w-full', className)}
    >
      <BaseProgress.Track className="gf-ds-progress-track h-[3px]">
        <BaseProgress.Indicator
          className="gf-ds-progress-indicator"
          style={{ transform: 'translateZ(0)', willChange: 'transform' }}
        />
      </BaseProgress.Track>
    </BaseProgress.Root>
  );
}

export default Progress;
