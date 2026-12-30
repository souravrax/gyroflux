// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react';
import {
  ArrowCounterClockwise,
  FolderOpen,
  GithubLogo,
  Info,
  Moon,
  Sun,
} from '@phosphor-icons/react';
import { GyrofluxLogo } from '../../assets/GyrofluxLogo';
import { Button, Tooltip } from '../../ui';

export interface HeaderProps {
  hasVideo: boolean;
  onOpenFile: () => void;
  onReset: () => void;
  onOpenAbout?: () => void;
  resetDisabled?: boolean;
}

type Theme = 'light' | 'dark';

function readThemeFromDocument(): Theme {
  if (typeof document !== 'undefined') {
    const content = document
      .querySelector('meta[name="color-scheme"]')
      ?.getAttribute('content')
      ?.trim()
      .toLowerCase();
    if (content === 'dark') return 'dark';
    if (content === 'light') return 'light';
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

export function Header({
  hasVideo,
  onOpenFile,
  onReset,
  onOpenAbout,
  resetDisabled = false,
}: HeaderProps) {
  const [theme, setTheme] = useState<Theme>(readThemeFromDocument);

  // Follow OS changes while the meta tag still allows both schemes, and sync across tabs.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (event: MediaQueryListEvent) => {
      const content = document
        .querySelector('meta[name="color-scheme"]')
        ?.getAttribute('content')
        ?.trim()
        .toLowerCase();
      if (content !== 'dark' && content !== 'light') {
        setTheme(event.matches ? 'dark' : 'light');
      }
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== 'color-scheme') return;
      const meta = document.querySelector('meta[name="color-scheme"]');
      const nextMeta = event.newValue === 'dark' || event.newValue === 'light' ? event.newValue : 'light dark';
      if (meta) meta.setAttribute('content', nextMeta);
      setTheme(readThemeFromDocument());
    };
    media.addEventListener('change', handleChange);
    window.addEventListener('storage', handleStorage);
    return () => {
      media.removeEventListener('change', handleChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const toggleTheme = () => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    const systemPrefersDark =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    const systemTheme: Theme = systemPrefersDark ? 'dark' : 'light';
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (next === systemTheme) {
      if (meta) meta.setAttribute('content', 'light dark');
      try {
        localStorage.removeItem('color-scheme');
      } catch {
        /* storage unavailable */
      }
    } else {
      if (meta) meta.setAttribute('content', next);
      try {
        localStorage.setItem('color-scheme', next);
      } catch {
        /* storage unavailable */
      }
    }
  };

  const themeTooltip = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';

  return (
    <header className="relative z-30 flex h-11 shrink-0 items-center gap-2 bg-transparent px-3.5">
      <div className="flex min-w-0 items-center gap-2">
        <GyrofluxLogo size={19} className="shrink-0 text-ink" />
        <span className="select-none text-[13px] font-semibold leading-none tracking-[-0.02em] text-ink">
          Gyroflux
        </span>

        <span className="mx-1 h-4 w-px shrink-0 bg-hairline" aria-hidden="true" />

        <Tooltip content="Open video file" side="bottom">
          <Button
            variant="secondary"
            size="sm"
            className="px-2 text-[11.5px] sm:px-2.5"
            onClick={onOpenFile}
            aria-label="Open video file"
          >
            <FolderOpen size={13} aria-hidden="true" />
            <span className="hidden sm:inline">Open</span>
          </Button>
        </Tooltip>

        {hasVideo ? (
          <Tooltip content="Reset workspace and remove clip" side="bottom">
            <Button
              variant="ghost"
              size="sm"
              className="px-2 text-[11.5px]"
              onClick={onReset}
              disabled={resetDisabled}
              aria-label="Reset workspace and remove clip"
            >
              <ArrowCounterClockwise size={13} aria-hidden="true" />
              <span className="hidden sm:inline">Reset</span>
            </Button>
          </Tooltip>
        ) : null}
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Tooltip content="GitHub repository" side="bottom">
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            nativeButton={false}
            render={
              <a
                href="https://github.com/souravrax/gyroflux"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Gyroflux GitHub repository"
              />
            }
          >
            <GithubLogo size={14} aria-hidden="true" />
          </Button>
        </Tooltip>

        {onOpenAbout ? (
          <Tooltip content="About & GPL-3.0 license" side="bottom">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label="About Gyroflux and GPL-3.0 license"
              onClick={onOpenAbout}
            >
              <Info size={14} aria-hidden="true" />
            </Button>
          </Tooltip>
        ) : null}

        <Tooltip content={themeTooltip} side="bottom">
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={themeTooltip}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? (
              <Sun size={14} aria-hidden="true" />
            ) : (
              <Moon size={14} aria-hidden="true" />
            )}
          </Button>
        </Tooltip>
      </div>
    </header>
  );
}

export default Header;
