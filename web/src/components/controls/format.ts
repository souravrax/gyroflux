// SPDX-License-Identifier: GPL-3.0-or-later

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function decimalsOf(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const text = value.toString();
  if (text.includes('e-')) {
    const [base, exponent] = text.split('e-');
    const baseDecimals = (base.split('.')[1] ?? '').length;
    return Math.min(8, baseDecimals + Number(exponent));
  }
  return Math.min(8, (text.split('.')[1] ?? '').length);
}

/** Clamp to `[min, max]` and snap to the nearest step measured from `min`. */
export function quantize(value: number, min: number, max: number, step: number): number {
  const safeStep = step > 0 ? step : 1;
  const snapped = Math.round((value - min) / safeStep) * safeStep + min;
  const factor = 10 ** Math.min(8, decimalsOf(safeStep));
  const rounded = Math.round(snapped * factor) / factor;
  return clamp(rounded, min, max);
}

export function formatNumber(value: number, precision = 0): string {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(precision);
}

/** `MM:SS.mmm` timecode (minutes may exceed 59 for long clips). */
export function formatTimecode(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalMs = Math.round(safe);
  const minutes = Math.floor(totalMs / 60000);
  const seconds = Math.floor((totalMs % 60000) / 1000);
  const millis = totalMs % 1000;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) return `${Math.round(value)} B`;
  const fixed =
    value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
  return `${fixed} ${units[unitIndex]}`;
}

export function formatFps(fps: number): string {
  if (!Number.isFinite(fps) || fps <= 0) return '—';
  return Number.isInteger(fps) ? String(fps) : fps.toFixed(2);
}

export function formatResolution(width: number, height: number): string {
  return `${Math.round(width)}×${Math.round(height)}`;
}

/** `MM:SS` countdown for export ETA readouts. */
export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
