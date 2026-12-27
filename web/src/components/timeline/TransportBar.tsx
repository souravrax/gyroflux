// SPDX-License-Identifier: GPL-3.0-or-later
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react';
import {
  ArrowLineLeft,
  ArrowLineRight,
  CornersOut,
  CubeFocus,
  FrameCorners,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  SpeakerSimpleHigh,
  SpeakerSimpleX,
  SquareSplitHorizontal,
} from '@phosphor-icons/react';
import { Button, Select, Tooltip } from '../../ui';
import type { SelectOption } from '../../ui';
import { formatTimecode } from './timecode';
import { useTransportShortcuts } from './useTransportShortcuts';

export interface TransportBarHandle {
  setTimeMs: (ms: number) => void;
  setFrameInfo: (
    ms: number,
    frame: number,
    totalFrames: number,
    zoomPercent?: number,
  ) => void;
}

export interface TransportBarProps {
  playing: boolean;
  durationMs: number;
  playbackRate: number;
  muted: boolean;
  splitEnabled: boolean;
  showSafeArea: boolean;
  frameCount?: number;
  fovOverview: boolean;
  onToggleFovOverview: () => void;
  stabilizationEnabled: boolean;
  onToggleStabilization: () => void;
  onTogglePlay: () => void;
  onStepFrames: (delta: number) => void;
  onSetPlaybackRate: (rate: number) => void;
  onToggleMute: () => void;
  onToggleSplit: () => void;
  onToggleSafeArea: () => void;
  onSetTrimIn: () => void;
  onSetTrimOut: () => void;
  onToggleFullscreen: () => void;
}

const SPEED_OPTIONS = [
  { value: 0.25, label: '0.25×' },
  { value: 0.5, label: '0.5×' },
  { value: 1, label: '1×' },
  { value: 2, label: '2×' },
] as const;

const SPEED_SELECT_OPTIONS: ReadonlyArray<SelectOption<string>> = SPEED_OPTIONS.map(
  (option) => ({
    value: String(option.value),
    label: option.label,
  }),
);

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

const CTRL_ICON_BTN = 'h-[34px] w-[34px] shrink-0 sm:h-[36px] sm:w-[36px] rounded-[11px]';
const TRANSPORT_ROUND_BTN = 'h-[34px] w-[34px] shrink-0 sm:h-[36px] sm:w-[36px] rounded-full';

export const TransportBar = forwardRef<TransportBarHandle, TransportBarProps>(
  function TransportBar(
    {
      playing,
      durationMs,
      playbackRate,
      muted,
      splitEnabled,
      frameCount,
      fovOverview,
      onToggleFovOverview,
      stabilizationEnabled,
      onToggleStabilization,
      onTogglePlay,
      onStepFrames,
      onSetPlaybackRate,
      onToggleMute,
      onToggleSplit,
      onSetTrimIn,
      onSetTrimOut,
      onToggleFullscreen,
    },
    ref,
  ) {
    const timeCodeRef = useRef<HTMLSpanElement | null>(null);
    const frameCodeRef = useRef<HTMLSpanElement | null>(null);
    const zoomCodeRef = useRef<HTMLSpanElement | null>(null);
    const durationRef = useRef(durationMs);
    const lastTimeRef = useRef(0);
    const frameRef = useRef(1);
    const totalFramesRef = useRef(
      frameCount && frameCount > 0 ? Math.round(frameCount) : 0,
    );
    const zoomPercentRef = useRef(100);

    durationRef.current = durationMs;

    const writeFrameText = useCallback(() => {
      const el = frameCodeRef.current;
      if (!el) return;
      const total = totalFramesRef.current;
      const current = total > 0 ? Math.min(Math.max(1, frameRef.current), total) : 1;
      const next = `(${current}/${total > 0 ? total : '—'})`;
      if (el.textContent !== next) el.textContent = next;
    }, []);

    const writeZoomText = useCallback(() => {
      const el = zoomCodeRef.current;
      if (!el) return;
      const next = `Zoom: ${zoomPercentRef.current.toFixed(1)}%`;
      if (el.textContent !== next) el.textContent = next;
    }, []);

    const writeTimeText = useCallback((ms: number) => {
      const el = timeCodeRef.current;
      if (!el) return;
      const next = formatTimecode(ms);
      if (el.textContent !== next) el.textContent = next;
    }, []);

    const applyTimeMs = useCallback(
      (ms: number) => {
        const dur = Number.isFinite(durationRef.current)
          ? Math.max(0, durationRef.current)
          : 0;
        const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
        const clamped = dur > 0 ? Math.min(safe, dur) : safe;
        lastTimeRef.current = clamped;
        writeTimeText(clamped);

        const total = totalFramesRef.current;
        if (total > 0 && dur > 0) {
          const derived = Math.min(
            total,
            Math.max(1, Math.floor((clamped / dur) * total) + 1),
          );
          frameRef.current = derived;
        }
        writeFrameText();
      },
      [writeFrameText, writeTimeText],
    );

    const applyFrameInfo = useCallback(
      (ms: number, frame: number, totalFrames: number, zoomPercent?: number) => {
        const dur = Number.isFinite(durationRef.current)
          ? Math.max(0, durationRef.current)
          : 0;
        const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
        const clamped = dur > 0 ? Math.min(safe, dur) : safe;
        lastTimeRef.current = clamped;
        writeTimeText(clamped);

        if (Number.isFinite(totalFrames) && totalFrames > 0) {
          totalFramesRef.current = Math.max(1, Math.round(totalFrames));
        }
        if (Number.isFinite(frame)) {
          frameRef.current = Math.max(1, Math.round(frame));
        }
        if (typeof zoomPercent === 'number' && Number.isFinite(zoomPercent)) {
          zoomPercentRef.current = Math.max(0, zoomPercent);
        }
        writeFrameText();
        writeZoomText();
      },
      [writeFrameText, writeTimeText, writeZoomText],
    );

    useImperativeHandle(
      ref,
      () => ({
        setTimeMs: applyTimeMs,
        setFrameInfo: applyFrameInfo,
      }),
      [applyFrameInfo, applyTimeMs],
    );

    // Re-clamp the displayed time when the duration changes.
    useEffect(() => {
      applyTimeMs(lastTimeRef.current);
    }, [durationMs, applyTimeMs]);

    // Pick up frame-count changes from props.
    useEffect(() => {
      if (frameCount && frameCount > 0) {
        totalFramesRef.current = Math.round(frameCount);
        writeFrameText();
      }
    }, [frameCount, writeFrameText]);

    useTransportShortcuts({
      playing,
      playbackRate,
      onTogglePlay,
      onStepFrames,
      onSetPlaybackRate,
      onSetTrimIn,
      onSetTrimOut,
      onToggleSplit,
    });

    const initialTotalFrames =
      frameCount && frameCount > 0 ? Math.round(frameCount) : 0;
    const speedValue = String(
      SPEED_OPTIONS.find((option) => Math.abs(option.value - playbackRate) < 1e-3)
        ?.value ?? 1,
    );

    return (
      <div className="@container w-full shrink-0">
        <div
          role="toolbar"
          aria-label="Playback transport"
          className="flex w-full flex-wrap items-center justify-between gap-2 px-1 py-0.5 select-none font-mono text-ink @[780px]:grid @[780px]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] @[780px]:items-center @[780px]:gap-3"
        >
          {/* Left: timecode + frame counter over live zoom readout */}
          <div className="flex h-[42px] min-w-[164px] shrink-0 flex-col justify-center gap-1 px-1 leading-none @[780px]:min-w-0 @[780px]:justify-self-start">
            <div className="flex items-baseline gap-1.5 whitespace-nowrap text-[12px] font-medium tabular-nums tracking-tight">
              <span
                ref={timeCodeRef}
                role="timer"
                aria-live="off"
                className="text-ink"
              >
                {formatTimecode(0)}
              </span>
              <span ref={frameCodeRef} className="text-[10.5px] font-normal text-ink-3">
                {`(1/${initialTotalFrames > 0 ? initialTotalFrames : '—'})`}
              </span>
            </div>
            <span
              ref={zoomCodeRef}
              className="text-[10px] leading-none tabular-nums text-ink-3"
            >
              Zoom: 100.0%
            </span>
          </div>

          {/* Center: trim in/out + frame step + rounded pill play / pause (dead-center, zero shift) */}
          <div
            role="group"
            aria-label="Transport controls"
            className="flex h-[42px] shrink-0 items-center justify-center gap-1.5 @[780px]:justify-self-center"
          >
          <Tooltip content="Set trim in (I)" side="top">
            <Button
              variant="secondary"
              size="md"
              iconOnly
              onClick={onSetTrimIn}
              aria-label="Set trim in (I)"
              className={TRANSPORT_ROUND_BTN}
            >
              <ArrowLineRight size={15} weight="bold" aria-hidden="true" />
            </Button>
          </Tooltip>

          <Tooltip content="Step back 1 frame (←)" side="top">
            <Button
              variant="secondary"
              size="md"
              iconOnly
              onClick={() => onStepFrames(-1)}
              aria-label="Step back 1 frame (←)"
              className={TRANSPORT_ROUND_BTN}
            >
              <SkipBack size={15} weight="fill" aria-hidden="true" />
            </Button>
          </Tooltip>

          <Tooltip content={playing ? 'Pause (Space)' : 'Play (Space)'} side="top">
            <Button
              variant="primary"
              size="lg"
              onClick={onTogglePlay}
              aria-label={playing ? 'Pause (Space)' : 'Play (Space)'}
              className="h-[36px] w-[52px] shrink-0 rounded-full px-0 sm:h-[38px] sm:w-[56px]"
            >
              {playing ? (
                <Pause size={16} weight="fill" aria-hidden="true" />
              ) : (
                <Play
                  size={16}
                  weight="fill"
                  className="translate-x-[1px]"
                  aria-hidden="true"
                />
              )}
            </Button>
          </Tooltip>

          <Tooltip content="Step forward 1 frame (→)" side="top">
            <Button
              variant="secondary"
              size="md"
              iconOnly
              onClick={() => onStepFrames(1)}
              aria-label="Step forward 1 frame (→)"
              className={TRANSPORT_ROUND_BTN}
            >
              <SkipForward size={15} weight="fill" aria-hidden="true" />
            </Button>
          </Tooltip>

          <Tooltip content="Set trim out (O)" side="top">
            <Button
              variant="secondary"
              size="md"
              iconOnly
              onClick={onSetTrimOut}
              aria-label="Set trim out (O)"
              className={TRANSPORT_ROUND_BTN}
            >
              <ArrowLineLeft size={15} weight="bold" aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>

        {/* Right: FOV overview, stabilization, compare, mute, speed, fullscreen */}
        <div
          role="group"
          aria-label="Viewport and audio controls"
          className="flex h-[42px] shrink-0 items-center justify-end gap-1.5 @[780px]:justify-self-end"
        >
          <Tooltip
            content="FOV overview — show undistorted lens & crop"
            side="top"
          >
            <Button
              variant="secondary"
              size="md"
              iconOnly
              active={fovOverview}
              onClick={onToggleFovOverview}
              aria-label="FOV overview — show undistorted lens & crop"
              aria-pressed={fovOverview}
              className={CTRL_ICON_BTN}
            >
              <FrameCorners size={16} weight={fovOverview ? 'bold' : 'regular'} aria-hidden="true" />
            </Button>
          </Tooltip>

          <Tooltip content="Toggle stabilization" side="top">
            <Button
              variant="secondary"
              size="md"
              iconOnly
              active={stabilizationEnabled}
              onClick={onToggleStabilization}
              aria-label="Toggle stabilization"
              aria-pressed={stabilizationEnabled}
              className={CTRL_ICON_BTN}
            >
              <CubeFocus size={16} weight={stabilizationEnabled ? 'bold' : 'regular'} aria-hidden="true" />
            </Button>
          </Tooltip>

          <Tooltip content="Toggle split compare (S)" side="top">
            <Button
              variant="secondary"
              size="md"
              iconOnly
              active={splitEnabled}
              onClick={onToggleSplit}
              aria-label="Toggle split compare (S)"
              aria-pressed={splitEnabled}
              className={CTRL_ICON_BTN}
            >
              <SquareSplitHorizontal
                size={16}
                weight={splitEnabled ? 'fill' : 'regular'}
                aria-hidden="true"
              />
            </Button>
          </Tooltip>

          <Tooltip content={muted ? 'Unmute audio' : 'Mute audio'} side="top">
            <Button
              variant="secondary"
              size="md"
              iconOnly
              active={muted}
              onClick={onToggleMute}
              aria-label={muted ? 'Unmute audio' : 'Mute audio'}
              aria-pressed={muted}
              className={CTRL_ICON_BTN}
            >
              {muted ? (
                <SpeakerSimpleX size={16} weight="bold" aria-hidden="true" />
              ) : (
                <SpeakerSimpleHigh size={16} weight="regular" aria-hidden="true" />
              )}
            </Button>
          </Tooltip>

          <Tooltip content="Playback speed" side="top">
            <span className="inline-flex shrink-0 items-center">
              <Select
                value={speedValue}
                onValueChange={(next) => onSetPlaybackRate(Number(next))}
                options={SPEED_SELECT_OPTIONS}
                size="md"
                ariaLabel="Playback speed"
                className="w-[70px]"
              />
            </span>
          </Tooltip>

          <Tooltip content="Toggle fullscreen" side="top">
            <Button
              variant="secondary"
              size="md"
              iconOnly
              onClick={onToggleFullscreen}
              aria-label="Toggle fullscreen"
              className={CTRL_ICON_BTN}
            >
              <CornersOut size={16} weight="regular" aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
        </div>
      </div>
    );
  },
);

TransportBar.displayName = 'TransportBar';

export default TransportBar;
