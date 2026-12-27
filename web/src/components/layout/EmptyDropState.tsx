// SPDX-License-Identifier: GPL-3.0-or-later
import { FolderOpen, Play, WarningCircle } from '@phosphor-icons/react';
import { GyrofluxLogo } from '../../assets/GyrofluxLogo';
import type { WebGpuSupportReport } from '../../contracts/gpu';
import { Button } from '../../ui';

export interface EmptyDropStateProps {
  onChooseFile: () => void;
  onLoadSample?: () => void;
  sampleDisabled?: boolean;
  supportReport?: WebGpuSupportReport | null;
  error?: string | null;
  className?: string;
}

type CapabilityState = 'ready' | 'unavailable' | 'pending';

function Capability({
  label,
  state,
  detail,
}: {
  label: string;
  state: CapabilityState;
  detail?: string;
}) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-[10.5px] leading-none text-ink-2"
      title={detail}
    >
      <span
        aria-hidden="true"
        className={
          state === 'ready'
            ? 'inline-block h-[5px] w-[5px] rounded-full bg-ink'
            : state === 'unavailable'
              ? 'inline-block h-[5px] w-[5px] rounded-full border border-ink-3'
              : 'inline-block h-[5px] w-[5px] rounded-full bg-ink-3 opacity-50'
        }
      />
      <span className="gf-mono tabular-nums text-ink-2">{label}</span>
      <span className={state === 'unavailable' ? 'text-ink-3' : 'text-ink-2'}>
        {state === 'ready' ? 'ready' : state === 'unavailable' ? 'unavailable' : 'checking'}
      </span>
    </span>
  );
}

export function EmptyDropState({
  onChooseFile,
  onLoadSample,
  sampleDisabled = false,
  supportReport = null,
  error = null,
  className,
}: EmptyDropStateProps) {
  const gpuState: CapabilityState = !supportReport
    ? 'pending'
    : supportReport.supported && supportReport.hasAdapter
      ? 'ready'
      : 'unavailable';
  const codecsState: CapabilityState = !supportReport
    ? 'pending'
    : supportReport.supportsWebCodecs
      ? 'ready'
      : 'unavailable';

  return (
    <div
      className={[
        'flex h-full w-full items-center justify-center overflow-y-auto bg-transparent p-6',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <section
        aria-labelledby="gf-empty-heading"
        className="gf-empty-frame w-full max-w-md px-6 py-8 text-center"
      >
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-[10px] border border-hairline bg-control text-ink">
          <GyrofluxLogo size={24} />
        </div>

        <h1
          id="gf-empty-heading"
          className="mt-5 text-[17px] font-semibold leading-tight tracking-[-0.02em] text-ink"
        >
          Drop video to stabilize
        </h1>
        <p className="mx-auto mt-2 max-w-[36ch] text-[12px] leading-relaxed text-ink-2">
          Processed locally via WebGPU &amp; WebCodecs. Files never leave this device.
        </p>

        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          <Button
            variant="primary"
            size="md"
            className="h-8 px-3.5 text-[12px]"
            onClick={onChooseFile}
          >
            <FolderOpen size={13} aria-hidden="true" />
            Choose File
          </Button>
          {onLoadSample ? (
            <Button
              variant="secondary"
              size="md"
              className="h-8 px-3.5 text-[12px]"
              onClick={onLoadSample}
              disabled={sampleDisabled}
            >
              <Play size={12} weight="fill" aria-hidden="true" />
              Load Sample
            </Button>
          ) : null}
        </div>

        {error ? (
          <div className="mt-5 flex items-start gap-2 rounded-[7px] border border-hairline bg-control px-3 py-2 text-left">
            <WarningCircle
              size={13}
              aria-hidden="true"
              className="mt-[1px] shrink-0 text-ink-2"
            />
            <p className="min-w-0 flex-1 text-[11.5px] leading-snug text-ink">{error}</p>
          </div>
        ) : null}

        <div className="mt-6 border-t border-hairline pt-4">
          <p className="gf-mono text-[10px] uppercase leading-none tracking-[0.1em] text-ink-3">
            MP4 · MOV · BBL · GCSV
          </p>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5">
            <Capability
              label="WebGPU"
              state={gpuState}
              detail={supportReport?.adapterName ?? supportReport?.reason}
            />
            <Capability label="WebCodecs" state={codecsState} />
          </div>
          {supportReport && !supportReport.supported && supportReport.reason ? (
            <p className="mx-auto mt-2.5 max-w-[40ch] text-[10.5px] leading-snug text-ink-3">
              {supportReport.reason}
            </p>
          ) : null}
        </div>
      </section>
    </div>
  );
}

export default EmptyDropState;
