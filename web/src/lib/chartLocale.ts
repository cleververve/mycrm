// Язык графиков (@cleververve/charts): локаль чисел и дат, тексты для скринридера и направление (docs/translations.md).
import { enUS, ruRU, type ChartsLocaleText } from '@cleververve/charts';

import { language, locale, t } from './i18n';

/** Свойства, общие всем графикам, и `Gauge`. */
export function chartPlace(): { locale?: string; style?: { direction: 'ltr' } } {
  const shown = locale() ?? (language().code === 'ru' ? ruRU.locale : undefined);
  return {
    ...(shown === undefined ? {} : { locale: shown }),
    // Письма справа налево графики не знают: унаследованное направление перевернуло бы якоря подписей в SVG.
    ...(language().direction === 'rtl' ? { style: { direction: 'ltr' as const } } : {}),
  };
}

/** То же с текстами; `Gauge` их не принимает. */
export function chartLocale(): ReturnType<typeof chartPlace> & { localeText: ChartsLocaleText } {
  return { ...chartPlace(), localeText: language().code === 'ru' ? ruRU.localeText : translatedText() };
}

function translatedText(): ChartsLocaleText {
  const value = (given: string | null) => given ?? t('no value');
  return {
    ...enUS.localeText,
    noData: t('No data to display'),
    loading: t('Loading data…'),
    emptyCategory: t('(empty)'),
    chartLabel: t('Chart'),
    keyboardHint: t('Use the arrow keys to move through the values'),
    itemDescription: ({ series, category, value: given }) =>
      t('{name}: {value}', { name: [series, category].filter(Boolean).join(', '), value: value(given) }),
    pieItemDescription: ({ label, value: given, share }) => t('{label}: {value} ({share})', { label, value: value(given), share }),
    funnelItemDescription: ({ label, value: given, share }) =>
      share === null
        ? t('{name}: {value}', { name: label, value: value(given) })
        : t('{label}: {value}, {share} of the first stage', { label, value: value(given), share }),
    toggleSeries: (label) => t('Show {label}', { label }),
  };
}
