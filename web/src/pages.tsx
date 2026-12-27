// Страницы приложения. Загружаются после словаря (`main.tsx`): их константы уже на языке пользователя.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Navigate, Route, RouterProvider, createBrowserRouter, createRoutesFromElements } from 'react-router-dom';

import { AdminOnly, App, PricingOnly } from './App';
import { onDemand } from './components/onDemand';
import { t } from './lib/i18n';
import { RecordPage } from './pages/RecordPage';

/** Непойманная ошибка отрисовки: страница вместо пустого экрана и технического текста роутера. */
function RouteError() {
  return (
    <div className="page">
      <h1>{t('Something went wrong')}</h1>
      <p>
        <a href="/">{t('Go to the home page')}</a>
      </p>
    </div>
  );
}

// Сразу грузится только карточка записи: у остальных страниц таблица, графики, редактор кода или страницы редкие.
const loadHome = () => import('./pages/HomePage');
const loadList = () => import('./pages/RecordList');
const HomePage = onDemand(loadHome, 'HomePage');
const RecordList = onDemand(loadList, 'RecordList');
const AppPage = onDemand(() => import('./pages/AppPage'), 'AppPage');
const Apps = onDemand(() => import('./pages/Apps'), 'Apps');
const ActionPlanTemplatePage = onDemand(() => import('./pages/ActionPlanTemplatePage'), 'ActionPlanTemplatePage');
const AccountingExportPage = onDemand(() => import('./pages/AccountingExportPage'), 'AccountingExportPage');
const ApprovalProcessPage = onDemand(() => import('./pages/ApprovalProcessPage'), 'ApprovalProcessPage');
const Approvals = onDemand(() => import('./pages/Approvals'), 'Approvals');
const MySettings = onDemand(() => import('./pages/MySettings'), 'MySettings');
const ConvertLead = onDemand(() => import('./pages/ConvertLead'), 'ConvertLead');
const CustomLabelsPage = onDemand(() => import('./pages/CustomLabelsPage'), 'CustomLabelsPage');
const DashboardPage = onDemand(() => import('./pages/DashboardPage'), 'DashboardPage');
const Dashboards = onDemand(() => import('./pages/Dashboards'), 'Dashboards');
const FieldPage = onDemand(() => import('./pages/FieldPage'), 'FieldPage');
const FlowPage = onDemand(() => import('./pages/FlowPage'), 'FlowPage');
const FlowmanPage = onDemand(() => import('./pages/FlowmanPage'), 'FlowmanPage');
const ForecastPage = onDemand(() => import('./pages/ForecastPage'), 'ForecastPage');
const HomeSetup = onDemand(() => import('./pages/HomeSetup'), 'HomeSetup');
const ImportPage = onDemand(() => import('./pages/ImportPage'), 'ImportPage');
const LanguagesPage = onDemand(() => import('./pages/LanguagesPage'), 'LanguagesPage');
const LayoutPage = onDemand(() => import('./pages/LayoutPage'), 'LayoutPage');
const NewFieldPage = onDemand(() => import('./pages/NewFieldPage'), 'NewFieldPage');
const AccountSubscriptions = onDemand(() => import('./pages/AccountSubscriptions'), 'AccountSubscriptions');
const PriceProcedurePage = onDemand(() => import('./pages/PriceProcedurePage'), 'PriceProcedurePage');
const PriceProcedures = onDemand(() => import('./pages/PriceProcedures'), 'PriceProcedures');
const BillingSettingsPage = onDemand(() => import('./pages/BillingSettingsPage'), 'BillingSettingsPage');
const CurrenciesPage = onDemand(() => import('./pages/CurrenciesPage'), 'CurrenciesPage');
const ConfigRulePage = onDemand(() => import('./pages/ConfigRulePage'), 'ConfigRulePage');
const ConfigRules = onDemand(() => import('./pages/ConfigRules'), 'ConfigRules');
const PriceRulePage = onDemand(() => import('./pages/PriceRulePage'), 'PriceRulePage');
const PriceRules = onDemand(() => import('./pages/PriceRules'), 'PriceRules');
const QuoteTemplatePage = onDemand(() => import('./pages/QuoteTemplatePage'), 'QuoteTemplatePage');
const QuoteTemplates = onDemand(() => import('./pages/QuoteTemplates'), 'QuoteTemplates');
const QuoteLines = onDemand(() => import('./pages/QuoteLines'), 'QuoteLines');
const RecycleBin = onDemand(() => import('./pages/RecycleBin'), 'RecycleBin');
const OverduePage = onDemand(() => import('./pages/OverduePage'), 'OverduePage');
const ReminderPage = onDemand(() => import('./pages/ReminderPage'), 'ReminderPage');
const ReportPage = onDemand(() => import('./pages/ReportPage'), 'ReportPage');
const Reports = onDemand(() => import('./pages/Reports'), 'Reports');
const RulePage = onDemand(() => import('./pages/RulePage'), 'RulePage');
const SearchPage = onDemand(() => import('./pages/SearchPage'), 'SearchPage');
const TranslationsPage = onDemand(() => import('./pages/TranslationsPage'), 'TranslationsPage');
const TimelinePage = onDemand(() => import('./pages/TimelinePage'), 'TimelinePage');
const SalesPlansPage = onDemand(() => import('./pages/SalesPlansPage'), 'SalesPlansPage');
const Setup = onDemand(() => import('./pages/Setup'), 'Setup');
const SetupObject = onDemand(() => import('./pages/SetupObject'), 'SetupObject');
const SetUserPassword = onDemand(() => import('./pages/SetUserPassword'), 'SetUserPassword');
const UnsentPage = onDemand(() => import('./pages/UnsentPage'), 'UnsentPage');
const TriggerPage = onDemand(() => import('./pages/TriggerPage'), 'default');

// Роутер с данными: только он умеет `useBlocker` — список с несохранёнными правками в ячейках
// спрашивает, уходить ли с него (docs/inline-edit.md).
const router = createBrowserRouter(
  createRoutesFromElements(
    <Route element={<App />} errorElement={<RouteError />}>
      <Route index element={<HomePage />} />
      <Route path="o/:object" element={<RecordList />} />
      <Route path="o/:object/new" element={<RecordPage />} />
      <Route path="o/:object/import" element={<ImportPage />} />
      <Route path="o/:object/:id" element={<RecordPage />} />
      <Route path="o/:object/:id/timeline" element={<TimelinePage />} />
      <Route path="o/lead/:id/convert" element={<ConvertLead />} />
      <Route path="o/quote/:id/lines" element={<QuoteLines />} />
      <Route path="o/account/:id/subscriptions" element={<AccountSubscriptions />} />
      <Route element={<PricingOnly />}>
        <Route path="price-rules" element={<PriceRules />} />
        <Route path="price-rules/:id" element={<PriceRulePage />} />
        <Route path="price-procedures" element={<PriceProcedures />} />
        <Route path="price-procedures/:id" element={<PriceProcedurePage />} />
      </Route>
      <Route path="unsent" element={<UnsentPage />} />
      <Route path="overdue" element={<OverduePage />} />
      <Route path="overdue/:id" element={<ReminderPage />} />
      <Route path="accounting-export" element={<AccountingExportPage />} />
      <Route element={<AdminOnly />}>
        <Route path="setup" element={<Setup />} />
        <Route path="sales-plans" element={<SalesPlansPage />} />
        <Route path="home/setup" element={<HomeSetup />} />
        <Route path="apps" element={<Apps />} />
        <Route path="apps/:id" element={<AppPage />} />
        <Route path="config-rules" element={<ConfigRules />} />
        <Route path="billing-settings" element={<BillingSettingsPage />} />
        <Route path="currencies" element={<CurrenciesPage />} />
        <Route path="flowman-connection" element={<FlowmanPage />} />
        <Route path="languages" element={<LanguagesPage />} />
        <Route path="languages/:code" element={<TranslationsPage />} />
        <Route path="custom-labels" element={<CustomLabelsPage />} />
        <Route path="quote-templates" element={<QuoteTemplates />} />
        <Route path="quote-templates/:id" element={<QuoteTemplatePage />} />
        <Route path="config-rules/:id" element={<ConfigRulePage />} />
        <Route path="setup/:object" element={<SetupObject />} />
        <Route path="setup/:object/form" element={<LayoutPage />} />
        <Route path="setup/:object/triggers/:id" element={<TriggerPage />} />
        <Route path="setup/:object/rules/:id" element={<RulePage />} />
        <Route path="setup/:object/approvals/:id" element={<ApprovalProcessPage />} />
        <Route path="setup/:object/action-plans/:id" element={<ActionPlanTemplatePage />} />
        <Route path="setup/:object/flows/:id" element={<FlowPage />} />
        <Route path="setup/:object/new-field" element={<NewFieldPage />} />
        <Route path="setup/:object/fields/:field" element={<FieldPage />} />
        <Route path="o/app_user/:id/password" element={<SetUserPassword />} />
      </Route>
      <Route path="search" element={<SearchPage />} />
      <Route path="forecast" element={<ForecastPage />} />
      <Route path="dashboards" element={<Dashboards />} />
      <Route path="dashboards/:id" element={<DashboardPage />} />
      <Route path="reports" element={<Reports />} />
      <Route path="reports/:id" element={<ReportPage />} />
      <Route path="approvals" element={<Approvals />} />
      <Route path="recycle-bin" element={<RecycleBin />} />
      <Route path="my-settings" element={<MySettings />} />
      <Route path="password" element={<Navigate to="/my-settings" replace />} />
      <Route path="*" element={<p className="empty">{t('Page not found.')}</p>} />
    </Route>
  ),
);

export function show(root: HTMLElement): void {
  createRoot(root).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
  );
  // Домашняя и список нужны всем: они догружаются, пока сервер называет пользователя и меню. Не вышло — скажет сама страница.
  for (const load of [loadHome, loadList]) void load().catch(() => {});
}
