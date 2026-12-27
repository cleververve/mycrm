import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { api, type ObjectDescribe, type RecordData } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { LoadError } from '../components/LoadError';
import { LookupInput } from '../components/LookupInput';
import { useAsync } from '../hooks';
import { rich, t } from '../lib/i18n';
import {
  LEAD_OBJECT,
  convertRequest,
  convertRights,
  convertedStatusOptions,
  initialConvertForm,
  isConvertedLead,
  staysOnLead,
  validateConvert,
  type ConvertForm,
} from '../lib/leads';

/** Конвертация лида в Account, Contact и Opportunity (маршрут `/o/lead/:id/convert`). */
export function ConvertLead() {
  const { id = '' } = useParams();
  const loaded = useAsync(
    async (signal) => ({
      lead: await api.getRecord(LEAD_OBJECT, id, signal),
      describe: await api.describe(LEAD_OBJECT, signal),
    }),
    [id],
  );
  const back = `/o/${LEAD_OBJECT}/${id}`;

  if (loaded.error) {
    return (
      <div className="page">
        <ErrorBanner error={loaded.error} />
        <Link to={`/o/${LEAD_OBJECT}`}>{t('Back to list')}</Link>
      </div>
    );
  }
  if (!loaded.data) return <p className="empty">{t('Loading…')}</p>;
  const { lead, describe } = loaded.data;
  if (isConvertedLead(LEAD_OBJECT, lead)) {
    return (
      <p className="empty">
        {t('This lead is already converted.')} <Link to={back}>{t('Back to {name}', { name: lead.name })}</Link>
      </p>
    );
  }
  if (lead._access?.edit !== true) {
    return (
      <p className="empty">
        {t('You cannot change this lead, so you cannot convert it.')} <Link to={back}>{t('Back to {name}', { name: lead.name })}</Link>
      </p>
    );
  }
  return <ConvertForm key={lead.id} lead={lead} describe={describe} back={back} />;
}

function ConvertForm({ lead, describe, back }: { lead: RecordData; describe: ObjectDescribe; back: string }) {
  const navigate = useNavigate();
  const { objects, me } = useObjects();
  const can = convertRights(objects);
  const [form, setForm] = useState<ConvertForm>(() => initialConvertForm(lead, describe, can));
  // Названия выбранных записей — для показа в поле выбора.
  const [names, setNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: string | null; message: string } | null>(null);
  const statuses = convertedStatusOptions(describe);
  const conversion = useAsync((signal) => api.leadConversion(lead.id, signal), [lead.id]);
  const stays = conversion.data ? staysOnLead(conversion.data, form).map((name) => describe.fields.find((f) => f.name === name)?.label ?? name) : [];
  const company = typeof lead.company === 'string' ? lead.company : '';

  const patch = (change: Partial<ConvertForm>) => {
    setForm((current) => ({ ...current, ...change }));
    setError(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const invalid = validateConvert(form);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.convertLead(lead.id, convertRequest(form));
      // Карточка лида теперь показывает, чем он стал.
      navigate(back);
    } catch (e) {
      setError({ field: null, message: e instanceof Error ? e.message : String(e) });
      setBusy(false);
    }
  };

  const choice = (
    kind: 'account' | 'contact',
    mode: 'new' | 'existing',
    idValue: string,
    newLabel: string,
    setMode: (mode: 'new' | 'existing') => void,
    setId: (id: string) => void,
  ) => (
    <fieldset className="field choices">
      <legend>{kind === 'account' ? t('Account') : t('Contact')}</legend>
      <label className="choice">
        <input
          type="radio"
          id={`convert-${kind}-new`}
          name={`convert-${kind}`}
          checked={mode === 'new'}
          disabled={!can[kind]}
          onChange={() => setMode('new')}
        />
        {can[kind] ? t('Create new: {name}', { name: newLabel }) : t('Create new — your roles do not allow it')}
      </label>
      <label className="choice">
        <input
          type="radio"
          id={`convert-${kind}-existing`}
          name={`convert-${kind}`}
          checked={mode === 'existing'}
          onChange={() => setMode('existing')}
        />
        {kind === 'account' ? t('Use an existing account') : t('Use an existing contact')}
      </label>
      {mode === 'existing' && (
        <LookupInput
          id={`convert-${kind}`}
          object={kind}
          value={idValue}
          displayName={names[idValue]}
          fieldLabel={kind === 'account' ? t('Account') : t('Contact')}
          invalid={error?.field === kind}
          onChange={(value, name) => {
            setId(value);
            if (value !== '') setNames((current) => ({ ...current, [value]: name }));
          }}
        />
      )}
      {error?.field === kind && <div className="field-error">{error.message}</div>}
    </fieldset>
  );

  return (
    <div className="page narrow">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={back}>
            {lead.name}
          </Link>
          <h1>{t('Convert lead')}</h1>
        </div>
      </header>
      <form className="card" onSubmit={submit} noValidate>
        {error && error.field === null && <ErrorBanner error={error.message} />}
        {choice(
          'account',
          form.accountMode,
          form.accountId,
          company,
          (accountMode) => patch({ accountMode }),
          (accountId) => patch({ accountId }),
        )}
        {choice(
          'contact',
          form.contactMode,
          form.contactId,
          lead.name,
          (contactMode) => patch({ contactMode }),
          (contactId) => patch({ contactId }),
        )}
        {form.contactMode === 'existing' && (
          <p className="hint">{t('The contact has to belong to the account the lead is converted into.')}</p>
        )}
        <fieldset className="field choices">
          <legend>{t('Opportunity')}</legend>
          <label className="choice">
            <input
              type="checkbox"
              id="convert-opportunity"
              checked={form.createOpportunity}
              disabled={!can.opportunity}
              onChange={(e) => patch({ createOpportunity: e.target.checked })}
            />
            {can.opportunity ? t('Create an opportunity') : t('Create an opportunity — your roles do not allow it')}
          </label>
          {form.createOpportunity && (
            <input
              id="convert-opportunity-name"
              aria-label={t('Opportunity name')}
              value={form.opportunityName}
              placeholder={`${company}-`}
              onChange={(e) => patch({ opportunityName: e.target.value })}
            />
          )}
        </fieldset>
        <div className="field">
          <label htmlFor="convert-status">{t('Converted status')}</label>
          <select
            id="convert-status"
            value={form.status}
            aria-invalid={error?.field === 'status' || undefined}
            onChange={(e) => patch({ status: e.target.value })}
          >
            {form.status === '' && <option value="">{t('— Select —')}</option>}
            {statuses.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
          {error?.field === 'status' && <div className="field-error">{error.message}</div>}
        </div>
        <p className="hint">
          {t('New records get the lead’s owner. Existing records are left as they are. A converted lead stays in the system but can no longer be edited.')}
        </p>
        <LoadError error={conversion.error} loading={conversion.loading} onRetry={conversion.reload} stale={false} />
        {stays.length > 0 && (
          <div className="hint" role="note">
            {rich('<b>Stays only on the lead:</b> {fields}.', { fields: stays.join(', '), b: (inside) => <strong>{inside}</strong> })}
            {me?.is_admin && ` ${t('To carry a field over, the new record needs a field with the same API name and type.')}`}
          </div>
        )}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            {busy ? t('Converting…') : t('Convert')}
          </button>
          <Link className="button" to={back}>
            {t('Cancel')}
          </Link>
        </div>
      </form>
    </div>
  );
}
