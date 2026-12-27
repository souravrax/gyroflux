// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef } from 'react';

export interface TransportShortcutHandlers {
  playing: boolean;
  playbackRate: number;
  onTogglePlay: () => void;
  onStepFrames: (delta: number) => void;
  onSetPlaybackRate: (rate: number) => void;
  onSetTrimIn: () => void;
  onSetTrimOut: () => void;
  onToggleSplit: () => void;
}

const PLAYBACK_RATES = [0.25, 0.5, 1, 2] as const;

/** Returns true when keyboard focus is inside a text-entry control. */
export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  const editableHost = target.closest(
    '[contenteditable]:not([contenteditable="false"])'
  );
  if (!editableHost) return false;
  return editableHost.getAttribute('contenteditable') !== 'false';
}

/**
 * Global transport keyboard shortcuts:
 *  - Space: play / pause
 *  - ArrowLeft / ArrowRight: step -1 / +1 frame (Shift = ±10 frames)
 *  - J / K / L: reverse step, pause, play / faster (1× → 2×)
 *  - I / O: set trim in / out
 *  - S: toggle split compare
 *
 * Safely ignored while typing in inputs, textareas, selects, or contentEditable.
 */
export function useTransportShortcuts(handlers: TransportShortcutHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableShortcutTarget(e.target)) return;
      const active = document.activeElement;
      if (active && active !== e.target && isEditableShortcutTarget(active)) return;

      const h = handlersRef.current;

      if (e.code === 'Space' || e.key === ' ') {
        if (e.repeat) return;
        e.preventDefault();
        h.onTogglePlay();
        return;
      }

      switch (e.key) {
        case 'ArrowLeft':
        case 'ArrowRight': {
          e.preventDefault();
          const frames = e.shiftKey ? 10 : 1;
          h.onStepFrames(e.key === 'ArrowLeft' ? -frames : frames);
          return;
        }
        case 'j':
        case 'J':
          if (e.repeat) return;
          h.onStepFrames(-1);
          return;
        case 'k':
        case 'K':
          if (e.repeat) return;
          if (h.playing) h.onTogglePlay();
          return;
        case 'l':
        case 'L': {
          if (e.repeat) return;
          if (!h.playing) {
            h.onTogglePlay();
          } else {
            const next = PLAYBACK_RATES.find((r) => r > h.playbackRate + 1e-4) ?? 2;
            if (Math.abs(next - h.playbackRate) > 1e-4) h.onSetPlaybackRate(next);
          }
          return;
        }
        case 'i':
        case 'I':
          if (e.repeat) return;
          h.onSetTrimIn();
          return;
        case 'o':
        case 'O':
          if (e.repeat) return;
          h.onSetTrimOut();
          return;
        case 's':
        case 'S':
          if (e.repeat) return;
          h.onToggleSplit();
          return;
        default:
          return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
}
