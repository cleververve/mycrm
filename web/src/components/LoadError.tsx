import { t } from '../lib/i18n';
import { ErrorBanner } from './ErrorBanner';

interface Props {
  error: Error | null;
  loading: boolean;
  onRetry: () => void;
  /** Под ошибкой — прежние данные: показать их лучше, чем убрать вместе с набранным. */
  stale?: boolean;
}

/** Не загрузилось: что случилось и повтор. */
export function LoadError({ error, loading, onRetry, stale = false }: Props) {
  if (!error) return null;
  return (
    <>
      <ErrorBanner error={error} />
      {stale && <p className="hint">{t('What is shown here may be out of date.')}</p>}
      <button type="button" className="button" disabled={loading} onClick={onRetry}>
        {t('Try again')}
      </button>
    </>
  );
}
