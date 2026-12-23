import { useRef } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import { TooltipProvider } from '@radix-ui/react-tooltip';
import { Route, Switch, Router as WouterRouter, Redirect, useLocation } from 'wouter';
import { Shell } from './components/layout/Shell';
import { AuthProvider, canAccessSection, canPerformAction, useAuth } from './context/AuthContext';
import { routes } from './routes';
import Login from './pages/Login';
import Privacy from './pages/Privacy';
import MasterAdmin from './pages/MasterAdmin';

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchIntervalInBackground: false } },
});

/** Renders a full-page loading spinner while the session is being restored. */
function LoadingScreen() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50">
      <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
    </div>
  );
}

/** Wraps protected dashboard routes — redirects to /login if not authenticated. */
function ProtectedRouter() {
  const { user, loading } = useAuth();
  const [location, setLocation] = useLocation();
  const previousAllowedLocation = useRef('/dashboard');

  if (loading) return <LoadingScreen />;

  if (!user) {
    return <Redirect to={`/login?next=${encodeURIComponent(location)}`} />;
  }

  if (
    user.billingMode === 'meta_direct' &&
    location === '/credits'
  ) {
    return <Redirect to="/dashboard" />;
  }

  const locationSegments = location.split('?')[0]!.replace(/\/+$/, '').split('/');
  const requestedRoute = routes.find(route => {
    const routeSegments = route.path.replace(/\/+$/, '').split('/');
    return routeSegments.length === locationSegments.length &&
      routeSegments.every((segment, index) =>
        segment.startsWith(':') || segment === locationSegments[index],
      );
  }) ??
    (/^\/chatbot\/[^/]+\/activity\/?$/.test(location)
      ? routes.find(route => route.path === '/chatbot')
      : undefined);
  // Permission groups follow the first URL segment. Dynamic detail routes
  // like /campaigns-report/:campaignId must use the same section grant as
  // /campaigns-report rather than treating the route pattern as a new section.
  const section = requestedRoute?.path.split('/').filter(Boolean)[0];
  const canEnterSection = Boolean(
    section &&
      (canAccessSection(user, section) ||
        (section === 'contacts' && canAccessSection(user, 'group'))),
  );
  const actionRestricted =
    user.isSubUser &&
    ((section === 'add-template' && !canPerformAction(user, 'add-template', 'create')) ||
      (section === 'create-campaign' && !canPerformAction(user, 'create-campaign', 'create')));
  if (requestedRoute && (!section || canEnterSection) && !actionRestricted) {
    previousAllowedLocation.current = location;
  }
  if (section && !canEnterSection) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
        <div className="max-w-md rounded-xl border bg-white p-8 text-center shadow-sm">
          <h1 className="text-xl font-bold text-slate-900">Section access restricted</h1>
          <p className="mt-2 text-sm text-slate-500">Your Master Admin has not assigned access to this section.</p>
          <button
            type="button"
            onClick={() => setLocation(previousAllowedLocation.current)}
            className="mt-5 inline-flex items-center justify-center rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary/30"
            data-testid="button-go-back-restricted-section"
          >
            Go back
          </button>
        </div>
      </div>
    );
  }
  if (actionRestricted) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
        <div className="max-w-md rounded-xl border bg-white p-8 text-center shadow-sm">
          <h1 className="text-xl font-bold text-slate-900">Action access restricted</h1>
          <p className="mt-2 text-sm text-slate-500">Your profile does not have permission to create in this section.</p>
        </div>
      </div>
    );
  }

  return (
    <Shell key={user.id}>
      <Switch>
        <Route path="/" component={() => <Redirect to="/dashboard" />} />
        {routes.map(r => (
          <Route key={r.path} path={r.path} component={r.component} />
        ))}
        <Route component={() => (
          <div className="flex items-center justify-center h-full">
            <h2 className="text-xl text-gray-500">404 - Page Not Found</h2>
          </div>
        )} />
      </Switch>
    </Shell>
  );
}

/** Top-level router — public (login/signup) vs protected dashboard. */
function AppRouter() {
  const { user, loading } = useAuth();

  if (loading) return <LoadingScreen />;

  return (
    <Switch>
      <Route path="/MasterAdmin" component={MasterAdmin} />
      <Route path="/MasterAdmin/dashboard" component={MasterAdmin} />
      <Route path="/MasterAdmin/users" component={MasterAdmin} />
      <Route path="/MasterAdmin/notifications" component={MasterAdmin} />
      <Route path="/MasterAdmin/credits" component={MasterAdmin} />
      <Route path="/MasterAdmin/credit-transactions" component={MasterAdmin} />
      <Route path="/MasterAdmin/connections" component={MasterAdmin} />
      <Route path="/MasterAdmin/reports" component={MasterAdmin} />
      <Route path="/MasterAdmin/reports/:userId" component={MasterAdmin} />
      <Route path="/MasterAdmin/analytics" component={MasterAdmin} />
      {/* Public routes — no auth required */}
      <Route path="/login" component={() => (user ? <Redirect to="/dashboard" /> : <Login />)} />
      <Route path="/signup" component={() => <Redirect to={user ? '/dashboard' : '/login'} />} />
      <Route path="/privacy" component={Privacy} />
      <Route path="/privacy/deletion-status" component={Privacy} />
      {/* Everything else is protected */}
      <Route component={ProtectedRouter} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}>
          <AuthProvider>
            <AppRouter />
          </AuthProvider>
        </WouterRouter>
        <Toaster position="top-right" />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
