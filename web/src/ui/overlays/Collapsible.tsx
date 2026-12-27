// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import type { ReactNode } from 'react';
import { Collapsible as BaseCollapsible } from '@base-ui/react/collapsible';
import { CaretDown } from '@phosphor-icons/react';

export interface CollapsibleSectionProps {
  id?: string;
  title: string;
  icon?: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  nested?: boolean;
  rightSlot?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function CollapsibleSection({
  id,
  title,
  icon,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  nested = false,
  rightSlot,
  className,
  children,
}: CollapsibleSectionProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

  return (
    <BaseCollapsible.Root
      id={id}
      open={isOpen}
      onOpenChange={(next) => {
        if (!isControlled) setUncontrolledOpen(next);
        onOpenChange?.(next);
      }}
      className={['shrink-0', nested ? 'gf-card-nested' : 'gf-card', className ?? '']
        .filter(Boolean)
        .join(' ')}
    >
      <BaseCollapsible.Trigger
        className={[
          'group flex w-full items-center justify-between gap-2 text-left outline-none',
          'transition-[background-color,color] duration-150 ease-[var(--ease-out)] hover:bg-hover/65',
          nested ? 'px-3 py-2.5' : 'px-3.5 py-3',
        ].join(' ')}
      >
        <span className="gf-label flex min-w-0 items-center gap-2 transition-colors duration-150 group-hover:text-ink-2">
          {icon ? (
            <span
              aria-hidden="true"
              className="flex shrink-0 items-center text-ink-2 transition-colors duration-150 group-hover:text-ink"
            >
              {icon}
            </span>
          ) : null}
          <span className="truncate">{title}</span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {rightSlot}
          <CaretDown
            size={12}
            weight="bold"
            aria-hidden="true"
            className="shrink-0 text-ink-3 transition-colors duration-150 group-hover:text-ink-2"
            style={{
              transform: isOpen ? 'rotate(180deg)' : 'rotate(0deg)',
              transition: 'transform 160ms var(--ease-out)',
            }}
          />
        </span>
      </BaseCollapsible.Trigger>

      <BaseCollapsible.Panel className="gf-ds-collapsible-panel">
        <div className={nested ? 'px-3 pb-3 pt-0.5' : 'px-3.5 pb-3.5 pt-0.5'}>{children}</div>
      </BaseCollapsible.Panel>
    </BaseCollapsible.Root>
  );
}

export default CollapsibleSection;
