// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { WarningCircle, X } from '@phosphor-icons/react';

export interface ToastItem {
  id: string;
  message: string;
  tone?: 'default' | 'error';
  /** Auto-dismiss delay in ms. Set to 0 to keep the toast until dismissed manually. */
  durationMs?: number;
}

export interface ToastProps {
  toast: ToastItem;
  onDismiss: (id: string) => void;
}

export interface ToastStackProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
  className?: string;
}

export function Toast({ toast, onDismiss }: ToastProps) {
  const duration = toast.durationMs ?? 4500;
  const onDismissRef = useRef(onDismiss);

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (!Number.isFinite(duration) || duration <= 0) return;
    const timer = window.setTimeout(() => onDismissRef.current(toast.id), duration);
    return () => window.clearTimeout(timer);
  }, [duration, toast.id]);

  return (
    <div
      className="gf-toast pointer-events-auto flex max-w-[360px] items-start gap-2.5 rounded-[8px] border border-hairline bg-panel px-3 py-2.5 text-ink shadow-[var(--shadow-panel)]"
      role={toast.tone === 'error' ? 'alert' : 'status'}
    >
      {toast.tone === 'error' ? (
        <WarningCircle
          size={14}
          weight="regular"
          className="mt-[1px] shrink-0 text-ink-2"
          aria-hidden="true"
        />
      ) : null}
      <span className="min-w-0 flex-1 text-[12px] leading-snug break-words">{toast.message}</span>
      <button
        type="button"
        className="gf-btn gf-btn-ghost gf-btn-icon -mr-1.5 -mt-1 h-6 w-6 shrink-0"
        aria-label="Dismiss notification"
        onClick={() => onDismiss(toast.id)}
      >
        <X size={13} weight="bold" aria-hidden="true" />
      </button>
    </div>
  );
}

export function ToastStack({ toasts, onDismiss, className }: ToastStackProps) {
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      aria-label="Notifications"
      aria-live="polite"
      className={[
        'pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col items-end gap-2',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {toasts.map((toast) => (
        <Toast key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>,
    document.body,
  );
}

export default ToastStack;
