import { Suspense, lazy, type ComponentType } from 'react';

import { t } from '../lib/i18n';

/**
 * Вместо части, которая не загрузилась: после выпуска новой версии прежних файлов на сервере нет (docs/https.md). Сама страница не
 * перезагружается: рядом может быть несохранённое, и о нём браузер спросит.
 */
function NotLoaded() {
  return (
    <div className="page">
      <div className="error-banner" role="alert">
        <p>{t('This part of the CRM did not load: a new version was released, or the connection was lost.')}</p>
        <button type="button" className="button" onClick={() => window.location.reload()}>
          {t('Reload the page')}
        </button>
      </div>
    </div>
  );
}

/** Компонент `name` из модуля, который грузится, когда его впервые показывают. */
export function onDemand<K extends string, P extends object>(load: () => Promise<Record<K, ComponentType<P>>>, name: K): ComponentType<P> {
  const Part = lazy(() =>
    load().then(
      (module) => ({ default: module[name] }),
      (error: unknown) => {
        console.error(error);
        return { default: NotLoaded as ComponentType<P> };
      },
    ),
  ) as unknown as ComponentType<P>;
  return (props) => (
    <Suspense fallback={<p className="empty">{t('Loading…')}</p>}>
      <Part {...props} />
    </Suspense>
  );
}
