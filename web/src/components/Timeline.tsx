import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import {
  api,
  type ActivityKind,
  type NameMap,
  type ObjectDescribe,
  type RecordData,
  type TimelineBlock,
  type TimelineFilter,
  type TimelineInfo,
  type TimelinePage,
  type TimelineRow,
} from '../api';
import { useAsync } from '../hooks';
import { lookupIds } from '../lib/fields';
import { t } from '../lib/i18n';
import {
  DEFAULT_FILTER,
  MAX_TIMELINE_ROWS,
  TIMELINE_ROWS,
  byMonth,
  createLabel,
  hidesActivities,
  requestedChildren,
  timelineTitle,
  withMoreRows,
  type TimelineSection,
} from '../lib/timeline';
import { ActionPlans } from './ActionPlans';
import { ActivityForm, type ActivityDraft } from './ActivityForm';
import { ActivityIcon } from './ActivityIcon';
import { ErrorBanner } from './ErrorBanner';
import { TimelineFilterPanel } from './TimelineFilterPanel';
import { TimelineItem } from './TimelineItem';

interface Props {
  /** Блок ленты, который виден у этой записи (`shownPage`). */
  block: TimelineBlock;
  /** Объект страницы. */
  describe: ObjectDescribe;
  record: RecordData;
  /** Лента на своей странице «View All»: строк больше, ссылки на неё саму нет. */
  whole?: boolean;
  rows?: number;
  /** Фильтр по «Apply»: действует, пока пользователь не ушёл со страницы, и после правки карточки. */
  applied?: TimelineFilter | null;
  onApplied?: (filter: TimelineFilter) => void;
  /** Активности изменились: от задач может зависеть и сама запись. */
  onChanged?: () => void;
}

/** Лента активностей записи: предстоящие и просроченные, ниже — история по месяцам. */
export function Timeline(props: Props) {
  const object = props.describe.name;
  const loaded = useAsync(
    async (signal) => {
      const info = await api.timelineInfo(object, signal);
      const objects = [...new Set(info.kinds.map((k) => k.object))];
      const described = await Promise.all(objects.map((name) => api.describe(name, signal)));
      return { info, objects: new Map(described.map((d) => [d.name, d])) };
    },
    [object],
  );
  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data) return null;
  return <TimelineView {...props} info={loaded.data.info} objects={loaded.data.objects} />;
}

interface Shown {
  upcoming: TimelinePage;
  past: TimelinePage;
  names: NameMap;
}

type Form = { kind: ActivityKind; row: TimelineRow | null };

function TimelineView({
  block,
  describe,
  record,
  whole = false,
  rows: step = TIMELINE_ROWS,
  applied = null,
  onApplied,
  onChanged,
  info,
  objects,
}: Props & { info: TimelineInfo; objects: Map<string, ObjectDescribe> }) {
  const object = describe.name;
  const [filter, setFilter] = useState<TimelineFilter>(applied ?? info.filter ?? DEFAULT_FILTER);
  const [saved, setSaved] = useState(info.filter !== null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [folded, setFolded] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [busy, setBusy] = useState<{ id: string; completing: boolean } | null>(null);
  const [more, setMore] = useState<TimelineSection | null>(null);
  const [error, setError] = useState<Error | null>(null);
  /** Что произошло: вслух — всегда, на виду — только если по ленте этого не понять. */
  const [notice, setNotice] = useState<{ text: string; visible: boolean } | null>(null);
  /** Сколько раз ленту перечитали: вместе с ней перечитываются планы. */
  const [version, setVersion] = useState(0);
  /** Сколько строк раздела уже показано: перечитанная лента не сворачивается к первой странице. */
  const counts = useRef({ upcoming: step, past: step });
  const pending = useRef<AbortController | null>(null);
  const upcomingToggle = useRef<HTMLButtonElement>(null);
  const pastHeading = useRef<HTMLHeadingElement>(null);
  const root = useRef<HTMLElement>(null);
  /** Куда вернуть фокус после формы: кнопка вида либо меню строки. */
  const opener = useRef<string | null>(null);
  /** Меню сохранённой строки, пока лента перечитывается. */
  const moved = useRef<string | null>(null);
  /** Введённое в открытую форму. */
  const draft = useRef<ActivityDraft | null>(null);

  const rollup = requestedChildren(block, info);
  const kinds = new Map(info.kinds.map((k) => [k.key, k]));
  const load = (section: TimelineSection, limit: number, after: string | undefined, signal: AbortSignal) =>
    api.timeline(object, record.id, { section, filter, rollup, limit, after }, signal);
  const namesFor = (rows: TimelineRow[], signal: AbortSignal) =>
    api.names(
      [...new Set([...objects.values()].flatMap((d) => lookupIds(d.fields, rows.filter((r) => r.object === d.name).map((r) => r.record))))],
      signal,
    );

  const key = JSON.stringify([filter, rollup]);
  const loaded = useAsync<Shown>(
    async (signal) => {
      // Показанного бывает больше, чем сервер отдаёт за раз: тогда — несколькими страницами.
      const whole = async (section: TimelineSection) => {
        let page: TimelinePage = { rows: [], next: null };
        do {
          const limit = Math.min(MAX_TIMELINE_ROWS, counts.current[section] - page.rows.length);
          page = withMoreRows(page, await load(section, limit, page.next ?? undefined, signal));
        } while (page.next !== null && page.rows.length < counts.current[section]);
        return page;
      };
      const [upcoming, past] = await Promise.all([whole('upcoming'), whole('past')]);
      return { upcoming, past, names: await namesFor([...upcoming.rows, ...past.rows], signal) };
    },
    [object, record, key],
  );
  // Догрузка, начатая до того, как ленту перечитали, в новую не попадает.
  useEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
      setMore(null);
    },
    [object, record, key],
  );

  const refresh = () => {
    onChanged?.();
    pending.current?.abort();
    pending.current = null;
    setMore(null);
    loaded.reload();
    setVersion((v) => v + 1);
  };
  const apply = (next: TimelineFilter) => {
    counts.current = { upcoming: step, past: step };
    setError(null);
    setNotice(null);
    setFilter(next);
    onApplied?.(next);
  };

  const showMore = async (section: TimelineSection) => {
    const shown = loaded.data;
    const after = shown?.[section].next;
    if (!shown || !after) return;
    const controller = new AbortController();
    pending.current?.abort();
    pending.current = controller;
    setMore(section);
    setError(null);
    try {
      const page = await load(section, step, after, controller.signal);
      const names = await namesFor(page.rows, controller.signal);
      if (controller.signal.aborted) return;
      const next = withMoreRows(shown[section], page);
      counts.current[section] = next.rows.length;
      loaded.setData({ ...shown, [section]: next, names: { ...shown.names, ...names } });
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setMore(null);
      }
    }
  };

  /** Правка строки, после которой она уходит со своего места: фокус — на заголовок раздела. */
  const act = async (row: TimelineRow, section: TimelineSection, completing: boolean, action: () => Promise<unknown>, done: string) => {
    if (busy !== null) return;
    setBusy({ id: row.record.id, completing });
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice({ text: done, visible: false });
      (section === 'upcoming' ? upcomingToggle : pastHeading).current?.focus();
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(null);
    }
  };
  // Строка остаётся занятой, пока лента не перечитана: иначе флажок на миг снова пуст.
  useEffect(() => setBusy(null), [loaded.data, loaded.error]);

  const openForm = (kind: ActivityKind, row: TimelineRow | null) => {
    opener.current = row ? `[data-activity="${row.record.id}"] [aria-haspopup="menu"]` : `[data-create="${kind.key}"]`;
    setNotice(null);
    draft.current = null;
    setForm({ kind, row });
  };
  const closeForm = () => setForm(null);
  // После отрисовки: пока форма открыта, кнопки видов заблокированы, а меню строки на странице нет.
  useLayoutEffect(() => {
    if (form !== null || opener.current === null) return;
    (root.current?.querySelector<HTMLElement>(opener.current) ?? upcomingToggle.current)?.focus();
    opener.current = null;
  }, [form]);
  // Правка могла перенести строку в другой раздел или убрать из ленты, и её меню ушло вместе с фокусом.
  useLayoutEffect(() => {
    if (moved.current === null) return;
    if (document.activeElement === document.body) {
      (root.current?.querySelector<HTMLElement>(moved.current) ?? upcomingToggle.current)?.focus();
    }
    moved.current = null;
  }, [loaded.data, loaded.error]);

  if (info.kinds.length === 0) {
    return (
      <section className="card timeline" data-timeline>
        <h2>{timelineTitle(block)}</h2>
        <p className="hint">{t('There are no activity types to show here.')}</p>
      </section>
    );
  }

  const shown = loaded.data;
  const all = shown ? [...shown.upcoming.rows, ...shown.past.rows].map((r) => r.record.id) : [];
  const allExpanded = all.length > 0 && all.every((id) => expanded.has(id));
  // Правка стоит на месте своей строки; строки не стало (сменили фильтр, лента не перечиталась) — над лентой.
  const formOnTop = form !== null && (form.row === null || !all.includes(form.row.record.id));
  const creatable = info.kinds.filter((k) => k.create);

  const formView = (current: Form) => {
    const described = objects.get(current.kind.object);
    return (
      described && (
        <ActivityForm
          key={`${current.kind.key}-${current.row?.record.id ?? 'new'}`}
          kind={current.kind}
          describe={described}
          record={current.row?.record ?? null}
          about={{ id: record.id, name: record.name, object }}
          names={shown?.names ?? {}}
          draft={draft}
          onSaved={(result) => {
            const gone = result._access?.read === false;
            const name = result.name;
            setNotice({ text: gone ? t('“{name}” was saved. It is no longer available to you.', { name }) : t('“{name}” was saved.', { name }), visible: gone });
            moved.current = opener.current;
            closeForm();
            refresh();
          }}
          onCancel={closeForm}
        />
      )
    );
  };

  const rowView = (section: TimelineSection) => (row: TimelineRow) => {
    const kind = kinds.get(row.kind);
    const described = objects.get(row.object);
    if (!kind || !described || !shown) return null;
    const { id, name } = row.record;
    if (form?.row?.record.id === id) return <li key={id}>{formView(form)}</li>;
    return (
      <TimelineItem
        key={id}
        row={row}
        kind={kind}
        describe={described}
        section={section}
        names={shown.names}
        pageRecord={record.id}
        expanded={expanded.has(id)}
        busy={busy?.id === id}
        editingOther={form !== null}
        completing={busy?.id === id && busy.completing}
        onExpand={(open) =>
          setExpanded((current) => {
            const next = new Set(current);
            if (open) next.add(id);
            else next.delete(id);
            return next;
          })
        }
        onComplete={() =>
          void act(row, section, true, () => api.updateRecord(row.object, id, kind.completion ?? {}), t('“{name}” was completed.', { name }))
        }
        onEdit={() => openForm(kind, row)}
        onDelete={() => void act(row, section, false, () => api.deleteRecord(row.object, id), t('“{name}” was moved to the recycle bin.', { name }))}
      />
    );
  };

  const moreView = (section: TimelineSection) =>
    shown?.[section].next != null && (
      <p className="hint">
        <button type="button" className="link" disabled={more !== null || loaded.loading} onClick={() => void showMore(section)}>
          {more === section ? t('Loading…') : section === 'upcoming' ? t('Show more upcoming') : t('Show more history')}
        </button>
      </p>
    );

  return (
    <section className="card timeline" data-timeline ref={root} aria-busy={loaded.loading}>
      <h2>{timelineTitle(block)}</h2>
      {creatable.length > 0 && (
        <div className="timeline-create">
          {creatable.map((kind) => (
            <button type="button" className="button" key={kind.key} data-create={kind.key} disabled={form !== null} onClick={() => openForm(kind, null)}>
              <ActivityIcon icon={kind.icon} /> {createLabel(kind)}
            </button>
          ))}
        </div>
      )}
      {form && formOnTop && formView(form)}
      {describe.action_plans && <ActionPlans object={object} record={record} version={version} onChanged={refresh} />}
      <TimelineFilterPanel
        filter={filter}
        kinds={info.kinds}
        saved={saved}
        onApply={apply}
        onSave={async (next) => {
          await api.saveTimelineFilter(object, next);
          setSaved(true);
          apply(next);
        }}
        onRestore={async () => {
          if (saved) await api.deleteTimelineFilter(object);
          setSaved(false);
          apply(DEFAULT_FILTER);
        }}
      />
      <p className="hint timeline-links">
        <button type="button" className="link" disabled={loaded.loading} onClick={refresh}>
          {t('Refresh')}
        </button>
        {' • '}
        <button
          type="button"
          className="link"
          disabled={all.length === 0}
          onClick={() => setExpanded(new Set(allExpanded ? [] : all))}
        >
          {allExpanded ? t('Collapse All') : t('Expand All')}
        </button>
        {!whole && (
          <>
            {' • '}
            <Link to={`/o/${object}/${record.id}/timeline`}>{t('View All')}</Link>
          </>
        )}
      </p>
      <p className={notice?.visible ? 'notice' : 'visually-hidden'} role="status">
        {notice?.text}
      </p>
      <ErrorBanner error={error ?? loaded.error} />
      <h3 className="timeline-section">
        <button type="button" ref={upcomingToggle} aria-expanded={!folded} onClick={() => setFolded(!folded)}>
          <span aria-hidden="true">{folded ? '▸' : '▾'}</span>{' '}
          {t('Upcoming & Overdue')}
        </button>
      </h3>
      {shown && (
        <div data-section="upcoming" hidden={folded}>
          {shown.upcoming.rows.length === 0 ? (
            <p className="timeline-empty">
              {t('No activities to show.')}
              {creatable.length > 0 && ` ${t('Plan a meeting or a task to see it here.')}`}
            </p>
          ) : (
            <ul className="timeline-rows">{shown.upcoming.rows.map(rowView('upcoming'))}</ul>
          )}
          {moreView('upcoming')}
        </div>
      )}
      <h3 className="timeline-section" ref={pastHeading} tabIndex={-1}>
        {t('History')}
      </h3>
      {shown && (
        <div data-section="past">
          {shown.past.rows.length === 0 ? (
            <p className="timeline-empty">{t('No past activity. Past meetings and completed tasks show up here.')}</p>
          ) : (
            byMonth(shown.past.rows).map((month) => (
              <div key={month.key} role="group" aria-label={month.label}>
                <h4 className="timeline-month">{month.label}</h4>
                <ul className="timeline-rows">{month.rows.map(rowView('past'))}</ul>
              </div>
            ))
          )}
          {moreView('past')}
        </div>
      )}
      {hidesActivities(filter) && (
        <div className="timeline-filtered">
          <span className="hint">{t('Filters may be hiding some activities.')}</span>
          <button type="button" className="button" onClick={() => apply({ ...DEFAULT_FILTER, sort: filter.sort })}>
            {t('Show All Activities')}
          </button>
        </div>
      )}
    </section>
  );
}
