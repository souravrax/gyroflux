// SPDX-License-Identifier: GPL-3.0-or-later
import { forwardRef } from 'react';
import type { Ref } from 'react';
import { Input as BaseInput } from '@base-ui/react/input';
import type { InputProps as BaseInputProps } from '@base-ui/react/input';
import { cn } from './cn';

export interface TextInputProps extends Omit<BaseInputProps, 'className' | 'ref'> {
  /** Render the input text in the tabular monospace face. */
  mono?: boolean;
  className?: string;
}

export const TextInput = forwardRef<HTMLInputElement, TextInputProps>(function TextInput(
  { mono = false, className, ...rest },
  ref,
) {
  return (
    <BaseInput
      {...rest}
      ref={ref as Ref<HTMLElement>}
      className={cn('gf-ds-input', mono && 'gf-mono font-mono', className)}
    />
  );
});

export default TextInput;
