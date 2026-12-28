import { Link, useLocation } from 'react-router-dom';

import { api, ApiError, type ObjectDescribe, type RecordData, type RelatedListItem } from '../api';
import { useObjects } from '../App';
import { useAsync } from '../hooks';
import { columnCurrency, currencyFields, currencyLink, currencyPath } from '../lib/currencies';
import { lookupIds } from '../lib/fields';
import { relatedListUrl } from '../lib/filters';
import { t } from '../lib/i18n';
import { listColumns, listKey, listTitle, usableSort } from '../lib/relatedLists';
import { ErrorBanner } from './ErrorBanner';
import { FieldValue } from './FieldValue';

/** Кому и у какого объекта валюта документа закрыта ролью: второй раз её не спрашивают. */
const refused = new Set<string>();

interface Props {
  /** Список страницы, который виден у этой записи (`shownPage`). */
  item: RelatedListItem;
  describe: ObjectDescribe;
  record: RecordData;
  /** Валюта записи: у строк документа она та же. */
  currency: unknown;
  /** Меняется, когда карточку перечитали: в списке могло что-то появиться. */
  version?: number;
}

/** Связанный список карточки: записи другого объекта, которые ссылаются на эту. */
export function RelatedList({ item, describe, record, currency, version = 0 }: Props) {
  const parentId = record.id;
  const parentEditable = record._access?.edit === true;
  const { object, field } = item;
  const { objects, me } = useObjects();
  const { pathname, search } = useLocation();
  // Валюта строк, чей документ — не эта карточка: её присылают вместе со строками.
  const own = currencyLink(object) === field;
  const path = currencyPath(object);
  const far = !own && path?.includes('.') ? path : null;
  const loaded = useAsync(
    async (signal) => {
      const query = { filter: { conditions: [{ field, op: 'eq' as const, value: parentId }] }, limit: item.rows };
      const plain = (sort: string) => api.listRecords(object, { ...query, sort }, signal);
      const key = `${me?.id} ${object}`;
      const asks = far !== null && !refused.has(key);
      // Вместе с описанием: порядок почти всегда годен. Не годен — скажет описание, и ответ на него не нужен.
      const early = asks ? null : plain(item.sort);
      early?.catch(() => {});
      const child = await api.describe(object, signal);
      const sort = usableSort(item.sort, child, objects);
      const columns = listColumns(item, child);
      const list =
        asks && columns.some((column) => column.money)
          ? await api.listRecords(object, { ...query, sort, include: currencyFields(far) }, signal).catch(async (e: unknown) => {
              if (!(e instanceof ApiError) || e.status >= 500) throw e;
              // Валюта закрыта ролью: список нужен и без неё.
              const found = await plain(sort);
              refused.add(key);
              return found;
            })
          : await (early && sort === item.sort ? early : plain(sort));
      const names = await api.names(lookupIds(columns, list.records), signal);
      return { child, list, columns, names };
    },
    [object, field, parentId, item.rows, item.sort, item.columns?.join() ?? null, objects, version],
  );

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data) return null;
  const { child, list, columns, names } = loaded.data;
  const fieldMeta = child.fields.find((f) => f.name === field);
  const relationship = describe.child_relationships.find((r) => listKey(r) === listKey(item));
  // Ссылку, которую заполняет система, пользователь при создании не выбирает.
  // Дочернюю запись master-detail добавляет тот, кто может менять главную.
  const canAdd =
    child.permissions.create &&
    fieldMeta?.read_only === false &&
    fieldMeta.read_only_on !== 'create' &&
    (relationship?.type === 'lookup' || parentEditable);

  return (
    <section className="card related-list" data-related={`${object}.${field}`}>
      <div className="related-header">
        <h2>
          {listTitle(item, describe, child)} ({list.total})
        </h2>
        {canAdd && (
          <Link className="button" to={`/o/${object}/new?${new URLSearchParams({ [field]: parentId })}`} state={{ from: pathname + search }}>
            {t('New')}
          </Link>
        )}
      </div>
      {list.records.length === 0 ? (
        <p className="hint">{t('No records.')}</p>
      ) : (
        <table className="plain">
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.name}>{column.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {list.records.map((row) => (
              <tr key={row.id}>
                {columns.map((column) => (
                  <td key={column.name}>
                    {column.name === 'name' ? (
                      <Link to={`/o/${object}/${row.id}`}>{row.name}</Link>
                    ) : (
                      <FieldValue field={column} value={row[column.name]} names={names} currency={own ? currency : columnCurrency(child, column, row, me?.company_currency)} />
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {list.total > list.records.length && (
        <p className="hint">
          {t('Showing the first {shown} of {total}.', { shown: list.records.length, total: list.total })}{' '}
          <Link to={relatedListUrl(object, field, parentId)}>{t('View all')}</Link>
        </p>
      )}
    </section>
  );
}
