// SPDX-License-Identifier: GPL-3.0-or-later
import { Select as BaseSelect } from '@base-ui/react/select';
import { CaretDown, Check } from '@phosphor-icons/react';

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface SelectProps<T extends string> {
  label?: string;
  value: T;
  onValueChange: (value: T) => void;
  options: ReadonlyArray<SelectOption<T>>;
  placeholder?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  ariaLabel?: string;
}

export function Select<T extends string>({
  label,
  value,
  onValueChange,
  options,
  placeholder,
  disabled = false,
  size = 'md',
  className,
  ariaLabel,
}: SelectProps<T>) {
  const items = options.map((option) => ({ value: option.value, label: option.label }));

  return (
    <BaseSelect.Root
      items={items}
      value={value}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
      disabled={disabled}
    >
      <div
        className={['flex flex-col gap-1.5', className ?? ''].filter(Boolean).join(' ')}
        data-select-size={size}
      >
        {label ? (
          <BaseSelect.Label className="gf-label select-none">{label}</BaseSelect.Label>
        ) : null}
        <BaseSelect.Trigger
          aria-label={ariaLabel}
          className={[
            'gf-ds-select-trigger flex w-full items-center justify-between gap-2 rounded-[8.5px] px-2.5 text-left text-ink outline-none select-none',
            'disabled:cursor-not-allowed disabled:opacity-45',
            size === 'sm' ? 'h-7 text-[11.5px]' : 'h-[34px] text-[12px] sm:h-[36px]',
          ].join(' ')}
        >
          <BaseSelect.Value className="min-w-0 flex-1 truncate" placeholder={placeholder} />
          <BaseSelect.Icon
            className={({ open }) =>
              [
                'flex shrink-0 items-center text-ink-3 transition-transform duration-150 ease-[var(--ease-out)]',
                open ? 'rotate-180' : 'rotate-0',
              ].join(' ')
            }
          >
            <CaretDown size={13} weight="bold" aria-hidden="true" />
          </BaseSelect.Icon>
        </BaseSelect.Trigger>

        <BaseSelect.Portal>
          <BaseSelect.Positioner
            sideOffset={4}
            alignItemWithTrigger={false}
            className="z-50 select-none outline-none"
          >
            <BaseSelect.Popup className="gf-ds-popup z-50 max-h-[min(320px,var(--available-height))] min-w-[var(--anchor-width)] overflow-y-auto overscroll-contain p-1">
              <BaseSelect.List>
                {options.map((option) => (
                  <BaseSelect.Item
                    key={option.value}
                    value={option.value}
                    disabled={option.disabled}
                    className="gf-ds-select-item"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-0.5">
                      <BaseSelect.ItemText className="truncate text-[12px] leading-[1.25]">
                        {option.label}
                      </BaseSelect.ItemText>
                      {option.description ? (
                        <span className="truncate text-[10.5px] leading-[1.25] text-ink-3">
                          {option.description}
                        </span>
                      ) : null}
                    </div>
                    <BaseSelect.ItemIndicator className="flex shrink-0 items-center text-ink">
                      <Check size={13} weight="bold" aria-hidden="true" />
                    </BaseSelect.ItemIndicator>
                  </BaseSelect.Item>
                ))}
              </BaseSelect.List>
            </BaseSelect.Popup>
          </BaseSelect.Positioner>
        </BaseSelect.Portal>
      </div>
    </BaseSelect.Root>
  );
}

export default Select;
