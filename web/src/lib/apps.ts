// Приложения (MC-52, docs/apps.md): из чего собрано меню. Без React.

import type { AppInfo, AppTab, CurrentUser, ObjectInfo } from '../api';
import { menuObjects } from './access';
import { CURRENCIES_PATH } from './currencies';
import { FLOWMAN_PATH, FLOWS_PATH } from './flows';
import { FORECAST_PATH, SALES_PLANS_PATH } from './forecast';
import { t } from './i18n';
import { INVOICE_OBJECT, OVERDUE_PATH, UNSENT_PATH } from './invoices';
import { LABELS_PATH, LANGUAGES_PATH } from './translations';

export const APPS_PATH = '/apps';
export const HOME_PATH = '/';

/** Пункт меню. */
export interface MenuItem {
  key: string;
  label: string;
  path: string;
}

interface AppPage {
  name: string;
  label: string;
  path: string;
  open: (me: CurrentUser | null, objects: ObjectInfo[]) => boolean;
}

const everyone = () => true;
const admin = (me: CurrentUser | null) => me?.is_admin === true;
const accounting = (me: CurrentUser | null) => me?.exports_accounting === true;
const pricing = (me: CurrentUser | null) => me?.manages_pricing === true;

/** Страницы, которые бывают вкладками: те же имена знает сервер (`server/src/apps.rs`). Порядок — как в полном списке. */
export const APP_PAGES: AppPage[] = [
  { name: 'home', label: t('Home'), path: HOME_PATH, open: everyone },
  { name: 'forecast', label: t('Forecast'), path: FORECAST_PATH, open: (_, objects) => objects.some((o) => o.name === 'opportunity') },
  { name: 'dashboards', label: t('Dashboards'), path: '/dashboards', open: everyone },
  { name: 'reports', label: t('Reports'), path: '/reports', open: everyone },
  { name: 'price_rules', label: t('Price Rules'), path: '/price-rules', open: pricing },
  { name: 'price_procedures', label: t('Price Procedures'), path: '/price-procedures', open: pricing },
  { name: 'unsent', label: t('Ready to send'), path: UNSENT_PATH, open: (_, objects) => objects.some((o) => o.name === INVOICE_OBJECT) },
  { name: 'overdue', label: t('Overdue'), path: OVERDUE_PATH, open: (_, objects) => objects.some((o) => o.name === INVOICE_OBJECT) },
  { name: 'accounting_export', label: t('Accounting Export'), path: '/accounting-export', open: accounting },
  { name: 'config_rules', label: t('Configuration Rules'), path: '/config-rules', open: admin },
  { name: 'quote_templates', label: t('Document Templates'), path: '/quote-templates', open: admin },
  { name: 'billing_settings', label: t('Billing Settings'), path: '/billing-settings', open: admin },
  { name: 'currencies', label: t('Currencies'), path: CURRENCIES_PATH, open: admin },
  { name: 'languages', label: t('Languages'), path: LANGUAGES_PATH, open: admin },
  { name: 'custom_labels', label: t('Custom labels'), path: LABELS_PATH, open: admin },
  { name: 'flows', label: t('Flows'), path: FLOWS_PATH, open: (me) => admin(me) && me?.flows != null },
  { name: 'flowman', label: t('Flowman connection'), path: FLOWMAN_PATH, open: admin },
  { name: 'sales_plans', label: t('Sales Plans'), path: SALES_PLANS_PATH, open: admin },
  { name: 'object_manager', label: t('Object Manager'), path: '/setup', open: admin },
  { name: 'apps', label: t('Apps'), path: APPS_PATH, open: admin },
];

export const tabKey = (tab: AppTab) => `${tab.type}:${tab.name}`;

/** Пункты меню приложения: то, что пользователю открыто. */
export function appMenu(app: AppInfo, objects: ObjectInfo[], me: CurrentUser | null): MenuItem[] {
  const shown = menuObjects(objects, me);
  return app.tabs.flatMap((tab) => {
    if (tab.type === 'object') {
      const object = shown.find((o) => o.name === tab.name);
      return object ? [{ key: tabKey(tab), label: object.label, path: `/o/${object.name}` }] : [];
    }
    const page = APP_PAGES.find((p) => p.name === tab.name);
    return page?.open(me, objects) ? [{ key: tabKey(tab), label: page.label, path: page.path }] : [];
  });
}

/** Полный список: Home, все объекты, остальные страницы. */
export function fullMenu(objects: ObjectInfo[], me: CurrentUser | null): MenuItem[] {
  const [home, ...pages] = APP_PAGES;
  const tab = (name: string): AppTab => ({ type: 'page', name });
  const tabs: AppTab[] = [
    tab(home!.name),
    ...menuObjects(objects, me).map((o): AppTab => ({ type: 'object', name: o.name })),
    ...pages.map((p) => tab(p.name)),
  ];
  return appMenu({ id: '', label: '', tabs }, objects, me);
}

/** Ведёт ли пункт со страницы CRM: туда переходят обычной ссылкой, а не маршрутом. */
export const isOutside = (item: MenuItem): boolean => item.path === FLOWS_PATH;

/** Выбор полного списка вместо приложения. */
export const ALL_ITEMS = 'all';

const storageKey = (user: string) => `mycrm.app.${user}`;

/** Что выбрали последним: в этой вкладке браузера, а в новой — где угодно. Хранилище бывает закрыто. */
export function rememberedApp(user: string): string | null {
  try {
    return sessionStorage.getItem(storageKey(user)) ?? localStorage.getItem(storageKey(user));
  } catch {
    return null;
  }
}

/** `anew` — выбрали сейчас, а не вернулись к прежнему: с этого начнёт новая вкладка браузера. */
export function rememberApp(user: string, id: string, anew: boolean): void {
  try {
    sessionStorage.setItem(storageKey(user), id);
    if (anew) localStorage.setItem(storageKey(user), id);
  } catch {
    // Не запомнится — откроется первое приложение.
  }
}
