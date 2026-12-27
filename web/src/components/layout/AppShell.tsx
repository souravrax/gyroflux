// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import {
  FilmStrip,
  SidebarSimple,
  SlidersHorizontal,
} from '@phosphor-icons/react';
import { GyrofluxLogo } from '../../assets/GyrofluxLogo';
import { BottomDrawer, Button, SegmentedTabs, Tooltip } from '../../ui';
import type { SegmentedTabItem } from '../../ui';

export interface SidebarRailItem {
  id: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
}

export interface AppShellProps {
  header: ReactNode;
  leftPanel: ReactNode;
  rightPanel: ReactNode;
  leftRailItems?: ReadonlyArray<SidebarRailItem>;
  rightRailItems?: ReadonlyArray<SidebarRailItem>;
  ambientCanvasRef?: Ref<HTMLCanvasElement>;
  videoAspectRatio?: number | null;
  viewport: ReactNode;
  controls?: ReactNode;
  timeline: ReactNode;
  leftOpen: boolean;
  rightOpen: boolean;
  onToggleLeft: () => void;
  onToggleRight: () => void;
  hasVideo: boolean;
  emptyState: ReactNode;
  onFileDrop: (file: File) => void;
}

type MobileTab = 'clip' | 'stabilize';

const MOBILE_TABS: ReadonlyArray<SegmentedTabItem<MobileTab>> = [
  { value: 'clip', label: 'Motion & Lens' },
  { value: 'stabilize', label: 'Stabilize' },
];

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
  leftPanel,
  rightPanel,
  leftRailItems = [],
  rightRailItems = [],
  ambientCanvasRef,
  videoAspectRatio = null,
  viewport,
  controls,
  timeline,
  leftOpen,
  rightOpen,
  onToggleLeft,
  onToggleRight,
  hasVideo,
  emptyState,
  onFileDrop,
}: AppShellProps) {
  const isMobile = useIsMobileViewport();
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [mobileTab, setMobileTab] = useState<MobileTab>('stabilize');
  const [dragging, setDragging] = useState(false);
  const [stageBox, setStageBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const stageWrapRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const onFileDropRef = useRef(onFileDrop);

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
  }, [isMobile, mobileSheetOpen]);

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
      if (!dataTransferHasFiles(e.dataTransfer) && (!e.dataTransfer || e.dataTransfer.files.length === 0)) {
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

  const openMobileTab = (tab: MobileTab) => {
    setMobileTab(tab);
    setMobileSheetOpen(true);
  };

  const vaulActive = isMobile && mobileSheetOpen;

  return (
    <div className="relative flex h-dvh w-full flex-col overflow-hidden bg-black font-sans text-ink antialiased">
      <div
        data-vaul-open={vaulActive ? 'true' : 'false'}
        className="gf-vaul-bg relative flex h-full w-full flex-col overflow-hidden bg-canvas"
      >
        {header}

        <div className="relative flex min-h-0 flex-1">
          {!isMobile ? (
            <aside
              aria-label="Motion and lens inspector"
              data-side="left"
              data-open={leftOpen ? 'true' : 'false'}
              className="gf-side-panel relative z-20 shrink-0 overflow-hidden"
            >
              {leftOpen ? (
                <div className="flex h-full w-[272px] flex-col bg-transparent">
                  <div className="flex h-8 shrink-0 items-center justify-between px-3.5">
                    <span className="gf-label">Source</span>
                    <Tooltip content="Collapse Source sidebar" side="right">
                      <Button
                        variant="ghost"
                        size="xs"
                        iconOnly
                        onClick={onToggleLeft}
                        aria-label="Collapse Source sidebar"
                      >
                        <SidebarSimple size={15} aria-hidden="true" />
                      </Button>
                    </Tooltip>
                  </div>
                  <div className="min-h-0 flex-1">{leftPanel}</div>
                </div>
              ) : (
                <div className="flex h-full w-[48px] flex-col items-center gap-2 bg-transparent py-1.5">
                  <Tooltip content="Expand Source sidebar" side="right">
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      onClick={onToggleLeft}
                      aria-label="Expand Source sidebar"
                      className="h-8 w-8 text-ink-2 hover:text-ink"
                    >
                      <SidebarSimple size={16} aria-hidden="true" />
                    </Button>
                  </Tooltip>
                  <div className="flex flex-col items-center gap-2 pt-1">
                    {leftRailItems.map((item) => (
                      <Tooltip key={item.id} content={item.label} side="right">
                        <Button
                          variant="secondary"
                          size="md"
                          iconOnly
                          onClick={item.onSelect}
                          aria-label={`Open ${item.label}`}
                          className="h-9 w-9 rounded-[11px] text-ink-2 hover:text-ink"
                        >
                          {item.icon}
                        </Button>
                      </Tooltip>
                    ))}
                  </div>
                </div>
              )}
            </aside>
          ) : null}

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
              aria-label="Stabilization inspector"
              data-side="right"
              data-open={rightOpen ? 'true' : 'false'}
              className="gf-side-panel relative z-20 shrink-0 overflow-hidden"
            >
              {rightOpen ? (
                <div className="flex h-full w-[272px] flex-col bg-transparent">
                  <div className="flex h-8 shrink-0 items-center justify-between px-3.5">
                    <Tooltip content="Collapse Adjust sidebar" side="left">
                      <Button
                        variant="ghost"
                        size="xs"
                        iconOnly
                        onClick={onToggleRight}
                        aria-label="Collapse Adjust sidebar"
                      >
                        <SidebarSimple size={15} className="-scale-x-100" aria-hidden="true" />
                      </Button>
                    </Tooltip>
                    <span className="gf-label">Adjust</span>
                  </div>
                  <div className="min-h-0 flex-1">{rightPanel}</div>
                </div>
              ) : (
                <div className="flex h-full w-[48px] flex-col items-center gap-2 bg-transparent py-1.5">
                  <Tooltip content="Expand Adjust sidebar" side="left">
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      onClick={onToggleRight}
                      aria-label="Expand Adjust sidebar"
                      className="h-8 w-8 text-ink-2 hover:text-ink"
                    >
                      <SidebarSimple size={16} className="-scale-x-100" aria-hidden="true" />
                    </Button>
                  </Tooltip>
                  <div className="flex flex-col items-center gap-2 pt-1">
                    {rightRailItems.map((item) => (
                      <Tooltip key={item.id} content={item.label} side="left">
                        <Button
                          variant="secondary"
                          size="md"
                          iconOnly
                          onClick={item.onSelect}
                          aria-label={`Open ${item.label}`}
                          className="h-9 w-9 rounded-[11px] text-ink-2 hover:text-ink"
                        >
                          {item.icon}
                        </Button>
                      </Tooltip>
                    ))}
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
            <div className="grid grid-cols-2 gap-2">
              <Tooltip content="Motion & Lens" side="top">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => openMobileTab('clip')}
                  aria-expanded={mobileSheetOpen && mobileTab === 'clip'}
                  className="h-9 w-full justify-center text-[12px]"
                >
                  <FilmStrip size={14} aria-hidden="true" />
                  <span>Motion &amp; Lens</span>
                </Button>
              </Tooltip>
              <Tooltip content="Stabilize" side="top">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => openMobileTab('stabilize')}
                  aria-expanded={mobileSheetOpen && mobileTab === 'stabilize'}
                  className="h-9 w-full justify-center text-[12px]"
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  <span>Stabilize</span>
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
          onOpenChange={(next) => setMobileSheetOpen(next)}
          headerExtra={
            <SegmentedTabs
              value={mobileTab}
              onValueChange={setMobileTab}
              items={MOBILE_TABS}
              ariaLabel="Inspector panels"
              className="w-full"
            />
          }
        >
          {mobileTab === 'clip' ? leftPanel : rightPanel}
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
