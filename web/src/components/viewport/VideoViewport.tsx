// SPDX-License-Identifier: GPL-3.0-or-later
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';

export interface VideoViewportProps {
  videoWidth: number;
  videoHeight: number;
  splitRatio: number | null;
  onSplitRatioChange: (ratio: number | null) => void;
  showSafeArea: boolean;
  bypass: boolean;
  onBypassHoldChange?: (held: boolean) => void;
  fpsReadout?: number;
  onCanvasReady: (canvas: HTMLCanvasElement | null) => void;
  onFileDrop?: (file: File) => void;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const SAFE_AREA_INSET = 0.05;

interface Size {
  w: number;
  h: number;
}

interface StageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function computeStage(containerW: number, containerH: number, videoW: number, videoH: number): StageRect {
  if (containerW <= 0 || containerH <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const aspect = videoW > 0 && videoH > 0 ? videoW / videoH : 16 / 9;
  let width = containerW;
  let height = width / aspect;
  if (height > containerH) {
    height = containerH;
    width = height * aspect;
  }
  width = Math.max(1, Math.round(width));
  height = Math.max(1, Math.round(height));
  return {
    left: Math.round((containerW - width) / 2),
    top: Math.round((containerH - height) / 2),
    width,
    height,
  };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable || target.closest('[contenteditable]') !== null;
}

export function VideoViewport({
  videoWidth,
  videoHeight,
  splitRatio,
  onSplitRatioChange,
  showSafeArea,
  bypass,
  onBypassHoldChange,
  fpsReadout,
  onCanvasReady,
  onFileDrop,
}: VideoViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const safeAreaRef = useRef<HTMLDivElement | null>(null);
  const splitWrapRef = useRef<HTMLDivElement | null>(null);

  // --- Layout / geometry state -------------------------------------------------
  const [viewportSize, setViewportSize] = useState<Size>({ w: 0, h: 0 });
  const [zoom, setZoom] = useState(1);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [holdBypass, setHoldBypass] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const stage = computeStage(viewportSize.w, viewportSize.h, videoWidth, videoHeight);

  // Latest-value refs used by imperative 60fps handlers and draw/transform sync.
  const stageRef = useRef<StageRect>(stage);
  const zoomRef = useRef(zoom);
  const panRef = useRef({ x: 0, y: 0 });
  const splitRatioRef = useRef<number | null>(splitRatio);
  const showSafeAreaRef = useRef(showSafeArea);
  const hoverRef = useRef(false);
  const spaceRef = useRef(false);
  const dragDepthRef = useRef(0);
  const panDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    panX: number;
    panY: number;
  } | null>(null);
  const splitDragRef = useRef<number | null>(null);
  const onSplitRatioChangeRef = useRef(onSplitRatioChange);
  const onBypassHoldChangeRef = useRef(onBypassHoldChange);
  const onCanvasReadyRef = useRef(onCanvasReady);
  const heldRef = useRef(false);

  stageRef.current = stage;
  zoomRef.current = zoom;
  splitRatioRef.current = splitRatio;
  showSafeAreaRef.current = showSafeArea;
  onSplitRatioChangeRef.current = onSplitRatioChange;
  onBypassHoldChangeRef.current = onBypassHoldChange;
  onCanvasReadyRef.current = onCanvasReady;

  // --- Imperative GPU transform / overlay geometry (zero React re-renders) -----
  const updateTransforms = useCallback(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const { x: px, y: py } = panRef.current;
    const z = zoomRef.current;
    frame.style.transform = `translate3d(${px}px, ${py}px, 0) scale(${z})`;

    const s = stageRef.current;
    const w = s.width * z;
    const h = s.height * z;
    const cx = s.left + s.width / 2 + px;
    const cy = s.top + s.height / 2 + py;
    const left = cx - w / 2;
    const top = cy - h / 2;

    const safe = safeAreaRef.current;
    if (safe) {
      safe.style.left = `${left + w * SAFE_AREA_INSET}px`;
      safe.style.top = `${top + h * SAFE_AREA_INSET}px`;
      safe.style.width = `${w * (1 - SAFE_AREA_INSET * 2)}px`;
      safe.style.height = `${h * (1 - SAFE_AREA_INSET * 2)}px`;
    }

    const split = splitWrapRef.current;
    const ratio = splitRatioRef.current;
    if (split && ratio !== null) {
      split.style.left = `${left + ratio * w}px`;
      split.style.top = `${top}px`;
      split.style.height = `${h}px`;
    }
  }, []);

  const getScreenRect = useCallback(() => {
    const s = stageRef.current;
    const z = zoomRef.current;
    const p = panRef.current;
    const w = s.width * z;
    const h = s.height * z;
    return {
      left: s.left + s.width / 2 + p.x - w / 2,
      top: s.top + s.height / 2 + p.y - h / 2,
      width: w,
      height: h,
    };
  }, []);

  const clampPan = useCallback((x: number, y: number, z: number) => {
    const s = stageRef.current;
    const maxX = Math.max(0, (s.width * z - s.width) / 2);
    const maxY = Math.max(0, (s.height * z - s.height) / 2);
    return { x: clamp(x, -maxX, maxX), y: clamp(y, -maxY, maxY) };
  }, []);

  // Sync DOM geometry after every render (props, zoom state, layout changes).
  useLayoutEffect(() => {
    updateTransforms();
  });

  // --- Resize observation for automatic aspect-fit letterboxing ---------------
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.max(0, rect.width);
      const h = Math.max(0, rect.height);
      setViewportSize((prev) => (Math.abs(prev.w - w) < 0.5 && Math.abs(prev.h - h) < 0.5 ? prev : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Reset zoom/pan whenever the source dimensions change.
  useEffect(() => {
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    setZoom(1);
  }, [videoWidth, videoHeight]);

  // --- Canvas hand-off to the parent renderer (stable across callback changes) --
  useEffect(() => {
    onCanvasReadyRef.current(canvasRef.current);
    return () => {
      onCanvasReadyRef.current(null);
    };
  }, []);

  // --- Wheel zoom anchored at cursor --------------------------------------------
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
      const dy = e.deltaY * unit;
      const factor = Math.exp(-dy * 0.0015);
      const prev = zoomRef.current;
      const next = clamp(prev * factor, MIN_ZOOM, MAX_ZOOM);
      if (Math.abs(next - prev) < 1e-4) return;

      const cursorX = e.clientX - rect.left - rect.width / 2;
      const cursorY = e.clientY - rect.top - rect.height / 2;
      const pan = panRef.current;
      const ux = (cursorX - pan.x) / prev;
      const uy = (cursorY - pan.y) / prev;
      let nx = cursorX - next * ux;
      let ny = cursorY - next * uy;
      if (next <= MIN_ZOOM + 0.001) {
        nx = 0;
        ny = 0;
      }
      const clamped = clampPan(nx, ny, next);
      zoomRef.current = next;
      panRef.current = clamped;
      setZoom(next);
      updateTransforms();
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [clampPan, updateTransforms]);

  // --- Backslash hold bypass + Space pan tracking -------------------------------
  useEffect(() => {
    const releaseHold = () => {
      if (!heldRef.current) return;
      heldRef.current = false;
      setHoldBypass(false);
      onBypassHoldChangeRef.current?.(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === '\\') {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (isEditableTarget(e.target)) return;
        e.preventDefault();
        if (!heldRef.current) {
          heldRef.current = true;
          setHoldBypass(true);
          onBypassHoldChangeRef.current?.(true);
        }
        return;
      }
      if (e.code === 'Space' || e.key === ' ') {
        if (isEditableTarget(e.target)) return;
        spaceRef.current = true;
        if (zoomRef.current > MIN_ZOOM + 0.001 && hoverRef.current) {
          // Capture Space for viewport panning instead of toggling playback.
          e.preventDefault();
        }
        setSpaceHeld(true);
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === '\\') {
        releaseHold();
        return;
      }
      if (e.code === 'Space' || e.key === ' ') {
        spaceRef.current = false;
        setSpaceHeld(false);
      }
    };
    const handleBlur = () => {
      releaseHold();
      spaceRef.current = false;
      setSpaceHeld(false);
    };
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('keyup', handleKeyUp, { capture: true });
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('keyup', handleKeyUp, { capture: true });
      window.removeEventListener('blur', handleBlur);
      if (heldRef.current) {
        heldRef.current = false;
        onBypassHoldChangeRef.current?.(false);
      }
    };
  }, []);

  // --- Zoom helpers -------------------------------------------------------------
  const resetZoom = useCallback(() => {
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    setZoom(1);
    updateTransforms();
  }, [updateTransforms]);

  const zoomed = zoom > 1.01;

  // --- Pan (middle click or Space + drag when zoomed) ---------------------------
  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const wantsPan = e.button === 1 || (e.button === 0 && spaceRef.current && zoomRef.current > MIN_ZOOM + 0.001);
    if (!wantsPan) return;
    if (zoomRef.current <= MIN_ZOOM + 0.001) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    panDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      panX: panRef.current.x,
      panY: panRef.current.y,
    };
    setIsPanning(true);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const clamped = clampPan(drag.panX + dx, drag.panY + dy, zoomRef.current);
    panRef.current = clamped;
    updateTransforms();
  };

  const endPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    panDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setIsPanning(false);
  };

  // --- Split compare handle -----------------------------------------------------
  const handleSplitPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    splitDragRef.current = e.pointerId;
    setIsDraggingSplit(true);
  };

  const handleSplitPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (splitDragRef.current !== e.pointerId) return;
    e.stopPropagation();
    const rect = getScreenRect();
    if (rect.width <= 0) return;
    const raw = (e.clientX - rect.left) / rect.width;
    onSplitRatioChangeRef.current(clamp(raw, 0.015, 0.985));
  };

  const handleSplitPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (splitDragRef.current !== e.pointerId) return;
    e.stopPropagation();
    splitDragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* pointer capture may already be released */
    }
    setIsDraggingSplit(false);
  };

  const handleSplitKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (splitRatio === null) return;
    e.preventDefault();
    e.stopPropagation();
    const delta = e.key === 'ArrowLeft' ? -0.02 : 0.02;
    onSplitRatioChange(clamp(splitRatio + delta, 0.015, 0.985));
  };

  // --- File drag & drop ---------------------------------------------------------
  const handleDragEnter = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!onFileDrop) return;
    e.preventDefault();
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
      dragDepthRef.current += 1;
      setDragOver(true);
    }
  };

  const handleDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!onFileDrop) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!onFileDrop) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const handleDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!onFileDrop) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) onFileDrop(file);
  };

  const bypassActive = bypass || holdBypass;
  const hasVideo = videoWidth > 0 && videoHeight > 0;
  const fpsLabel =
    fpsReadout !== undefined && Number.isFinite(fpsReadout) ? `${Math.round(fpsReadout)} FPS` : '— FPS';
  const zoomLabel = (Math.round(zoom * 10) / 10).toString();
  const cursorClass = zoomed ? (isPanning ? 'cursor-grabbing' : spaceHeld ? 'cursor-grab' : 'cursor-default') : 'cursor-default';

  return (
    <div
      ref={containerRef}
      className={`relative h-full w-full min-h-0 select-none overflow-hidden bg-transparent ${cursorClass}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endPan}
      onPointerCancel={endPan}
      onPointerEnter={() => {
        hoverRef.current = true;
      }}
      onPointerLeave={() => {
        hoverRef.current = false;
      }}
      onDoubleClick={(e) => {
        if (e.target instanceof HTMLElement && e.target.closest('[data-split-handle]')) return;
        resetZoom();
      }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* GPU-fitted canvas frame (transform driven imperatively) */}
      <div
        ref={frameRef}
        className="pointer-events-none absolute will-change-transform"
        style={{
          left: `${stage.left}px`,
          top: `${stage.top}px`,
          width: `${stage.width}px`,
          height: `${stage.height}px`,
        }}
      >
        <canvas
          ref={canvasRef}
          aria-label="Video preview viewport"
          className="pointer-events-none block h-full w-full bg-transparent"
        />
      </div>

      {/* Safe area guide (5% title-safe inset, aligned to the rendered frame) */}
      {showSafeArea && (
        <div
          ref={safeAreaRef}
          aria-hidden="true"
          className="pointer-events-none absolute z-10 border border-white/[0.22]"
          style={{ left: 0, top: 0, width: 0, height: 0 }}
        />
      )}

      {/* Before / After split compare divider */}
      {splitRatio !== null && (
        <div
          ref={splitWrapRef}
          className="pointer-events-none absolute z-20 w-0"
          style={{ left: 0, top: 0, height: 0 }}
        >
          <div
            data-split-handle
            role="slider"
            aria-label="Raw and stabilized split position"
            aria-orientation="vertical"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(splitRatio * 100)}
            className="pointer-events-auto absolute left-1/2 top-0 h-full w-5 -translate-x-1/2 cursor-col-resize touch-none focus:outline-none"
            onPointerDown={handleSplitPointerDown}
            onPointerMove={handleSplitPointerMove}
            onPointerUp={handleSplitPointerUp}
            onPointerCancel={handleSplitPointerUp}
            onDoubleClick={(e) => e.stopPropagation()}
            onKeyDown={handleSplitKeyDown}
          >
            <span
              className={`pointer-events-none absolute left-1/2 top-0 h-full w-px -translate-x-1/2 ${
                isDraggingSplit ? 'bg-white' : 'bg-white/80'
              }`}
            />
            <span
              className={`pointer-events-none absolute left-1/2 top-1/2 h-6 w-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full border bg-black/60 ${
                isDraggingSplit ? 'border-white/50' : 'border-white/25'
              }`}
            />
          </div>
          <span className="pointer-events-none absolute right-2 top-3 rounded-[4px] border border-white/[0.08] bg-black/60 px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase leading-none tracking-[0.14em] text-neutral-300 backdrop-blur-sm">
            RAW
          </span>
          <span className="pointer-events-none absolute left-2 top-3 rounded-[4px] border border-white/[0.08] bg-black/60 px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase leading-none tracking-[0.14em] text-neutral-300 backdrop-blur-sm">
            STABILIZED
          </span>
        </div>
      )}

      {/* Top-left monochrome HUD pill */}
      <div className="pointer-events-none absolute left-3 top-3 z-30 flex items-center gap-1.5">
        <div className="flex items-center gap-2 rounded-[6px] border border-white/[0.08] bg-black/55 px-2.5 py-1 backdrop-blur-md">
          <span className="font-mono text-[11px] tabular-nums leading-none tracking-tight text-neutral-200">
            {hasVideo ? `${videoWidth}×${videoHeight}` : 'NO SIGNAL'}
          </span>
          <span aria-hidden="true" className="h-3 w-px bg-white/10" />
          <span className="font-mono text-[11px] tabular-nums leading-none text-neutral-400">{fpsLabel}</span>
        </div>
        {bypassActive && (
          <span className="rounded-[6px] border border-white/20 bg-white/10 px-2 py-1 font-mono text-[10px] font-semibold uppercase leading-none tracking-[0.14em] text-neutral-100 backdrop-blur-md">
            RAW BYPASS
          </span>
        )}
      </div>

      {/* Bottom-right zoom pill (only when zoomed) */}
      {zoomed && (
        <button
          type="button"
          aria-label={`Reset zoom from ${zoomLabel}× to 1×`}
          title="Reset zoom (double-click)"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            resetZoom();
          }}
          className="absolute bottom-3 right-3 z-30 inline-flex items-center gap-1.5 rounded-[6px] border border-white/[0.10] bg-black/60 px-2 py-1 font-mono text-[10px] leading-none text-neutral-300 backdrop-blur-md transition-[transform,background-color,border-color,opacity] duration-150 hover:bg-white/[0.08] hover:text-neutral-100 active:scale-[0.975]"
        >
          <span className="tabular-nums text-neutral-200">{zoomLabel}×</span>
          <span aria-hidden="true" className="h-2.5 w-px bg-white/15" />
          <span className="uppercase tracking-[0.12em]">Reset</span>
        </button>
      )}

      {/* Empty-stage hint */}
      {!hasVideo && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
          <div className="rounded-[6px] border border-white/[0.08] bg-black/40 px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.18em] text-neutral-500 backdrop-blur-sm">
            {onFileDrop ? 'Drop footage to begin' : 'No signal'}
          </div>
        </div>
      )}

      {/* File drag-over affordance */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-[8px] border border-dashed border-white/25 bg-black/50 backdrop-blur-sm">
          <span className="rounded-[6px] border border-white/[0.10] bg-black/50 px-3 py-1.5 font-mono text-[11px] uppercase tracking-[0.18em] text-neutral-200">
            Drop video to load
          </span>
        </div>
      )}
    </div>
  );
}

export default VideoViewport;
