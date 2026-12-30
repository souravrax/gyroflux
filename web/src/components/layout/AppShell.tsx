// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CSSProperties,
  KeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  Ref,
} from 'react';
import {
  DownloadSimple,
  FilmStrip,
  SidebarSimple,
  SlidersHorizontal,
} from '@phosphor-icons/react';
import { GyrofluxLogo } from '../../assets/GyrofluxLogo';
import { BottomDrawer, Button, SegmentedTabs, Tooltip } from '@/ui';
import type { SegmentedTabItem } from '@/ui';

export type InspectorTab = 'input' | 'properties' | 'export';

export interface AppShellProps {
  header: ReactNode;
  inputPanel: ReactNode;
  propertiesPanel: ReactNode;
  exportPanel: ReactNode;
  activeTab: InspectorTab;
  onActiveTabChange: (tab: InspectorTab) => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  mobileSheetOpen?: boolean;
  onMobileSheetOpenChange?: (open: boolean) => void;
  ambientCanvasRef?: Ref<HTMLCanvasElement>;
  videoAspectRatio?: number | null;
  viewport: ReactNode;
  controls?: ReactNode;
  timeline: ReactNode;
  hasVideo: boolean;
  emptyState: ReactNode;
  onFileDrop: (file: File) => void;
}

const INSPECTOR_TABS: ReadonlyArray<SegmentedTabItem<InspectorTab>> = [
  { value: 'input', label: 'Input' },
  { value: 'properties', label: 'Properties' },
  { value: 'export', label: 'Export' },
];

const SIDEBAR_WIDTH_STORAGE_KEY = 'gyroflux.sidebarWidth';
const SIDEBAR_DEFAULT_WIDTH = 320;
const SIDEBAR_MIN_WIDTH = 260;
const SIDEBAR_MAX_WIDTH = 540;
const SIDEBAR_KEYBOARD_STEP = 16;

function getMaxSidebarWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_MAX_WIDTH;
  return Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(SIDEBAR_MAX_WIDTH, Math.floor(window.innerWidth * 0.48)),
  );
}

function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(
    Math.max(SIDEBAR_MIN_WIDTH, Math.min(getMaxSidebarWidth(), width)),
  );
}

function loadSidebarWidth(): number {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return SIDEBAR_DEFAULT_WIDTH;
    }
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed)
      ? clampSidebarWidth(parsed)
      : SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

function persistSidebarWidth(width: number): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    /* ignore storage failures */
  }
}

function dataTransferHasFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types ?? []);
  return types.includes('Files');
}

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(max-width: 899px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(max-width: 899px)');
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return isMobile;
}

export function AppShell({
  header,
  inputPanel,
  propertiesPanel,
  exportPanel,
  activeTab,
  onActiveTabChange,
  sidebarOpen,
  onToggleSidebar,
  mobileSheetOpen: mobileSheetOpenProp,
  onMobileSheetOpenChange,
  ambientCanvasRef,
  videoAspectRatio = null,
  viewport,
  controls,
  timeline,
  hasVideo,
  emptyState,
  onFileDrop,
}: AppShellProps) {
  const isMobile = useIsMobileViewport();
  const [internalMobileSheetOpen, setInternalMobileSheetOpen] = useState(false);
  const isMobileSheetControlled = mobileSheetOpenProp !== undefined;
  const mobileSheetOpen = isMobileSheetControlled
    ? mobileSheetOpenProp
    : internalMobileSheetOpen;

  const setMobileSheetOpen = useCallback(
    (next: boolean) => {
      if (!isMobileSheetControlled) {
        setInternalMobileSheetOpen(next);
      }
      onMobileSheetOpenChange?.(next);
    },
    [isMobileSheetControlled, onMobileSheetOpenChange],
  );

  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSidebarWidth);
  const [resizing, setResizing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [stageBox, setStageBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const stageWrapRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const onFileDropRef = useRef(onFileDrop);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;

  const resizeDragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
  } | null>(null);
  const savedBodyStyleRef = useRef<{ cursor: string; userSelect: string } | null>(null);

  const restoreBodyDragStyles = useCallback(() => {
    const saved = savedBodyStyleRef.current;
    if (!saved || typeof document === 'undefined') return;
    document.body.style.cursor = saved.cursor;
    document.body.style.userSelect = saved.userSelect;
    savedBodyStyleRef.current = null;
  }, []);

  const finishResize = useCallback(
    (commitWidth?: number) => {
      if (!resizeDragRef.current && !savedBodyStyleRef.current) return;
      resizeDragRef.current = null;
      restoreBodyDragStyles();
      setResizing(false);
      persistSidebarWidth(commitWidth ?? sidebarWidthRef.current);
    },
    [restoreBodyDragStyles],
  );

  useEffect(() => {
    return () => {
      resizeDragRef.current = null;
      restoreBodyDragStyles();
    };
  }, [restoreBodyDragStyles]);

  useEffect(() => {
    if (!sidebarOpen || isMobile) {
      finishResize();
    }
  }, [sidebarOpen, isMobile, finishResize]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleWindowResize = () => {
      setSidebarWidth((prev) => clampSidebarWidth(prev));
    };
    window.addEventListener('resize', handleWindowResize);
    return () => window.removeEventListener('resize', handleWindowResize);
  }, []);

  useEffect(() => {
    const el = stageWrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setStageBox((prev) =>
        Math.abs(prev.w - rect.width) < 0.5 && Math.abs(prev.h - rect.height) < 0.5
          ? prev
          : { w: rect.width, h: rect.height },
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Compute exact fitted width × height so the Video Island hugs the video's true aspect ratio.
  const fittedIslandStyle = (() => {
    if (!hasVideo || !videoAspectRatio || !(videoAspectRatio > 0)) return undefined;
    if (stageBox.w <= 0 || stageBox.h <= 0) return undefined;
    let w = stageBox.w;
    let h = w / videoAspectRatio;
    if (h > stageBox.h) {
      h = stageBox.h;
      w = h * videoAspectRatio;
    }
    return {
      width: `${Math.max(1, Math.round(w))}px`,
      height: `${Math.max(1, Math.round(h))}px`,
    };
  })();

  useEffect(() => {
    onFileDropRef.current = onFileDrop;
  }, [onFileDrop]);

  useEffect(() => {
    if (!isMobile && mobileSheetOpen) {
      setMobileSheetOpen(false);
    }
  }, [isMobile, mobileSheetOpen, setMobileSheetOpen]);

  useEffect(() => {
    const handleDragEnter = (e: DragEvent) => {
      if (!dataTransferHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragging(true);
    };

    const handleDragOver = (e: DragEvent) => {
      if (!dataTransferHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      if (dragDepthRef.current === 0) dragDepthRef.current = 1;
      setDragging(true);
    };

    const handleDragLeave = (e: DragEvent) => {
      if (dragDepthRef.current === 0) return;
      if (e.relatedTarget === null) {
        dragDepthRef.current = 0;
        setDragging(false);
        return;
      }
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragging(false);
    };

    const handleDrop = (e: DragEvent) => {
      if (
        !dataTransferHasFiles(e.dataTransfer) &&
        (!e.dataTransfer || e.dataTransfer.files.length === 0)
      ) {
        return;
      }
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragging(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) onFileDropRef.current(file);
    };

    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('drop', handleDrop);
    return () => {
      window.removeEventListener('dragenter', handleDragEnter);
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('drop', handleDrop);
    };
  }, []);

  const handleResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    if (typeof document !== 'undefined' && !savedBodyStyleRef.current) {
      savedBodyStyleRef.current = {
        cursor: document.body.style.cursor,
        userSelect: document.body.style.userSelect,
      };
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    }
    resizeDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth: sidebarWidthRef.current,
    };
    setResizing(true);
  };

  const handleResizePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const nextWidth = clampSidebarWidth(drag.startWidth + (drag.startX - e.clientX));
    if (nextWidth !== sidebarWidthRef.current) {
      sidebarWidthRef.current = nextWidth;
      setSidebarWidth(nextWidth);
    }
  };

  const handleResizePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* pointer capture already released */
    }
    finishResize(sidebarWidthRef.current);
  };

  const handleResizeDoubleClick = () => {
    const resetWidth = clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    sidebarWidthRef.current = resetWidth;
    setSidebarWidth(resetWidth);
    persistSidebarWidth(resetWidth);
  };

  const handleResizeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    let nextWidth: number | null = null;
    if (e.key === 'ArrowLeft') {
      nextWidth = clampSidebarWidth(sidebarWidthRef.current + SIDEBAR_KEYBOARD_STEP);
    } else if (e.key === 'ArrowRight') {
      nextWidth = clampSidebarWidth(sidebarWidthRef.current - SIDEBAR_KEYBOARD_STEP);
    } else if (e.key === 'Home') {
      nextWidth = getMaxSidebarWidth();
    } else if (e.key === 'End') {
      nextWidth = SIDEBAR_MIN_WIDTH;
    } else if (e.key === 'Enter' || e.key === '0') {
      nextWidth = clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    }
    if (nextWidth === null) return;
    e.preventDefault();
    sidebarWidthRef.current = nextWidth;
    setSidebarWidth(nextWidth);
    persistSidebarWidth(nextWidth);
  };

  const openMobileTab = (tab: InspectorTab) => {
    onActiveTabChange(tab);
    setMobileSheetOpen(true);
  };

  const selectRailTab = (tab: InspectorTab) => {
    onActiveTabChange(tab);
    if (!sidebarOpen) {
      onToggleSidebar();
    }
  };

  const activePanel =
    activeTab === 'input'
      ? inputPanel
      : activeTab === 'export'
        ? exportPanel
        : propertiesPanel;

  const railTabs: ReadonlyArray<{
    tab: InspectorTab;
    label: string;
    icon: ReactNode;
  }> = [
    { tab: 'input', label: 'Input', icon: <FilmStrip size={16} aria-hidden="true" /> },
    {
      tab: 'properties',
      label: 'Properties',
      icon: <SlidersHorizontal size={16} aria-hidden="true" />,
    },
    {
      tab: 'export',
      label: 'Export',
      icon: <DownloadSimple size={16} aria-hidden="true" />,
    },
  ];

  const vaulActive = isMobile && mobileSheetOpen;
  const sidebarStyle = {
    '--gf-sidebar-width': `${sidebarWidth}px`,
  } as CSSProperties;

  return (
    <div className="relative flex h-dvh w-full flex-col overflow-hidden bg-black font-sans text-ink antialiased">
      <div
        data-vaul-open={vaulActive ? 'true' : 'false'}
        className="gf-vaul-bg relative flex h-full w-full flex-col overflow-hidden bg-canvas"
      >
        {header}

        <div className="relative flex min-h-0 flex-1">
          <main className="relative z-10 flex min-h-0 min-w-0 flex-1 flex-col gap-2.5 bg-transparent px-2 pb-2 pt-0.5 sm:gap-3 sm:px-3 sm:pb-3">
            {/* Island 1: Aspect-fitted video island with live YouTube-style ambient glow underneath */}
            <div
              ref={stageWrapRef}
              className="relative flex min-h-0 flex-1 items-center justify-center"
            >
              <div
                style={fittedIslandStyle}
                className={
                  fittedIslandStyle
                    ? 'relative shrink-0'
                    : 'relative h-full w-full'
                }
              >
                <canvas
                  ref={ambientCanvasRef}
                  width={32}
                  height={18}
                  aria-hidden="true"
                  data-active={hasVideo ? 'true' : 'false'}
                  className="gf-ambient-glow pointer-events-none absolute -inset-x-6 -top-3 -bottom-16 z-0 h-[calc(100%+76px)] w-[calc(100%+48px)] select-none"
                />
                <div className="gf-island relative z-10 h-full w-full">
                  {hasVideo ? viewport : emptyState}
                </div>
              </div>
            </div>

            {/* Middle floating playback controls row (sits cleanly over the ambient glow) */}
            {controls ? <div className="relative z-20 shrink-0">{controls}</div> : null}

            {/* Island 3: Bottom gyro telemetry panel */}
            {timeline ? (
              <div className="gf-island relative z-20 shrink-0">{timeline}</div>
            ) : null}
          </main>

          {!isMobile ? (
            <aside
              aria-label="Inspector"
              data-side="right"
              data-open={sidebarOpen ? 'true' : 'false'}
              data-resizing={resizing ? 'true' : 'false'}
              style={sidebarStyle}
              className="gf-side-panel relative z-20 shrink-0 overflow-hidden"
            >
              {sidebarOpen ? (
                <>
                  <div
                    role="separator"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-label="Resize inspector sidebar"
                    aria-valuemin={SIDEBAR_MIN_WIDTH}
                    aria-valuemax={SIDEBAR_MAX_WIDTH}
                    aria-valuenow={sidebarWidth}
                    data-active={resizing ? 'true' : 'false'}
                    className="gf-resize-handle"
                    onPointerDown={handleResizePointerDown}
                    onPointerMove={handleResizePointerMove}
                    onPointerUp={handleResizePointerUp}
                    onPointerCancel={handleResizePointerUp}
                    onDoubleClick={handleResizeDoubleClick}
                    onKeyDown={handleResizeKeyDown}
                  />
                  <div
                    style={{ width: `${sidebarWidth}px` }}
                    className="flex h-full flex-col bg-transparent"
                  >
                    <div className="flex shrink-0 items-center gap-1.5 px-2.5 pb-1.5 pt-0.5">
                      <Tooltip content="Collapse sidebar" side="left">
                        <Button
                          variant="ghost"
                          size="xs"
                          iconOnly
                          onClick={onToggleSidebar}
                          aria-label="Collapse sidebar"
                          className="shrink-0"
                        >
                          <SidebarSimple
                            size={15}
                            className="-scale-x-100"
                            aria-hidden="true"
                          />
                        </Button>
                      </Tooltip>
                      <SegmentedTabs
                        value={activeTab}
                        onValueChange={onActiveTabChange}
                        items={INSPECTOR_TABS}
                        ariaLabel="Inspector panels"
                        className="min-w-0 flex-1"
                      />
                    </div>
                    <div className="min-h-0 flex-1">{activePanel}</div>
                  </div>
                </>
              ) : (
                <div className="flex h-full w-[48px] flex-col items-center gap-2 bg-transparent py-1.5">
                  <Tooltip content="Expand sidebar" side="left">
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      onClick={onToggleSidebar}
                      aria-label="Expand sidebar"
                      className="h-8 w-8 text-ink-2 hover:text-ink"
                    >
                      <SidebarSimple size={16} aria-hidden="true" />
                    </Button>
                  </Tooltip>
                  <div className="flex flex-col items-center gap-2 pt-1">
                    {railTabs.map((item) => {
                      const isActive = activeTab === item.tab;
                      return (
                        <Tooltip key={item.tab} content={item.label} side="left">
                          <Button
                            variant="ghost"
                            size="md"
                            iconOnly
                            onClick={() => selectRailTab(item.tab)}
                            aria-label={`Open ${item.label}`}
                            aria-pressed={isActive}
                            className={
                              isActive
                                ? 'h-9 w-9 rounded-[11px] bg-hover text-ink'
                                : 'h-9 w-9 rounded-[11px] text-ink-2 hover:text-ink'
                            }
                          >
                            {item.icon}
                          </Button>
                        </Tooltip>
                      );
                    })}
                  </div>
                </div>
              )}
            </aside>
          ) : null}
        </div>

        {/* Mobile bottom dock for the Base UI inspector drawer */}
        {isMobile ? (
          <nav
            aria-label="Inspector sheets"
            className="shrink-0 bg-canvas px-3 pt-1 pb-[max(8px,env(safe-area-inset-bottom))]"
          >
            <div className="grid grid-cols-3 gap-2">
              <Tooltip content="Input" side="top">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => openMobileTab('input')}
                  aria-expanded={mobileSheetOpen && activeTab === 'input'}
                  className="h-9 w-full justify-center text-[12px]"
                >
                  <FilmStrip size={14} aria-hidden="true" />
                  <span>Input</span>
                </Button>
              </Tooltip>
              <Tooltip content="Properties" side="top">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => openMobileTab('properties')}
                  aria-expanded={mobileSheetOpen && activeTab === 'properties'}
                  className="h-9 w-full justify-center text-[12px]"
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  <span>Properties</span>
                </Button>
              </Tooltip>
              <Tooltip content="Export" side="top">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => openMobileTab('export')}
                  aria-expanded={mobileSheetOpen && activeTab === 'export'}
                  className="h-9 w-full justify-center text-[12px]"
                >
                  <DownloadSimple size={14} aria-hidden="true" />
                  <span>Export</span>
                </Button>
              </Tooltip>
            </div>
          </nav>
        ) : null}
      </div>

      {/* Base UI drag-to-dismiss bottom sheet on mobile */}
      {isMobile ? (
        <BottomDrawer
          open={mobileSheetOpen}
          onOpenChange={setMobileSheetOpen}
          headerExtra={
            <SegmentedTabs
              value={activeTab}
              onValueChange={onActiveTabChange}
              items={INSPECTOR_TABS}
              ariaLabel="Inspector panels"
              className="w-full"
            />
          }
        >
          {activePanel}
        </BottomDrawer>
      ) : null}

      {dragging ? (
        <div
          aria-hidden="true"
          className="gf-drop-overlay pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-6 backdrop-blur-[2px]"
        >
          <div className="gf-drop-frame flex w-full max-w-sm flex-col items-center gap-2 rounded-[12px] border border-dashed border-ink-2 bg-panel px-8 py-9 text-center shadow-[var(--shadow-panel)]">
            <GyrofluxLogo size={26} className="text-ink" />
            <p className="mt-1.5 text-[14px] font-semibold leading-none tracking-[-0.015em] text-ink">
              Drop to stabilize
            </p>
            <p className="gf-mono mt-0.5 text-[10px] uppercase leading-none tracking-[0.08em] text-ink-3">
              MP4 · MOV · 1 file
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default AppShell;
