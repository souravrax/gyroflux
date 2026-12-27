// SPDX-License-Identifier: GPL-3.0-or-later
import { ArrowSquareOut, Scales } from '@phosphor-icons/react';
import { GyrofluxLogo } from '../../assets/GyrofluxLogo';
import { Button, ModalDialog } from '@/ui';

export interface AboutDialogProps {
  open: boolean;
  onClose: () => void;
  /** Optional public repository URL for Corresponding Source (GPLv3 §6). */
  sourceRepoUrl?: string;
}

const DEFAULT_SOURCE_REPO_URL =
  (import.meta.env.VITE_GYROFLUX_SOURCE_URL as string | undefined)?.trim() ||
  'https://github.com/souravrax/gyroflux';

export function AboutDialog({
  open,
  onClose,
  sourceRepoUrl = DEFAULT_SOURCE_REPO_URL,
}: AboutDialogProps) {
  const hasCustomRepo = sourceRepoUrl !== 'https://github.com/gyroflow/gyroflow';

  return (
    <ModalDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="About & License"
      subtitle="Gyroflux Web · GNU GPL-3.0-or-later"
      className="sm:max-w-[460px]"
      footer={
        <Button variant="secondary" size="md" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="flex flex-col gap-4 text-[12px] leading-relaxed text-ink-2">
        <div className="flex items-center gap-3 rounded-[10px] bg-[var(--bg-well)] px-3.5 py-3 shadow-[inset_0_1px_2px_var(--sh-inset)]">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] bg-panel text-ink shadow-[var(--shadow-btn)]">
            <GyrofluxLogo size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-semibold leading-tight text-ink">Gyroflux Web</p>
            <p className="mt-0.5 text-[11px] leading-snug text-ink-2">
              Independent browser-native fork of Gyroflow (not affiliated with or endorsed by
              Gyroflow). 100% client-side via Rust WASM, WebGPU &amp; WebCodecs.
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="gf-label flex items-center gap-1.5">
            <Scales size={12} aria-hidden="true" />
            Copyright &amp; License
          </span>
          <p className="text-[11.5px] leading-relaxed text-ink-2">
            Copyright © 2026 Gyroflux contributors. Derived from{' '}
            <span className="font-medium text-ink">Gyroflow</span> — upstream copyright ©
            2021–2026 Adrian (<span className="gf-mono text-[10.5px]">adrian.eddy@gmail.com</span>
            ), Elvin Chen, Aphobius, Marc Roeschlin, Maik, and Gyroflow contributors.
          </p>
          <p className="text-[11.5px] leading-relaxed text-ink-2">
            Licensed under the{' '}
            <span className="font-medium text-ink">
              GNU General Public License v3.0 or later (GPL-3.0-or-later)
            </span>
            . This program is distributed in the hope that it will be useful, but{' '}
            <span className="font-medium text-ink">WITHOUT ANY WARRANTY</span>; without even the
            implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
          </p>
        </div>

        <div className="flex flex-col gap-1.5 border-t border-hairline pt-3">
          <span className="gf-label">Corresponding Source &amp; Legal</span>
          <div className="flex flex-col gap-1.5">
            <a
              href="https://www.gnu.org/licenses/gpl-3.0.html"
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-between gap-2 rounded-[8px] bg-[var(--bg-well)] px-3 py-2 text-[11.5px] text-ink transition-colors duration-150 hover:bg-hover"
            >
              <span>GNU General Public License v3.0</span>
              <ArrowSquareOut size={13} className="shrink-0 text-ink-3" aria-hidden="true" />
            </a>
            <a
              href={sourceRepoUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-between gap-2 rounded-[8px] bg-[var(--bg-well)] px-3 py-2 text-[11.5px] text-ink transition-colors duration-150 hover:bg-hover"
            >
              <span>
                {hasCustomRepo
                  ? 'Gyroflux Corresponding Source Repository'
                  : 'Corresponding Source (set VITE_GYROFLUX_SOURCE_URL)'}
              </span>
              <ArrowSquareOut size={13} className="shrink-0 text-ink-3" aria-hidden="true" />
            </a>
            <a
              href="https://github.com/gyroflow/gyroflow"
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-between gap-2 rounded-[8px] bg-[var(--bg-well)] px-3 py-2 text-[11.5px] text-ink transition-colors duration-150 hover:bg-hover"
            >
              <span>Upstream Gyroflow Project</span>
              <ArrowSquareOut size={13} className="shrink-0 text-ink-3" aria-hidden="true" />
            </a>
          </div>
        </div>

        <p className="border-t border-hairline pt-3 text-[10.5px] leading-relaxed text-ink-3">
          Third-party components retain their respective licenses: telemetry-parser (GPL-3.0+),
          Base UI, Phosphor Icons, React, Vite, Tailwind CSS, mp4box.js, mp4-muxer, and Google
          Fonts Plus Jakarta Sans &amp; JetBrains Mono (SIL OFL 1.1).
        </p>
      </div>
    </ModalDialog>
  );
}

export default AboutDialog;
