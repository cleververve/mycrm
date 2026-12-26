import { useId, useState } from 'react';
import { Link } from 'react-router-dom';

import type { TriggerMention } from '../api';
import { locale, rich, t } from '../lib/i18n';
import { ErrorBanner } from './ErrorBanner';

interface RemovalPanelProps {
  /** Подпись группы и вопрос над ней: что именно удаляется. */
  label: string;
  question: string;
  /** Имя, которое вводят в подтверждение. */
  name: string;
  /** Зависимости ещё загружаются. */
  loading: boolean;
  error: Error | null;
  /** Причины, по которым удалить нельзя; каждая — конец фразы «нельзя, потому что…». */
  blockers: string[];
  effects: string[];
  /** Триггеры, код которых стоит проверить, и объяснение над ними. */
  mentions: TriggerMention[];
  mentionHint: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** «it is a standard field» -> «It is a standard field.» */
function sentence(text: string): string {
  return `${text.charAt(0).toLocaleUpperCase(locale())}${text.slice(1)}.`;
}

/**
 * Подтверждение удаления поля или объекта: что мешает, что пропадёт вместе с
 * ним и ввод имени — удаление необратимо.
 */
export function RemovalPanel(props: RemovalPanelProps) {
  const { label, question, name, loading, error, blockers, effects, mentions, mentionHint, busy, onConfirm, onCancel } = props;
  const [typed, setTyped] = useState('');
  const inputId = useId();
  const blocked = blockers.length > 0;

  return (
    <div className="removal" role="group" aria-label={label}>
      <h3>{question}</h3>
      <ErrorBanner error={error} />
      {loading ? (
        <p className="hint">{t('Checking where it is used…')}</p>
      ) : blocked ? (
        <>
          <p>{t('It cannot be deleted yet:')}</p>
          <ul>
            {blockers.map((blocker) => (
              <li key={blocker}>{sentence(blocker)}</li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <ul>
            {effects.map((effect) => (
              <li key={effect}>{effect}</li>
            ))}
          </ul>
          {mentions.length > 0 && (
            <>
              <p>{mentionHint}</p>
              <ul>
                {mentions.map((trigger) => (
                  <li key={trigger.id}>
                    <Link to={`/setup/${trigger.object}/triggers/${trigger.id}`}>{trigger.label}</Link> (
                    {trigger.object_label})
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="field">
            <label htmlFor={inputId}>
              {rich('Type <code>{name}</code> to confirm', { name, code: (text) => <code>{text}</code> })}
            </label>
            <input id={inputId} value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
          </div>
        </>
      )}
      <div className="form-actions">
        {!loading && !blocked && (
          <button type="button" className="danger" disabled={busy || typed.trim() !== name} onClick={onConfirm}>
            {t('Delete for good')}
          </button>
        )}
        <button type="button" disabled={busy} onClick={onCancel}>
          {blocked ? t('Close') : t('Cancel')}
        </button>
      </div>
    </div>
  );
}
