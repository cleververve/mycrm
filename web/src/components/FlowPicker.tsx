import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api } from '../api';
import { useAsync } from '../hooks';
import { FLOWMAN_PATH, type FlowDraft } from '../lib/flows';
import { t } from '../lib/i18n';
import { LoadError } from './LoadError';
import { RadioOptions } from './RadioOptions';

interface Props {
  chosen: FlowDraft['chosen'];
  /** Id сообщения об ошибке. */
  describedBy?: string;
  onChoose: (flow: NonNullable<FlowDraft['chosen']>) => void;
}

/** Флоу из списка Flowman, встроенного или подключённого. Список не пришёл — прежний выбор остаётся, и сохранить подписку можно. */
export function FlowPicker({ chosen, describedBy, onChoose }: Props) {
  const { data, error, loading, reload } = useAsync((signal) => api.flowmanFlows(signal), [], { keep: true });
  const flows = data?.flows;
  const [query, setQuery] = useState('');
  const text = query.trim().toLocaleLowerCase();
  const found = (flows ?? []).filter((flow) => flow.name.toLocaleLowerCase().includes(text));
  /** Выбран флоу одного Flowman, а список — другого: номера в них свои. */
  const isElsewhere = chosen !== null && data !== null && data.is_own !== chosen.is_own;
  const listed = isElsewhere ? undefined : flows?.find((flow) => flow.id === chosen?.id);
  /** Под тем же номером — другое название: переименовали или подключили другой Flowman. */
  const isRenamed = chosen !== null && listed !== undefined && listed.name.trim() !== chosen.name;

  return (
    <>
      {chosen && <p className="hint">{t('Chosen flow: {name}', { name: chosen.name })}</p>}
      <div role="status">
        {isElsewhere && (
          <p className="hint warning">
            {chosen.is_own
              ? t('This flow is one of this CRM, and its own flows do not work now. The list below is of the connected Flowman.')
              : t('This flow is in the connected Flowman. The list below is of the flows of this CRM.')}
          </p>
        )}
        {chosen && flows && !listed && !isElsewhere && (
          <p className="hint warning">
            {t('This flow is no longer in the list of Flowman: it is switched off, deleted, or records no longer start it. It stays chosen until you choose another one.')}
          </p>
        )}
        {isRenamed && (
          <p className="hint warning">
            {t('In Flowman the flow with this number is now called “{name}”. Make sure it is the same flow and choose it again, or choose another one.', { name: listed.name })}
          </p>
        )}
      </div>
      {error && (
        <>
          <LoadError error={error} loading={loading} onRetry={reload} />{' '}
          <Link to={FLOWMAN_PATH}>{t('Flowman connection')}</Link>
        </>
      )}
      {!flows && loading && !error && <p className="hint">{t('Loading…')}</p>}
      {flows?.length === 0 && <p className="hint">{t('Flowman has no flows for records yet. How to make one is below.')}</p>}
      {flows && flows.length > 0 && (
        <>
          <input
            type="search"
            aria-label={t('Find a flow by name')}
            placeholder={t('Search…')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            // Enter в поиске форму не отправляет.
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
          />
          <p className="hint" role="status">
            {text !== '' && (found.length === 0 ? t('No flow has this name.') : t('{count, plural, one {# flow found} other {# flows found}}', { count: found.length }))}
          </p>
          <div className="flow-choices" hidden={found.length === 0}>
            <RadioOptions
              label={t('Flows of Flowman')}
              options={found.map((flow) => ({ value: flow.id, label: flow.name, hint: flow.description }))}
              value={isRenamed || isElsewhere ? null : (chosen?.id ?? null)}
              describedBy={describedBy}
              onChange={(id) => onChoose({ id, name: flows.find((flow) => flow.id === id)!.name.trim(), is_own: data!.is_own })}
            />
          </div>
        </>
      )}
    </>
  );
}
