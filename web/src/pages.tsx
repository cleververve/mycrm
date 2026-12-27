// Страницы приложения. Загружаются после словаря (`main.tsx`): их константы уже на языке пользователя.
import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { Navigate, Route, RouterProvider, createBrowserRouter, createRoutesFromElements } from 'react-router-dom';

import { AdminOnly, App, PricingOnly } from './App';
import { t } from './lib/i18n';
import { AppPage } from './pages/AppPage';
import { Apps } from './pages/Apps';
import { ActionPlanTemplatePage } from './pages/ActionPlanTemplatePage';
import { AccountingExportPage } from './pages/AccountingExportPage';
import { ApprovalProcessPage } from './pages/ApprovalProcessPage';
import { Approvals } from './pages/Approvals';
import { MySettings } from './pages/MySettings';
import { ConvertLead } from './pages/ConvertLead';
import { CustomLabelsPage } from './pages/CustomLabelsPage';
import { DashboardPage } from './pages/DashboardPage';
import { Dashboards } from './pages/Dashboards';
import { FieldPage } from './pages/FieldPage';
import { FlowPage } from './pages/FlowPage';
import { FlowmanPage } from './pages/FlowmanPage';
import { ForecastPage } from './pages/ForecastPage';
import { HomePage } from './pages/HomePage';
import { HomeSetup } from './pages/HomeSetup';
import { ImportPage } from './pages/ImportPage';
import { LanguagesPage } from './pages/LanguagesPage';
import { LayoutPage } from './pages/LayoutPage';
import { NewFieldPage } from './pages/NewFieldPage';
import { AccountSubscriptions } from './pages/AccountSubscriptions';
import { PriceProcedurePage } from './pages/PriceProcedurePage';
import { PriceProcedures } from './pages/PriceProcedures';
import { BillingSettingsPage } from './pages/BillingSettingsPage';
import { CurrenciesPage } from './pages/CurrenciesPage';
import { ConfigRulePage } from './pages/ConfigRulePage';
import { ConfigRules } from './pages/ConfigRules';
import { PriceRulePage } from './pages/PriceRulePage';
import { PriceRules } from './pages/PriceRules';
import { QuoteTemplatePage } from './pages/QuoteTemplatePage';
import { QuoteTemplates } from './pages/QuoteTemplates';
import { QuoteLines } from './pages/QuoteLines';
import { RecordList } from './pages/RecordList';
import { RecordPage } from './pages/RecordPage';
import { RecycleBin } from './pages/RecycleBin';
import { OverduePage } from './pages/OverduePage';
import { ReminderPage } from './pages/ReminderPage';
import { ReportPage } from './pages/ReportPage';
import { Reports } from './pages/Reports';
import { RulePage } from './pages/RulePage';
import { SearchPage } from './pages/SearchPage';
import { TranslationsPage } from './pages/TranslationsPage';
import { TimelinePage } from './pages/TimelinePage';
import { SalesPlansPage } from './pages/SalesPlansPage';
import { Setup } from './pages/Setup';
import { SetupObject } from './pages/SetupObject';
import { SetUserPassword } from './pages/SetUserPassword';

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

// Вместе с редактором кода, который нужен только здесь.
const TriggerPage = lazy(() => import('./pages/TriggerPage'));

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
        <Route path="flowman" element={<FlowmanPage />} />
        <Route path="languages" element={<LanguagesPage />} />
        <Route path="languages/:code" element={<TranslationsPage />} />
        <Route path="custom-labels" element={<CustomLabelsPage />} />
        <Route path="quote-templates" element={<QuoteTemplates />} />
        <Route path="quote-templates/:id" element={<QuoteTemplatePage />} />
        <Route path="config-rules/:id" element={<ConfigRulePage />} />
        <Route path="setup/:object" element={<SetupObject />} />
        <Route path="setup/:object/form" element={<LayoutPage />} />
        <Route
          path="setup/:object/triggers/:id"
          element={
            <Suspense fallback={<p className="empty">{t('Loading…')}</p>}>
              <TriggerPage />
            </Suspense>
          }
        />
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
}
