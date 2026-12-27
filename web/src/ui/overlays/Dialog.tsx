// SPDX-License-Identifier: GPL-3.0-or-later
import type { ReactNode } from 'react';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { X } from '@phosphor-icons/react';

export interface ModalDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subtitle?: string;
  preventDismiss?: boolean;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function ModalDialog({
  open,
  onOpenChange,
  title,
  subtitle,
  preventDismiss = false,
  footer,
  children,
  className,
}: ModalDialogProps) {
  return (
    <BaseDialog.Root
      open={open}
      onOpenChange={(next, eventDetails) => {
        if (!next && preventDismiss && eventDetails.reason !== 'close-press') {
          eventDetails.cancel();
          return;
        }
        onOpenChange(next);
      }}
      disablePointerDismissal={preventDismiss}
    >
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="gf-ds-backdrop" />
        <BaseDialog.Popup
          className={['gf-ds-dialog', className ?? ''].filter(Boolean).join(' ')}
        >
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-hairline px-4 py-3.5 sm:px-5 sm:py-4">
            <div className="min-w-0 flex-1">
              <BaseDialog.Title className="truncate text-[13px] font-semibold tracking-[-0.01em] text-ink">
                {title}
              </BaseDialog.Title>
              {subtitle ? (
                <BaseDialog.Description className="mt-0.5 truncate text-[11.5px] leading-snug text-ink-2">
                  {subtitle}
                </BaseDialog.Description>
              ) : null}
            </div>
            <BaseDialog.Close
              aria-label="Close dialog"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-ink-2 outline-none transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-hover hover:text-ink active:scale-[0.975]"
            >
              <X size={14} weight="bold" aria-hidden="true" />
            </BaseDialog.Close>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3.5 sm:px-5 sm:py-4">
            {children}
          </div>

          {footer ? (
            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-hairline px-4 py-3 sm:px-5">
              {footer}
            </div>
          ) : null}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

export default ModalDialog;
