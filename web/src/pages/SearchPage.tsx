import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';

import { api } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { t } from '../lib/i18n';
import {
  MIN_QUERY_CHARS,
  PAGE_LIMIT,
  firstResults,
  hasMoreResults,
  isSearchable,
  matchText,
  recordPath,
  searchText,
  withMoreResults,
  type ShownGroup,
} from '../lib/search';

/**
 * Страница результатов глобального поиска `/search?q=…` (docs/global-search.md): по
 * каждому объекту, где что-то нашлось, — таблица по 20 записей и «Show more».
 */
export function SearchPage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const q = searchText(params.get('q') ?? '');
  return (
    <div className="page">
      <header className="page-header">
        <h1>{t('Search results')}</h1>
      </header>
      {isSearchable(q) ? (
        // Новый запрос или повторный Enter с тем же — всё заново: догрузки прежнего отменяются вместе с ним.
        <Results key={`${location.key}:${q}`} q={q} />
      ) : (
        <p className="hint">
          {t('{count, plural, one {Type at least # characters in the search box above.} other {Type at least # characters in the search box above.}}', { count: MIN_QUERY_CHARS })}
        </p>
      )}
    </div>
  );
}

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

function Results({ q }: { q: string }) {
  const loaded = useAsync(async (signal) => firstResults(await api.search(q, { limit: PAGE_LIMIT }, signal)), [q]);
  const shown = useRef<ShownGroup[]>([]);
  shown.current = loaded.data ?? [];
  const [more, setMore] = useState<Record<string, { busy: boolean; error: Error | null }>>({});
  const pending = useRef(new Map<string, AbortController>());

  useEffect(() => {
    const loads = pending.current;
    return () => {
      for (const load of loads.values()) load.abort();
      loads.clear();
    };
  }, [q]);

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data) return <p className="hint">{t('Searching…')}</p>;
  if (loaded.data.length === 0) return <p className="hint">{t('No records match “{query}”.', { query: q })}</p>;

  const showMore = async (group: ShownGroup) => {
    const object = group.object;
    const controller = new AbortController();
    pending.current.get(object)?.abort();
    pending.current.set(object, controller);
    setMore((m) => ({ ...m, [object]: { busy: true, error: null } }));
    try {
      const page = await api.search(q, { limit: PAGE_LIMIT, object, offset: group.next }, controller.signal);
      if (controller.signal.aborted) return;
      // Догрузки разных объектов идут одновременно: дополняется то, что показано сейчас.
      shown.current = shown.current.map((g) => (g.object === object ? withMoreResults(g, page) : g));
      loaded.setData(shown.current);
      setMore((m) => ({ ...m, [object]: { busy: false, error: null } }));
    } catch (e) {
      if (controller.signal.aborted) return;
      setMore((m) => ({ ...m, [object]: { busy: false, error: asError(e) } }));
    } finally {
      if (pending.current.get(object) === controller) pending.current.delete(object);
    }
  };

  return (
    <>
      <p className="hint">{t('Records matching “{query}”.', { query: q })}</p>
      {loaded.data.map((group) => {
        const state = more[group.object];
        return (
          <section key={group.object} className="card related-list search-results" data-search-group={group.object}>
            <h2>
              {group.label} ({group.total})
            </h2>
            <table className="plain">
              <thead>
                <tr>
                  <th>{t('Name')}</th>
                  <th>{t('Matched field')}</th>
                </tr>
              </thead>
              <tbody>
                {group.records.map((record) => (
                  <tr key={record.id}>
                    <td>
                      <Link to={recordPath(group.object, record.id)}>{record.name}</Link>
                    </td>
                    <td>{matchText(record.match)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ErrorBanner error={state?.error ?? null} />
            {hasMoreResults(group) && (
              <p className="hint">
                {t('Showing {shown} of {total}.', { shown: group.records.length, total: group.total })}{' '}
                <button type="button" className="link" disabled={state?.busy} onClick={() => void showMore(group)}>
                  {state?.busy ? t('Loading…') : t('Show more')}
                </button>
              </p>
            )}
          </section>
        );
      })}
    </>
  );
}
