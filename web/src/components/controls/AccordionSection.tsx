// SPDX-License-Identifier: GPL-3.0-or-later
import type { ReactNode } from 'react';
import { CollapsibleSection } from '../../ui';

export interface AccordionSectionProps {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  badge?: ReactNode;
  className?: string;
}

export function AccordionSection({
  title,
  children,
  defaultOpen = true,
  open,
  onOpenChange,
  badge,
  className,
}: AccordionSectionProps) {
  return (
    <CollapsibleSection
      title={title}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      rightSlot={badge}
      className={className}
    >
      {children}
    </CollapsibleSection>
  );
}

export default AccordionSection;
