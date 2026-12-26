import { useEffect, useRef, useState } from 'react';

import type { ActivityKind, TimelineFilter } from '../api';
import { t } from '../lib/i18n';
import { DEFAULT_FILTER, RANGES, filterText, isDefaultFilter, toggleKind } from '../lib/timeline';
import { ErrorBanner } from './ErrorBanner';

interface Props {
  filter: TimelineFilter;
  kinds: ActivityKind[];
  /** Запомнен ли фильтр для пользователя: тогда «Restore Defaults» его забывает. */
  saved: boolean;
  onApply: (filter: TimelineFilter) => void;
  onSave: (filter: TimelineFilter) => Promise<void>;
  onRestore: () => Promise<void>;
}

/** Строка «Filters: …» и панель фильтра ленты под шестерёнкой. */
export function TimelineFilterPanel({ filter, kinds, saved, onApply, onSave, onRestore }: Props) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(filter);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const gear = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>('input:checked')?.focus();
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node && root.current?.contains(event.target))) setOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open]);

  const close = () => {
    setOpen(false);
    gear.current?.focus();
  };
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      close();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  const patch = (change: Partial<TimelineFilter>) => setDraft((current) => ({ ...current, ...change }));
  const radio = (group: string, label: string, checked: boolean, change: Partial<TimelineFilter>) => (
    <label className="choice" key={label}>
      <input type="radio" name={`timeline-${group}`} checked={checked} onChange={() => patch(change)} /> {label}
    </label>
  );
  const none = draft.kinds?.length === 0;

  return (
    <div className="timeline-filter" ref={root}>
      <span className="hint">{t('Filters: {filters}', { filters: filterText(filter, kinds) })}</span>
      <button
        ref={gear}
        type="button"
        className="button timeline-gear"
        aria-label={t('Timeline filters')}
        title={t('Timeline filters')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setDraft(filter);
          setError(null);
          setOpen(!open);
        }}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path fill="currentColor" d="M3 5h18v2H3V5Zm3 6h12v2H6v-2Zm4 6h4v2h-4v-2Z" />
        </svg>
      </button>
      {open && (
        <div
          ref={panel}
          className="timeline-filter-panel"
          role="dialog"
          aria-label={t('Timeline filters')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') close();
          }}
        >
          <fieldset className="choices">
            <legend>{t('Date range')}</legend>
            {RANGES.map((r) => radio('range', r.label, draft.range === r.value, { range: r.value }))}
          </fieldset>
          <fieldset className="choices">
            <legend>{t('Activities to show')}</legend>
            {radio('mine', t('All activities'), !draft.mine, { mine: false })}
            {radio('mine', t('My activities'), draft.mine, { mine: true })}
          </fieldset>
          <fieldset className="choices">
            <legend>{t('Activity type')}</legend>
            <label className="choice">
              <input
                type="checkbox"
                checked={draft.kinds === null}
                onChange={(e) => patch({ kinds: e.target.checked ? null : [] })}
              />{' '}
              {t('All types')}
            </label>
            {kinds.map((kind) => (
              <label className="choice" key={kind.key}>
                <input
                  type="checkbox"
                  checked={draft.kinds === null || draft.kinds.includes(kind.key)}
                  onChange={(e) => patch({ kinds: toggleKind(draft, kinds, kind.key, e.target.checked) })}
                />{' '}
                {kind.label}
              </label>
            ))}
          </fieldset>
          <fieldset className="choices">
            <legend>{t('Sort upcoming & overdue activities')}</legend>
            {radio('sort', t('Oldest dates first'), draft.sort === 'oldest', { sort: 'oldest' })}
            {radio('sort', t('Newest dates first'), draft.sort === 'newest', { sort: 'newest' })}
          </fieldset>
          <ErrorBanner error={error} />
          {none && <p className="hint">{t('Choose at least one activity type.')}</p>}
          <div className="form-actions">
            <button
              type="button"
              disabled={busy || (!saved && isDefaultFilter(filter) && isDefaultFilter(draft))}
              onClick={() => {
                setDraft(DEFAULT_FILTER);
                void run(onRestore);
              }}
            >
              {t('Restore Defaults')}
            </button>
            <button type="button" disabled={busy || none} onClick={() => void run(() => onSave(draft))}>
              {t('Apply & Save')}
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || none}
              onClick={() => {
                onApply(draft);
                close();
              }}
            >
              {t('Apply')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
