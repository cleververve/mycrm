import { Link, useParams } from 'react-router-dom';

import { api } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { Timeline } from '../components/Timeline';
import { useAsync } from '../hooks';
import { t } from '../lib/i18n';
import { pageTimelines } from '../lib/page';
import { TIMELINE_PAGE_ROWS, newTimelineBlock } from '../lib/timeline';

/** Лента записи на своей странице («View All»): собирает то же, что блок её формы. */
export function TimelinePage() {
  const { object = '', id = '' } = useParams();
  const { data, error, loading } = useAsync(
    async (signal) => {
      const [describe, layout, record] = await Promise.all([
        api.describe(object, signal),
        api.getLayout(object, signal),
        api.getRecord(object, id, signal),
      ]);
      const block = (layout && pageTimelines(layout.page)[0]) ?? newTimelineBlock();
      return { describe, record, block };
    },
    [object, id],
  );
  if (error) {
    return (
      <div className="page">
        <ErrorBanner error={error} />
        <Link to={`/o/${object}`}>{t('Back to list')}</Link>
      </div>
    );
  }
  if (!data || loading) return <p className="empty">{t('Loading…')}</p>;
  const { describe, record, block } = data;
  return (
    <div className="page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/o/${object}/${id}`}>
            {record.name}
          </Link>
          <h1>{t('All activities')}</h1>
        </div>
      </header>
      <Timeline key={id} block={block} describe={describe} record={record} whole rows={TIMELINE_PAGE_ROWS} />
    </div>
  );
}
