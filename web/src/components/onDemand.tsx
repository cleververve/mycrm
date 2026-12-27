import { useEffect, useState, type ComponentType } from 'react';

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

/**
 * Компонент `name` из модуля, который грузится, когда его впервые показывают. Не `lazy`: свою заглушку React держит не меньше 300 мс,
 * а неудачу помнит до перезагрузки вкладки — здесь страница, открытая снова, загружается снова.
 */
export function onDemand<K extends string, P extends object>(load: () => Promise<Record<K, ComponentType<P>>>, name: K): ComponentType<P> {
  let loaded: ComponentType<P> | null = null;
  return function OnDemand(props) {
    const [Part, setPart] = useState<ComponentType<P> | null>(() => loaded);
    useEffect(() => {
      if (loaded) return;
      let open = true;
      load().then(
        (module) => {
          loaded = module[name];
          if (open) setPart(() => module[name]);
        },
        (error: unknown) => {
          console.error(error);
          if (open) setPart(() => NotLoaded);
        },
      );
      return () => {
        open = false;
      };
    }, []);
    return Part ? <Part {...props} /> : <p className="empty">{t('Loading…')}</p>;
  };
}
