// SPDX-License-Identifier: GPL-3.0-or-later
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { GyroChartData } from '../../contracts/types';

export interface GyroTimelineHandle {
  setPlayheadMs: (ms: number) => void;
}

export interface GyroTimelineProps {
  chartData: GyroChartData | null;
  durationMs: number;
  trimStartMs: number;
  trimEndMs: number;
  onSeek: (timeMs: number) => void;
  onTrimChange: (startMs: number, endMs: number) => void;
}

type AxisKey = 'x' | 'y' | 'z';
type AxisVisibility = Record<AxisKey, boolean>;
type TraceMode = 'smooth' | 'raw';

type DragState =
  | { kind: 'scrub'; pointerId: number }
  | { kind: 'trim-start' | 'trim-end'; pointerId: number }
  | { kind: 'pan'; pointerId: number; startX: number; startViewStart: number };

interface DrawScratch {
  counts: Int32Array;
  mins: Float32Array;
  maxs: Float32Array;
  xs: Float32Array;
}

const PAD_LEFT = 8;
const PAD_RIGHT = 8;
const PAD_TOP = 13;
const RULER_HEIGHT = 18;
const MIN_ZOOM = 1;
const MAX_ZOOM = 20;
const MIN_TRIM_GAP_MS = 100;
const TRIM_HIT_PX = 10;
const MAX_DPR = 3;

const COLORS = {
  x: '#C27878', // muted warm slate-rose — P / Pitch
  y: '#6FA88B', // muted sage — R / Roll
  z: '#7398B5', // muted steel — Y / Yaw
  spike: '#D4A359', // muted amber — impulse glitch ticks
  playhead: '#E4E4E7',
} as const;

const AXES: ReadonlyArray<{
  key: AxisKey;
  code: string;
  label: string;
  color: string;
}> = [
  { key: 'z', code: 'Y', label: 'Yaw', color: COLORS.z },
  { key: 'x', code: 'P', label: 'Pitch', color: COLORS.x },
  { key: 'y', code: 'R', label: 'Roll', color: COLORS.y },
];

const UI_MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const TICK_STEPS_MS = [
  100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 1800000,
];

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

function lowerBound(arr: ArrayLike<number>, value: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(arr: ArrayLike<number>, value: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function pickTickStep(spanMs: number, plotWidth: number): number {
  const targetPx = 74;
  for (let i = 0; i < TICK_STEPS_MS.length; i++) {
    const step = TICK_STEPS_MS[i];
    if ((step / spanMs) * plotWidth >= targetPx) return step;
  }
  return TICK_STEPS_MS[TICK_STEPS_MS.length - 1];
}

function formatRulerLabel(ms: number, stepMs: number): string {
  const safe = Math.max(0, ms);
  const totalSec = Math.floor(safe / 1000);
  const mm = Math.floor(totalSec / 60);
  const ss = totalSec % 60;
  const mmStr = String(mm).padStart(2, '0');
  const ssStr = String(ss).padStart(2, '0');
  if (stepMs < 1000) {
    const tenths = Math.floor((safe % 1000) / 100);
    return `${mmStr}:${ssStr}.${tenths}`;
  }
  return `${mmStr}:${ssStr}`;
}

const HEADER_BTN_BASE =
  'inline-flex h-[18px] items-center justify-center gap-1 rounded-[5px] border px-1.5 font-mono text-[10px] leading-none ' +
  'transition-[transform,background-color,border-color,color,opacity] duration-150 active:scale-[0.975] ' +
  'focus-visible:outline-none focus-visible:border-white/30';

export const GyroTimeline = forwardRef<GyroTimelineHandle, GyroTimelineProps>(function GyroTimeline(
  { chartData, durationMs, trimStartMs, trimEndMs, onSeek, onTrimChange },
  ref
) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [axisVis, setAxisVis] = useState<AxisVisibility>({ x: true, y: true, z: true });
  const [mode, setMode] = useState<TraceMode>('smooth');
  const [zoom, setZoom] = useState(1);

  const sizeRef = useRef({ w: 0, h: 0 });
  const playheadRef = useRef(0);
  const viewRef = useRef({ zoom: 1, startMs: 0 });
  const durRef = useRef(0);
  const trimPropsRef = useRef({ start: 0, end: 0 });
  const dragTrimRef = useRef<{ start: number; end: number } | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const rafRef = useRef<number | null>(null);
  const drawRef = useRef<() => void>(() => {});
  const scratchRef = useRef<DrawScratch>({
    counts: new Int32Array(0),
    mins: new Float32Array(0),
    maxs: new Float32Array(0),
    xs: new Float32Array(0),
  });
  const onSeekRef = useRef(onSeek);
  const onTrimChangeRef = useRef(onTrimChange);

  // Effective duration: fall back to last telemetry sample when no video duration yet.
  const effDuration = useMemo(() => {
    if (Number.isFinite(durationMs) && durationMs > 0) return durationMs;
    if (chartData && chartData.timestampsMs.length > 0) {
      const last = chartData.timestampsMs[chartData.timestampsMs.length - 1];
      if (Number.isFinite(last) && last > 0) return last;
    }
    return 0;
  }, [durationMs, chartData]);

  // Shared amplitude scale for all visible axes (precomputed outside the draw loop).
  const maxAbs = useMemo(() => {
    if (!chartData) return 0;
    let m = 0;
    const scan = (arr: Float32Array) => {
      for (let i = 0; i < arr.length; i++) {
        const a = Math.abs(arr[i]);
        if (a > m) m = a;
      }
    };
    if (axisVis.x) {
      scan(chartData.rawX);
      scan(chartData.smoothX);
    }
    if (axisVis.y) {
      scan(chartData.rawY);
      scan(chartData.smoothY);
    }
    if (axisVis.z) {
      scan(chartData.rawZ);
      scan(chartData.smoothZ);
    }
    return m;
  }, [chartData, axisVis]);

  const ensureScratch = useCallback((needCols: number, needPts: number): DrawScratch => {
    let s = scratchRef.current;
    if (s.counts.length < needCols || s.xs.length < needPts) {
      const capCols = Math.max(needCols, 256);
      const capPts = Math.max(needPts, 256);
      s = {
        counts: new Int32Array(capCols),
        mins: new Float32Array(capCols),
        maxs: new Float32Array(capCols),
        xs: new Float32Array(capPts),
      };
      scratchRef.current = s;
    }
    return s;
  }, []);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      drawRef.current();
    });
  }, []);

  // ---------------------------------------------------------------------------
  // Canvas draw routine (reads playhead / view from refs for 60fps updates)
  // ---------------------------------------------------------------------------
  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { w: W, h: H } = sizeRef.current;
    if (W <= 0 || H <= 0) return;

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    const dprRaw = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const dpr = Math.min(Math.max(dprRaw, 1), MAX_DPR);
    const backW = Math.max(1, Math.round(W * dpr));
    const backH = Math.max(1, Math.round(H * dpr));
    if (canvas.width !== backW || canvas.height !== backH) {
      canvas.width = backW;
      canvas.height = backH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#131317';
    ctx.fillRect(0, 0, W, H);

    const plotW = Math.max(1, W - PAD_LEFT - PAD_RIGHT);
    const plotRight = PAD_LEFT + plotW;
    const plotTop = PAD_TOP;
    const plotBottom = Math.max(plotTop + 1, H - RULER_HEIGHT);
    const plotH = plotBottom - plotTop;
    const midY = plotTop + plotH / 2;
    const halfY = (plotH / 2) * 0.9;

    const dur = durRef.current;
    const hasDuration = dur > 0;
    const safeDur = hasDuration ? dur : 1;
    const view = viewRef.current;
    const zoomNow = clamp(view.zoom, MIN_ZOOM, MAX_ZOOM);
    const span = safeDur / zoomNow;
    const viewStart = hasDuration ? clamp(view.startMs, 0, Math.max(0, safeDur - span)) : 0;
    const viewEnd = viewStart + span;
    const timeToX = (t: number) => PAD_LEFT + ((t - viewStart) / span) * plotW;
    const snap = (v: number) => Math.round(v) + ((Math.round(dpr) & 1) ? 0.5 / dpr : 0);

    // ---- Subtle horizontal grid + zero line ----
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.035)';
    for (let k = -2; k <= 2; k++) {
      if (k === 0) continue;
      const gy = snap(midY + (k / 2) * halfY);
      ctx.beginPath();
      ctx.moveTo(PAD_LEFT, gy);
      ctx.lineTo(plotRight, gy);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.beginPath();
    ctx.moveTo(PAD_LEFT, snap(midY));
    ctx.lineTo(plotRight, snap(midY));
    ctx.stroke();

    // ---- Curves ----
    const data = chartData;
    const yScale = maxAbs > 1e-6 ? maxAbs : 1;
    const yFor = (v: number) => midY - (v / yScale) * halfY;
    const hasCurves =
      data !== null &&
      data.timestampsMs.length > 1 &&
      hasDuration &&
      (axisVis.x || axisVis.y || axisVis.z);

    if (hasCurves && data) {
      const ts = data.timestampsMs;
      const n = ts.length;
      const i0 = Math.max(0, lowerBound(ts, viewStart) - 1);
      const i1 = Math.min(n - 1, upperBound(ts, viewEnd));
      const count = i1 - i0 + 1;

      if (count > 1) {
        const cols = Math.max(1, Math.ceil(plotW));
        const scratch = ensureScratch(cols, count);
        const xs = scratch.xs;
        for (let k = 0; k < count; k++) {
          xs[k] = ((ts[i0 + k] - viewStart) / span) * plotW;
        }
        const useDirect = count <= cols * 1.25;
        const counts = scratch.counts;
        const mins = scratch.mins;
        const maxs = scratch.maxs;

        const strokeSeries = (arr: Float32Array, color: string, width: number, alpha: number) => {
          if (alpha <= 0) return;
          ctx.globalAlpha = alpha;
          ctx.strokeStyle = color;
          ctx.lineWidth = width;
          ctx.lineJoin = 'round';
          ctx.lineCap = 'round';
          ctx.beginPath();

          if (useDirect) {
            let pen = false;
            for (let k = 0; k < count; k++) {
              const v = arr[i0 + k];
              if (!Number.isFinite(v)) {
                pen = false;
                continue;
              }
              const x = PAD_LEFT + xs[k];
              const y = yFor(v);
              if (!pen) {
                ctx.moveTo(x, y);
                pen = true;
              } else {
                ctx.lineTo(x, y);
              }
            }
          } else {
            // Min-max decimation per pixel column keeps 2000+ samples razor-sharp.
            counts.fill(0, 0, cols);
            for (let k = 0; k < count; k++) {
              const v = arr[i0 + k];
              if (!Number.isFinite(v)) continue;
              let c = Math.floor(xs[k]);
              if (c < 0) c = 0;
              else if (c >= cols) c = cols - 1;
              if (counts[c] === 0) {
                counts[c] = 1;
                mins[c] = v;
                maxs[c] = v;
              } else {
                if (v < mins[c]) mins[c] = v;
                if (v > maxs[c]) maxs[c] = v;
              }
            }
            let prev = NaN;
            let pen = false;
            for (let c = 0; c < cols; c++) {
              if (counts[c] === 0) continue;
              const lo = mins[c];
              const hi = maxs[c];
              const x = PAD_LEFT + c + 0.5;
              const yLo = yFor(lo);
              const yHi = yFor(hi);
              if (!pen || Number.isNaN(prev)) {
                ctx.moveTo(x, yLo);
                if (hi !== lo) ctx.lineTo(x, yHi);
                prev = hi;
                pen = true;
              } else if (Math.abs(hi - prev) <= Math.abs(lo - prev)) {
                ctx.lineTo(x, yHi);
                if (hi !== lo) ctx.lineTo(x, yLo);
                prev = lo;
              } else {
                ctx.lineTo(x, yLo);
                if (hi !== lo) ctx.lineTo(x, yHi);
                prev = hi;
              }
            }
          }

          ctx.stroke();
          ctx.globalAlpha = 1;
        };

        ctx.save();
        ctx.beginPath();
        ctx.rect(PAD_LEFT, plotTop, plotW, plotH);
        ctx.clip();

        const smoothMode = mode === 'smooth';
        const rawWidth = smoothMode ? 1 : 1.5;
        const rawAlpha = smoothMode ? 0.28 : 0.95;
        const smoothWidth = smoothMode ? 1.5 : 1;
        const smoothAlpha = smoothMode ? 0.95 : 0.22;

        // Raw traces first (faint ghost in Smoothed mode, emphasized in Raw mode).
        if (axisVis.x) strokeSeries(data.rawX, COLORS.x, rawWidth, rawAlpha);
        if (axisVis.y) strokeSeries(data.rawY, COLORS.y, rawWidth, rawAlpha);
        if (axisVis.z) strokeSeries(data.rawZ, COLORS.z, rawWidth, rawAlpha);

        // Smoothed traces on top.
        if (axisVis.x) strokeSeries(data.smoothX, COLORS.x, smoothWidth, smoothAlpha);
        if (axisVis.y) strokeSeries(data.smoothY, COLORS.y, smoothWidth, smoothAlpha);
        if (axisVis.z) strokeSeries(data.smoothZ, COLORS.z, smoothWidth, smoothAlpha);

        ctx.restore();
        ctx.lineCap = 'butt';
        ctx.lineJoin = 'miter';
      }
    }

    if (!hasCurves && hasDuration) {
      ctx.fillStyle = 'rgba(255,255,255,0.22)';
      ctx.font = `600 10px ${UI_MONO}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('NO GYRO TELEMETRY', PAD_LEFT + plotW / 2, midY);
    }

    // ---- Effective trim range (optimistic while dragging handles) ----
    const dragTrim = dragTrimRef.current;
    let trimStart = dragTrim ? dragTrim.start : trimStartMs;
    let trimEnd = dragTrim ? dragTrim.end : trimEndMs;
    trimStart = clamp(trimStart, 0, safeDur);
    trimEnd = clamp(trimEnd, 0, safeDur);
    if (trimEnd < trimStart) trimEnd = trimStart;
    const trimStartX = timeToX(trimStart);
    const trimEndX = timeToX(trimEnd);

    // ---- Dim regions outside [trimStart, trimEnd] ----
    if (hasDuration) {
      const clampedStartX = clamp(trimStartX, PAD_LEFT, plotRight);
      const clampedEndX = clamp(trimEndX, PAD_LEFT, plotRight);
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      if (clampedStartX > PAD_LEFT) {
        ctx.fillRect(PAD_LEFT, plotTop, clampedStartX - PAD_LEFT, plotH);
      }
      if (clampedEndX < plotRight) {
        ctx.fillRect(clampedEndX, plotTop, plotRight - clampedEndX, plotH);
      }
    }

    // ---- Time tick ruler ----
    ctx.lineWidth = 1;
    if (hasDuration) {
      ctx.strokeStyle = 'rgba(255,255,255,0.07)';
      ctx.beginPath();
      ctx.moveTo(PAD_LEFT, snap(plotBottom));
      ctx.lineTo(plotRight, snap(plotBottom));
      ctx.stroke();

      const step = pickTickStep(span, plotW);
      const firstTick = Math.ceil((viewStart - 1e-6) / step) * step;
      ctx.font = `500 10px ${UI_MONO}`;
      ctx.textBaseline = 'top';
      const labelY = plotBottom + 5;
      const bottomSnap = snap(plotBottom);

      for (let t = firstTick; t <= viewEnd + 1e-6; t += step) {
        if (t < -1e-6) continue;
        const xRaw = timeToX(t);
        if (xRaw < PAD_LEFT - 0.5 || xRaw > plotRight + 0.5) continue;
        const x = snap(xRaw);

        ctx.strokeStyle = 'rgba(255,255,255,0.045)';
        ctx.beginPath();
        ctx.moveTo(x, plotTop);
        ctx.lineTo(x, plotBottom);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(255,255,255,0.16)';
        ctx.beginPath();
        ctx.moveTo(x, bottomSnap);
        ctx.lineTo(x, bottomSnap + 4);
        ctx.stroke();

        const label = formatRulerLabel(t, step);
        let textX = xRaw;
        if (xRaw < PAD_LEFT + 18) {
          ctx.textAlign = 'left';
          textX = PAD_LEFT;
        } else if (xRaw > plotRight - 18) {
          ctx.textAlign = 'right';
          textX = plotRight;
        } else {
          ctx.textAlign = 'center';
        }
        ctx.fillStyle = 'rgba(255,255,255,0.38)';
        ctx.fillText(label, textX, labelY);
      }
    }

    // ---- Gyro impulse glitch tick markers ----
    if (data && data.spikeTimestampsMs.length > 0 && hasDuration) {
      const spikes = data.spikeTimestampsMs;
      const diamondY = PAD_TOP - 4;
      for (let i = 0; i < spikes.length; i++) {
        const t = spikes[i];
        if (t < viewStart || t > viewEnd) continue;
        const xRaw = timeToX(t);
        if (xRaw < PAD_LEFT - 4 || xRaw > plotRight + 4) continue;
        const x = snap(xRaw);
        const inTrim = t >= trimStart && t <= trimEnd;
        const a = inTrim ? 1 : 0.4;

        ctx.strokeStyle = COLORS.spike;
        ctx.globalAlpha = a * 0.55;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, plotTop);
        ctx.lineTo(x, plotBottom);
        ctx.stroke();

        ctx.globalAlpha = a;
        ctx.fillStyle = COLORS.spike;
        ctx.beginPath();
        ctx.moveTo(x, diamondY - 3.5);
        ctx.lineTo(x + 3, diamondY);
        ctx.lineTo(x, diamondY + 3.5);
        ctx.lineTo(x - 3, diamondY);
        ctx.closePath();
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    // ---- Trim In / Trim Out handles with subtle corner brackets ----
    if (hasDuration) {
      const drawTrimHandle = (xRaw: number, inward: 1 | -1) => {
        if (xRaw < PAD_LEFT - 0.5 || xRaw > plotRight + 0.5) return;
        const x = snap(xRaw);
        const top = PAD_TOP - 4;
        const bottom = plotBottom + 2;
        const topSnap = snap(top);
        const bottomSnap = snap(bottom);

        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(228,228,231,0.45)';
        ctx.beginPath();
        ctx.moveTo(x, top);
        ctx.lineTo(x, bottom);
        ctx.stroke();

        const arm = 6;
        const leg = 5;
        ctx.strokeStyle = 'rgba(228,228,231,0.88)';
        ctx.beginPath();
        ctx.moveTo(x + inward * arm, topSnap);
        ctx.lineTo(x, topSnap);
        ctx.lineTo(x, topSnap + leg);
        ctx.moveTo(x + inward * arm, bottomSnap);
        ctx.lineTo(x, bottomSnap);
        ctx.lineTo(x, bottomSnap - leg);
        ctx.stroke();
      };
      drawTrimHandle(trimStartX, 1);
      drawTrimHandle(trimEndX, -1);
    }

    // ---- Playhead ----
    if (hasDuration) {
      const playT = clamp(playheadRef.current, 0, safeDur);
      const rawX = timeToX(playT);
      if (rawX >= PAD_LEFT - 0.5 && rawX <= plotRight + 0.5) {
        const x = snap(rawX);
        ctx.strokeStyle = 'rgba(228,228,231,0.92)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, PAD_TOP - 8);
        ctx.lineTo(x, H - 2);
        ctx.stroke();

        // Minimal top cap
        ctx.fillStyle = COLORS.playhead;
        ctx.fillRect(Math.round(rawX) - 3, PAD_TOP - 8, 6, 2);
      }
    }
  }, [axisVis, chartData, ensureScratch, maxAbs, mode, trimEndMs, trimStartMs]);

  drawRef.current = draw;

  // Keep latest props/callbacks reachable from stable handlers.
  useLayoutEffect(() => {
    durRef.current = effDuration;
    trimPropsRef.current = { start: trimStartMs, end: trimEndMs };
    onSeekRef.current = onSeek;
    onTrimChangeRef.current = onTrimChange;
  });

  // Redraw whenever anything that affects the static scene changes.
  useEffect(() => {
    scheduleDraw();
  }, [draw, scheduleDraw]);

  // Initial measure + ResizeObserver driven high-DPI sizing.
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const measure = () => {
      const rect = wrap.getBoundingClientRect();
      const w = Math.max(0, rect.width);
      const h = Math.max(0, rect.height);
      if (Math.abs(w - sizeRef.current.w) < 0.01 && Math.abs(h - sizeRef.current.h) < 0.01) return;
      sizeRef.current = { w, h };
      scheduleDraw();
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [scheduleDraw]);

  // Reset zoom/pan when a new media duration is loaded.
  useEffect(() => {
    viewRef.current = { zoom: 1, startMs: 0 };
    setZoom(1);
    scheduleDraw();
  }, [durationMs, scheduleDraw]);

  // Cancel any pending animation frame on unmount.
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  const setPlayheadMs = useCallback(
    (ms: number) => {
      const dur = durRef.current;
      const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
      const clamped = dur > 0 ? Math.min(safe, dur) : safe;
      if (clamped === playheadRef.current) return;
      playheadRef.current = clamped;
      scheduleDraw();
    },
    [scheduleDraw]
  );

  useImperativeHandle(ref, () => ({ setPlayheadMs }), [setPlayheadMs]);

  const resetZoom = useCallback(() => {
    viewRef.current = { zoom: 1, startMs: 0 };
    setZoom(1);
    scheduleDraw();
  }, [scheduleDraw]);

  const toggleAxis = (key: AxisKey) => {
    setAxisVis((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // ---------------------------------------------------------------------------
  // Geometry helpers for pointer / wheel interactions (read refs, never state)
  // ---------------------------------------------------------------------------
  const getGeometry = useCallback(() => {
    const { w } = sizeRef.current;
    const plotW = Math.max(1, w - PAD_LEFT - PAD_RIGHT);
    const dur = durRef.current;
    const view = viewRef.current;
    const zoomNow = clamp(view.zoom, MIN_ZOOM, MAX_ZOOM);
    const span = dur > 0 ? dur / zoomNow : 1;
    const maxStart = Math.max(0, dur - span);
    const start = dur > 0 ? clamp(view.startMs, 0, maxStart) : 0;
    return { plotW, dur, span, start, end: start + span, maxStart, zoom: zoomNow };
  }, []);

  const hitTrim = useCallback(
    (x: number): 'trim-start' | 'trim-end' | null => {
      const g = getGeometry();
      if (g.dur <= 0 || g.plotW <= 0) return null;
      const active = dragTrimRef.current ?? trimPropsRef.current;
      const tStart = clamp(active.start, 0, g.dur);
      const tEnd = clamp(active.end, 0, g.dur);
      const xs = PAD_LEFT + ((tStart - g.start) / g.span) * g.plotW;
      const xe = PAD_LEFT + ((tEnd - g.start) / g.span) * g.plotW;
      const plotRight = PAD_LEFT + g.plotW;
      const inView = (hx: number) => hx >= PAD_LEFT - TRIM_HIT_PX && hx <= plotRight + TRIM_HIT_PX;
      const ds = inView(xs) ? Math.abs(x - xs) : Infinity;
      const de = inView(xe) ? Math.abs(x - xe) : Infinity;
      if (ds <= TRIM_HIT_PX && ds <= de) return 'trim-start';
      if (de <= TRIM_HIT_PX) return 'trim-end';
      return null;
    },
    [getGeometry]
  );

  const getLocalX = useCallback((clientX: number): number => {
    const canvas = canvasRef.current;
    if (!canvas) return 0;
    return clientX - canvas.getBoundingClientRect().left;
  }, []);

  // ---------------------------------------------------------------------------
  // Pointer interactions (all via Pointer Capture)
  // ---------------------------------------------------------------------------
  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const g = getGeometry();
    if (g.dur <= 0) return;
    const x = getLocalX(e.clientX);

    // Middle-click drag pans horizontally when zoomed.
    if (e.button === 1) {
      if (g.zoom > MIN_ZOOM + 0.001) {
        e.preventDefault();
        canvas.setPointerCapture(e.pointerId);
        dragRef.current = {
          kind: 'pan',
          pointerId: e.pointerId,
          startX: e.clientX,
          startViewStart: g.start,
        };
        canvas.style.cursor = 'grabbing';
      }
      return;
    }
    if (e.button !== 0) return;

    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);

    const hit = hitTrim(x);
    if (hit) {
      const active = dragTrimRef.current ?? trimPropsRef.current;
      dragTrimRef.current = {
        start: clamp(active.start, 0, g.dur),
        end: clamp(active.end, 0, g.dur),
      };
      dragRef.current = { kind: hit, pointerId: e.pointerId };
      canvas.style.cursor = 'ew-resize';
      scheduleDraw();
      return;
    }

    const t = clamp(g.start + ((x - PAD_LEFT) / g.plotW) * g.span, 0, g.dur);
    dragRef.current = { kind: 'scrub', pointerId: e.pointerId };
    playheadRef.current = t;
    scheduleDraw();
    onSeekRef.current(t);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const drag = dragRef.current;
    const x = getLocalX(e.clientX);

    if (!drag) {
      canvas.style.cursor = hitTrim(x) ? 'ew-resize' : 'crosshair';
      return;
    }
    if (drag.pointerId !== e.pointerId) return;
    const g = getGeometry();
    if (g.dur <= 0) return;

    if (drag.kind === 'scrub') {
      const t = clamp(g.start + ((x - PAD_LEFT) / g.plotW) * g.span, 0, g.dur);
      if (t !== playheadRef.current) {
        playheadRef.current = t;
        scheduleDraw();
        onSeekRef.current(t);
      }
      return;
    }

    if (drag.kind === 'trim-start' || drag.kind === 'trim-end') {
      const rawT = clamp(g.start + ((x - PAD_LEFT) / g.plotW) * g.span, 0, g.dur);
      const cur = dragTrimRef.current ?? {
        start: clamp(trimPropsRef.current.start, 0, g.dur),
        end: clamp(trimPropsRef.current.end, 0, g.dur),
      };
      const prevStart = clamp(cur.start, 0, g.dur);
      const prevEnd = clamp(cur.end, 0, g.dur);
      const gap = Math.min(MIN_TRIM_GAP_MS, g.dur);
      let start = prevStart;
      let end = prevEnd;

      if (drag.kind === 'trim-start') {
        const maxStart = Math.max(0, prevEnd - gap);
        start = clamp(Math.round(rawT), 0, maxStart);
      } else {
        const minEnd = Math.min(g.dur, prevStart + gap);
        end = clamp(Math.round(rawT), minEnd, g.dur);
      }

      dragTrimRef.current = { start, end };
      if (start !== prevStart || end !== prevEnd) {
        scheduleDraw();
        onTrimChangeRef.current(start, end);
      }
      return;
    }

    if (drag.kind === 'pan') {
      const dx = e.clientX - drag.startX;
      const deltaMs = -(dx / g.plotW) * g.span;
      const nextStart = clamp(drag.startViewStart + deltaMs, 0, g.maxStart);
      viewRef.current = { zoom: viewRef.current.zoom, startMs: nextStart };
      scheduleDraw();
    }
  };

  const finishDrag = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const canvas = canvasRef.current;
    dragRef.current = null;
    if (canvas && canvas.hasPointerCapture(e.pointerId)) {
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch {
        /* capture may already be released */
      }
    }
    if (drag.kind === 'trim-start' || drag.kind === 'trim-end') {
      dragTrimRef.current = null;
      scheduleDraw();
    }
    if (canvas) {
      const x = getLocalX(e.clientX);
      canvas.style.cursor = hitTrim(x) ? 'ew-resize' : 'crosshair';
    }
  };

  const handleLostPointerCapture = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (drag.kind === 'trim-start' || drag.kind === 'trim-end') {
      dragTrimRef.current = null;
      scheduleDraw();
    }
  };

  // ---------------------------------------------------------------------------
  // Wheel zoom / pan (non-passive native listener so preventDefault works)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (e: WheelEvent) => {
      const g = getGeometry();
      if (g.dur <= 0) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0) return;

      const x = e.clientX - rect.left;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
      const dy = e.deltaY * unit;
      const dx = e.deltaX * unit;

      // Ctrl/Cmd + wheel (and trackpad pinch, which reports ctrlKey) → zoom.
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = Math.exp(-dy * 0.0025);
        const prevZoom = g.zoom;
        const nextZoom = clamp(prevZoom * factor, MIN_ZOOM, MAX_ZOOM);
        if (Math.abs(nextZoom - prevZoom) < 1e-4) return;

        const ratio = clamp((x - PAD_LEFT) / g.plotW, 0, 1);
        const anchorTime = g.start + ratio * g.span;
        const nextSpan = g.dur / nextZoom;
        const nextMaxStart = Math.max(0, g.dur - nextSpan);
        const nextStart = clamp(anchorTime - ratio * nextSpan, 0, nextMaxStart);

        viewRef.current = { zoom: nextZoom, startMs: nextStart };
        setZoom(nextZoom);
        scheduleDraw();
        return;
      }

      // Horizontal wheel or Shift + wheel → pan when zoomed.
      const wantsPan = e.shiftKey || Math.abs(dx) > Math.abs(dy);
      if (wantsPan && g.zoom > MIN_ZOOM + 0.001) {
        e.preventDefault();
        const deltaPx = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        const deltaMs = (deltaPx / g.plotW) * g.span;
        const nextStart = clamp(g.start + deltaMs, 0, g.maxStart);
        viewRef.current = { zoom: g.zoom, startMs: nextStart };
        scheduleDraw();
      }
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [getGeometry, scheduleDraw]);

  const spikeCount = chartData ? chartData.spikeTimestampsMs.length : 0;
  const zoomed = zoom > 1.01;
  const zoomLabel = (Math.round(zoom * 10) / 10).toString();

  return (
    <div className="flex h-full min-h-[132px] w-full select-none flex-col overflow-hidden bg-[#131317]">
      {/* 28px minimal header strip */}
      <div className="flex h-[28px] shrink-0 items-center gap-1.5 overflow-hidden border-b border-white/[0.06] bg-[#131317] px-2.5 font-mono text-[10px] text-neutral-400">
        {/* Axis visibility toggles */}
        <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="Axis visibility">
          {AXES.map((axis) => {
            const visible = axisVis[axis.key];
            return (
              <button
                key={axis.key}
                type="button"
                onClick={() => toggleAxis(axis.key)}
                aria-pressed={visible}
                aria-label={`Toggle ${axis.code} ${axis.label} trace`}
                title={`${axis.code} · ${axis.label}`}
                className={cx(
                  HEADER_BTN_BASE,
                  visible
                    ? 'border-white/[0.10] bg-white/[0.07] text-neutral-200'
                    : 'border-transparent text-neutral-600 hover:text-neutral-400'
                )}
              >
                <span
                  aria-hidden="true"
                  className="h-[2px] w-2 rounded-full"
                  style={{ backgroundColor: axis.color, opacity: visible ? 1 : 0.35 }}
                />
                <span className="font-medium tracking-[0.06em]">{axis.code}</span>
              </button>
            );
          })}
        </div>

        <span aria-hidden="true" className="h-3 w-px shrink-0 bg-white/[0.08]" />

        {/* Raw / Smoothed trace mode toggle */}
        <div
          role="group"
          aria-label="Trace emphasis"
          className="flex shrink-0 items-center gap-0.5 rounded-[6px] border border-white/[0.08] bg-black/40 p-0.5"
        >
          {(['raw', 'smooth'] as const).map((m) => {
            const active = mode === m;
            return (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                aria-pressed={active}
                title={m === 'raw' ? 'Emphasize raw gyro traces' : 'Emphasize smoothed gyro traces'}
                className={cx(
                  'inline-flex h-[18px] items-center justify-center rounded-[4px] border px-1.5 font-mono text-[10px] leading-none uppercase tracking-[0.06em]',
                  'transition-[transform,background-color,border-color,color,opacity] duration-150 active:scale-[0.975]',
                  'focus-visible:outline-none focus-visible:border-white/30',
                  active
                    ? 'border-white/[0.08] bg-white/[0.10] text-neutral-100'
                    : 'border-transparent text-neutral-500 hover:text-neutral-300'
                )}
              >
                {m === 'raw' ? 'Raw' : 'Smoothed'}
              </button>
            );
          })}
        </div>

        {/* Zoom reset (only when zoomed) */}
        {zoomed && (
          <button
            type="button"
            onClick={resetZoom}
            aria-label={`Reset zoom from ${zoomLabel}× to 1×`}
            title="Reset zoom to 1×"
            className={cx(
              HEADER_BTN_BASE,
              'shrink-0 border-white/[0.10] bg-white/[0.06] px-2 text-neutral-300 hover:bg-white/[0.10] hover:text-neutral-100'
            )}
          >
            <span className="tabular-nums">{zoomLabel}×</span>
            <span aria-hidden="true" className="h-2.5 w-px bg-white/15" />
            <span className="uppercase tracking-[0.08em]">1×</span>
          </button>
        )}

        {/* Impulse glitch count indicator */}
        <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
          {spikeCount > 0 && (
            <span
              className="inline-flex items-center gap-1 whitespace-nowrap text-[10px] tracking-[0.06em] text-neutral-500"
              title="Gyro impulse glitches detected"
            >
              <span aria-hidden="true" className="text-[8px] leading-none">
                ◆
              </span>
              <span className="tabular-nums">{spikeCount}</span>
              <span>{spikeCount === 1 ? 'glitch' : 'glitches'}</span>
            </span>
          )}
        </div>
      </div>

      {/* High-DPI canvas */}
      <div ref={wrapRef} className="relative min-h-0 flex-1 overflow-hidden">
        <canvas
          ref={canvasRef}
          aria-label="Gyro telemetry timeline"
          title="Click or drag to scrub · Ctrl/⌘+Scroll to zoom · Shift+Scroll to pan"
          className="block h-full w-full cursor-crosshair touch-none select-none"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={handleLostPointerCapture}
          onPointerLeave={(e) => {
            if (!dragRef.current) e.currentTarget.style.cursor = 'crosshair';
          }}
          onContextMenu={(e) => e.preventDefault()}
        />
      </div>
    </div>
  );
});

GyroTimeline.displayName = 'GyroTimeline';

export default GyroTimeline;
