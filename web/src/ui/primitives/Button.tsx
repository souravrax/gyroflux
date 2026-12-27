// SPDX-License-Identifier: GPL-3.0-or-later
import { forwardRef } from 'react';
import type { Ref } from 'react';
import { Button as BaseButton } from '@base-ui/react/button';
import type { ButtonProps as BaseButtonProps } from '@base-ui/react/button';
import { cn } from './cn';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface ButtonProps extends Omit<BaseButtonProps, 'className' | 'ref'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  iconOnly?: boolean;
  active?: boolean;
  className?: string;
}

const ICON_ONLY_WIDTH: Record<ButtonSize, string> = {
  xs: 'w-[26px]',
  sm: 'w-[28px]',
  md: 'w-[32px]',
  lg: 'w-[36px]',
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    iconOnly = false,
    active = false,
    disabled = false,
    className,
    type = 'button',
    children,
    ...rest
  },
  ref,
) {
  const dataAttributes: Record<string, string | undefined> = {
    'data-variant': variant,
    'data-size': size,
    'data-active': active ? 'true' : undefined,
    'data-icon-only': iconOnly ? 'true' : undefined,
  };

  return (
    <BaseButton
      {...rest}
      {...dataAttributes}
      ref={ref as Ref<HTMLElement>}
      type={type}
      disabled={disabled}
      className={cn(
        'gf-ds-btn',
        iconOnly && `gf-ds-btn-icon px-0 ${ICON_ONLY_WIDTH[size]}`,
        className,
      )}
    >
      {children}
    </BaseButton>
  );
});

export default Button;
