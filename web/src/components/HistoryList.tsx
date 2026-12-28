import { useEffect, useRef, useState } from 'react';

import { api, type HistoryBlock, type NameMap, type ObjectDescribe, type RecordData } from '../api';
import { useAsync } from '../hooks';
import { formatDateTime, formatValue } from '../lib/fields';
import {
  firstHistory,
  hasMoreHistory,
  historyField,
  historyIds,
  historyTitle,
  plainValue,
  withMoreHistory,
  type ShownHistory,
} from '../lib/history';
import { t } from '../lib/i18n';
import { ErrorBanner } from './ErrorBanner';
import { FieldValue } from './FieldValue';

interface Props {
  /** Блок History страницы, который виден у этой записи (`shownPage`). */
  block: HistoryBlock;
  describe: ObjectDescribe;
  record: RecordData;
  /** Валюта записи: по ней — знаки сумм. */
  currency: unknown;
}

interface Loaded {
  shown: ShownHistory;
  names: NameMap;
}

/**
 * Связанный список History карточки: кто, когда и что поменял в записи, новые
 * события сверху. «Show more» догружает следующие `rows` строк.
 */
export function HistoryList({ block, describe, record, currency }: Props) {
  const object = describe.name;
  const loaded = useAsync<Loaded>(
    async (signal) => {
      const page = await api.recordHistory(object, record.id, { offset: 0, limit: block.rows }, signal);
      const names = await api.names(historyIds(page.rows, describe.fields), signal);
      return { shown: firstHistory(page), names };
    },
    // Сохранённая запись приходит новым объектом: история перечитывается с её правками.
    [object, record, block.rows, describe.fields],
  );
  const [more, setMore] = useState<{ busy: boolean; error: Error | null }>({ busy: false, error: null });
  // Догрузка, начатая для прежней записи, в новую историю не попадает.
  const pending = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
      setMore({ busy: false, error: null });
    },
    [object, record, block.rows, describe.fields],
  );

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data) return null;
  const { shown, names } = loaded.data;
  const { setData } = loaded;

  const showMore = async () => {
    const controller = new AbortController();
    pending.current?.abort();
    pending.current = controller;
    setMore({ busy: true, error: null });
    try {
      const page = await api.recordHistory(object, record.id, { offset: shown.next, limit: block.rows }, controller.signal);
      const extra = await api.names(historyIds(page.rows, describe.fields), controller.signal);
      if (controller.signal.aborted) return;
      setData({ shown: withMoreHistory(shown, page), names: { ...names, ...extra } });
      setMore({ busy: false, error: null });
    } catch (e) {
      if (controller.signal.aborted) return;
      setMore({ busy: false, error: e instanceof Error ? e : new Error(String(e)) });
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  };

  const value = (meta: ReturnType<typeof historyField>['meta'], raw: unknown) => {
    if (!meta) return plainValue(raw);
    // Сумма — без кода: валюта известна сегодняшняя, а в день правки она могла быть другой.
    return meta.money ? formatValue(meta, raw, undefined, currency) : <FieldValue field={meta} value={raw} names={names} />;
  };

  return (
    <section className="card related-list" data-history>
      <div className="related-header">
        <h2>
          {historyTitle(block)} ({shown.total})
        </h2>
      </div>
      {shown.rows.length === 0 ? (
        <p className="hint">{t('No history yet.')}</p>
      ) : (
        <table className="plain">
          <thead>
            <tr>
              <th>{t('Date')}</th>
              <th>{t('Field')}</th>
              <th>{t('User')}</th>
              <th>{t('Original value')}</th>
              <th>{t('New value')}</th>
            </tr>
          </thead>
          <tbody>
            {shown.rows.map((row) => {
              const field = historyField(row, describe.fields);
              return (
                <tr key={row.id} data-history-event={row.event}>
                  <td>{formatDateTime(row.date)}</td>
                  <td>{field.label}</td>
                  <td>{row.by?.name ?? ''}</td>
                  <td>{row.event === 'changed' && value(field.meta, row.old)}</td>
                  <td>{row.event === 'changed' && value(field.meta, row.new)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <ErrorBanner error={more.error} />
      {hasMoreHistory(shown) && (
        <p className="hint">
          {t('Showing {shown} of {total}.', { shown: shown.rows.length, total: shown.total })}{' '}
          <button type="button" className="link" disabled={more.busy || loaded.loading} onClick={() => void showMore()}>
            {more.busy ? t('Loading…') : t('Show more')}
          </button>
        </p>
      )}
    </section>
  );
}
