// SPDX-License-Identifier: GPL-3.0-or-later
import type { ReactNode } from 'react';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';

export interface SegmentedTabItem<T extends string> {
  value: T;
  label: ReactNode;
  content?: ReactNode;
  disabled?: boolean;
}

export interface SegmentedTabsProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  items: ReadonlyArray<SegmentedTabItem<T>>;
  ariaLabel?: string;
  className?: string;
  panelClassName?: string;
}

export function SegmentedTabs<T extends string>({
  value,
  onValueChange,
  items,
  ariaLabel,
  className,
  panelClassName,
}: SegmentedTabsProps<T>) {
  return (
    <BaseTabs.Root
      value={value}
      onValueChange={(next) => {
        if (typeof next === 'string' && next !== value) onValueChange(next as T);
      }}
      className={['flex flex-col gap-2', className ?? ''].filter(Boolean).join(' ')}
    >
      <BaseTabs.List aria-label={ariaLabel} className="gf-ds-tabs-list flex w-full">
        {items.map((item) => (
          <BaseTabs.Tab
            key={item.value}
            value={item.value}
            disabled={item.disabled}
            className="gf-ds-tabs-tab"
          >
            {item.label}
          </BaseTabs.Tab>
        ))}
        <BaseTabs.Indicator className="gf-ds-tabs-indicator" />
      </BaseTabs.List>

      {items.map((item) =>
        item.content !== undefined ? (
          <BaseTabs.Panel
            key={item.value}
            value={item.value}
            className={['outline-none', panelClassName ?? ''].filter(Boolean).join(' ')}
          >
            {item.content}
          </BaseTabs.Panel>
        ) : null,
      )}
    </BaseTabs.Root>
  );
}

export default SegmentedTabs;
