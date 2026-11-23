import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { LoadingState } from './components/QueryState';
import { Shell } from './components/Shell';
import { LoginPage } from './pages/LoginPage';
import { useAdminSession } from './state/adminSession';

// Each page loads on first visit, so the sign-in screen and the first page do
// not wait for the charting and map code the other pages use.
const page = <K extends string>(load: () => Promise<Record<K, React.ComponentType>>, name: K) =>
  lazy(async () => ({ default: (await load())[name] }));

const DashboardPage = page(() => import('./pages/DashboardPage'), 'DashboardPage');
const DeliveriesPage = page(() => import('./pages/DeliveriesPage'), 'DeliveriesPage');
const DocumentsPage = page(() => import('./pages/DocumentsPage'), 'DocumentsPage');
const GeofencesPage = page(() => import('./pages/GeofencesPage'), 'GeofencesPage');
const LiveOpsPage = page(() => import('./pages/LiveOpsPage'), 'LiveOpsPage');
const PayoutsPage = page(() => import('./pages/PayoutsPage'), 'PayoutsPage');
const PricingPage = page(() => import('./pages/PricingPage'), 'PricingPage');
const RidersPage = page(() => import('./pages/RidersPage'), 'RidersPage');
const RiskPage = page(() => import('./pages/RiskPage'), 'RiskPage');
const SupportPage = page(() => import('./pages/SupportPage'), 'SupportPage');
const UsersPage = page(() => import('./pages/UsersPage'), 'UsersPage');

export function App() {
  const user = useAdminSession((state) => state.user);

  if (!user) return <LoginPage />;

  return (
    <Shell>
      <Suspense
        fallback={
          <section className="page">
            <LoadingState label="Opening page…" />
          </section>
        }
      >
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/live" element={<LiveOpsPage />} />
          <Route path="/deliveries" element={<DeliveriesPage />} />
          <Route path="/riders" element={<RidersPage />} />
          <Route path="/users" element={<UsersPage />} />
          <Route path="/documents" element={<DocumentsPage />} />
          <Route path="/payouts" element={<PayoutsPage />} />
          <Route path="/pricing" element={<PricingPage />} />
          <Route path="/support" element={<SupportPage />} />
          <Route path="/safety" element={<RiskPage />} />
          <Route path="/zones" element={<GeofencesPage />} />
          {/* Old addresses keep working for bookmarks. */}
          <Route path="/risk" element={<Navigate to="/safety" replace />} />
          <Route path="/geofences" element={<Navigate to="/zones" replace />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </Shell>
  );
}
