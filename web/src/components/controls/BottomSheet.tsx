// SPDX-License-Identifier: GPL-3.0-or-later
import type { ReactNode } from 'react';
import { BottomDrawer } from '../../ui';

export interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  headerExtra?: ReactNode;
  children: ReactNode;
}

export function BottomSheet({ open, onClose, title, headerExtra, children }: BottomSheetProps) {
  return (
    <BottomDrawer
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={title}
      headerExtra={headerExtra}
    >
      {children}
    </BottomDrawer>
  );
}

export default BottomSheet;
