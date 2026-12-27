// SPDX-License-Identifier: GPL-3.0-or-later
import type { ReactNode } from 'react';
import { Drawer as BaseDrawer } from '@base-ui/react/drawer';

export interface BottomDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  headerExtra?: ReactNode;
  children: ReactNode;
}

export function BottomDrawer({
  open,
  onOpenChange,
  title,
  headerExtra,
  children,
}: BottomDrawerProps) {
  const hasHeader = Boolean(title || headerExtra);

  return (
    <BaseDrawer.Root
      open={open}
      onOpenChange={(next) => onOpenChange(next)}
      swipeDirection="down"
    >
      <BaseDrawer.Portal>
        <BaseDrawer.Backdrop className="gf-ds-backdrop" />
        <BaseDrawer.Viewport className="pointer-events-none fixed inset-0 z-50 flex items-end justify-center">
          <BaseDrawer.Popup
            aria-label={title ? undefined : 'Bottom sheet'}
            className="gf-ds-drawer-popup pointer-events-auto max-h-none w-full overflow-hidden pb-0"
          >
            <BaseDrawer.Content className="flex max-h-[84dvh] w-full flex-col outline-none">
              <div className="flex shrink-0 touch-none select-none flex-col items-center px-4 pb-2 pt-2.5">
                <span aria-hidden="true" className="h-1 w-9 rounded-full bg-hairline-strong" />
                {hasHeader ? (
                  <div
                    className={[
                      'mt-2.5 flex w-full items-center gap-2',
                      title ? 'justify-between' : 'justify-end',
                    ].join(' ')}
                  >
                    {title ? (
                      <BaseDrawer.Title className="min-w-0 truncate text-[12px] font-semibold tracking-[-0.01em] text-ink">
                        {title}
                      </BaseDrawer.Title>
                    ) : null}
                    {headerExtra}
                  </div>
                ) : null}
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-hairline px-4 py-3 pb-[max(16px,env(safe-area-inset-bottom))]">
                {children}
              </div>
            </BaseDrawer.Content>
          </BaseDrawer.Popup>
        </BaseDrawer.Viewport>
      </BaseDrawer.Portal>
    </BaseDrawer.Root>
  );
}

export default BottomDrawer;
