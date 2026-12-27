// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { CaretDown, Check, MagnifyingGlass, X } from '@phosphor-icons/react';
import type { LensProfileSummary } from '../../contracts/types';
import { Popover, TextInput } from '../../ui';

export interface LensComboboxProps {
  selected: LensProfileSummary | null;
  onSelect: (profile: LensProfileSummary) => void;
  onSearch: (query: string) => Promise<LensProfileSummary[]>;
  disabled?: boolean;
  placeholder?: string;
  debounceMs?: number;
  className?: string;
}

export function LensCombobox({
  selected,
  onSelect,
  onSearch,
  disabled = false,
  placeholder = 'Select lens profile',
  debounceMs = 150,
  className,
}: LensComboboxProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<LensProfileSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const generatedId = useId();
  const listboxId = `${generatedId}-listbox`;

  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const requestSeq = useRef(0);

  const onSearchRef = useRef(onSearch);
  const selectedIdRef = useRef<string | null>(selected?.identifier ?? null);
  selectedIdRef.current = selected?.identifier ?? null;

  useEffect(() => {
    onSearchRef.current = onSearch;
  }, [onSearch]);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    setQuery('');
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (next) {
        setQuery('');
        setOpen(true);
      } else {
        close(false);
      }
    },
    [close],
  );

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
  }, [open]);

  // Debounced lens search with stale-response protection
  useEffect(() => {
    if (!open) return;
    const seq = ++requestSeq.current;
    const delay = query.trim() === '' ? 0 : debounceMs;
    setLoading(true);
    const timer = window.setTimeout(() => {
      Promise.resolve()
        .then(() => onSearchRef.current(query))
        .then((items) => {
          if (requestSeq.current !== seq) return;
          const list = Array.isArray(items) ? items : [];
          setResults(list);
          setLoading(false);
          const selectedIndex = list.findIndex(
            (profile) => profile.identifier === selectedIdRef.current,
          );
          setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
        })
        .catch(() => {
          if (requestSeq.current !== seq) return;
          setResults([]);
          setLoading(false);
          setActiveIndex(0);
        });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [open, query, debounceMs]);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open, results]);

  const selectProfile = (profile: LensProfileSummary) => {
    onSelect(profile);
    close(true);
  };

  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (results.length === 0) return;
      setActiveIndex((index) => (index + 1) % results.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length === 0) return;
      setActiveIndex((index) => (index - 1 + results.length) % results.length);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(Math.max(0, results.length - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const profile = results[activeIndex];
      if (profile) selectProfile(profile);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      close(false);
    }
  };

  const activeOptionId =
    open && results[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined;

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      className="gf-combo-trigger flex h-8 w-full items-center justify-between gap-2 rounded-[7px] border border-hairline bg-control px-2.5 text-left text-[11.5px] text-ink disabled:cursor-not-allowed disabled:opacity-45"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={listboxId}
      disabled={disabled}
    >
      <span className={`truncate ${selected ? 'text-ink' : 'text-ink-3'}`}>
        {selected ? selected.displayName : placeholder}
      </span>
      <CaretDown
        size={13}
        weight="bold"
        aria-hidden="true"
        className="shrink-0 text-ink-3 transition-transform duration-[160ms] ease-[var(--ease-out)]"
        style={{ transform: open ? 'rotate(180deg)' : 'rotate(0deg)' }}
      />
    </button>
  );

  return (
    <div className={['relative', className ?? ''].filter(Boolean).join(' ')}>
      <Popover
        trigger={trigger}
        open={open}
        onOpenChange={handleOpenChange}
        side="bottom"
        align="start"
        sideOffset={6}
        ariaLabel="Lens profiles"
        className="gf-combo-panel flex max-h-[min(296px,var(--available-height))] w-[max(300px,var(--anchor-width))] max-w-[calc(100vw_-_16px)] flex-col rounded-[8px] p-2"
      >
        <div className="relative shrink-0">
          <MagnifyingGlass
            size={13}
            weight="bold"
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3"
          />
          <TextInput
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={open}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            aria-label="Search lens profiles"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="Search camera, lens, aspect…"
            autoComplete="off"
            spellCheck={false}
            className="h-7 w-full rounded-[6px] border border-hairline bg-control pl-7 pr-7 text-[11.5px] text-ink placeholder:text-ink-3 focus:border-hairline-strong focus:outline-none"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              className="absolute right-1.5 top-1/2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded-[3px] text-ink-3 transition-colors duration-150 ease-[var(--ease-out)] hover:bg-hover hover:text-ink"
            >
              <X size={10} weight="bold" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div
          id={listboxId}
          role="listbox"
          aria-label="Lens profiles"
          aria-busy={loading || undefined}
          className="mt-1.5 min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-[6px] border border-hairline p-1"
        >
          {loading && results.length === 0 ? (
            <div className="px-2 py-3 text-center text-[11px] text-ink-3">Searching…</div>
          ) : results.length === 0 ? (
            <div className="px-2 py-3 text-center text-[11px] text-ink-3">
              No matching profiles
            </div>
          ) : (
            results.map((profile, index) => {
              const isSelected = profile.identifier === selected?.identifier;
              return (
                <button
                  key={profile.identifier}
                  id={`${listboxId}-opt-${index}`}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  tabIndex={-1}
                  className="gf-combo-option flex w-full items-start gap-2 rounded-[5px] px-2 py-1.5 text-left"
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => selectProfile(profile)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-[11.5px] font-medium leading-tight text-ink">
                        {profile.cameraBrand}
                      </span>
                      <span className="truncate text-[11.5px] leading-tight text-ink-2">
                        {profile.cameraModel}
                      </span>
                      {profile.isOfficial ? (
                        <span className="gf-mono ml-auto shrink-0 rounded-[3px] border border-hairline px-1 py-px text-[8.5px] uppercase leading-none tracking-[0.06em] text-ink-2">
                          Official
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-1 flex items-center gap-1.5">
                      <span className="truncate text-[10.5px] leading-tight text-ink-2">
                        {profile.lensModel}
                      </span>
                      <span className="gf-mono ml-auto shrink-0 text-[10px] leading-none tabular-nums text-ink-3">
                        {profile.aspectRatio}
                      </span>
                    </span>
                  </span>
                  {isSelected ? (
                    <Check
                      size={13}
                      weight="bold"
                      aria-hidden="true"
                      className="mt-[1px] shrink-0 text-ink"
                    />
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      </Popover>
    </div>
  );
}

export default LensCombobox;
