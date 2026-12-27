// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Formats milliseconds as monospaced `MM:SS.mmm` timecode.
 * Values are clamped at zero; minutes expand past 99 if needed.
 */
export function formatTimecode(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalMs = Math.floor(safe + 1e-6);
  const millis = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}
