import { lazy, Suspense, useEffect, useState } from "react";
import { BrowserRouter, Routes, Route, useLocation, Navigate, useNavigate } from "react-router-dom";
import { Toaster } from "sonner";
import "@/App.css";
import { AuthProvider, useAuth } from "./context/AuthContext";
import Login from "./pages/Login";
import AuthCallback from "./pages/AuthCallback";
import Layout from "./components/Layout";
import { MandatoryPinSetupOverlay, PinLockOverlay } from "./components/AppPinLock";
import DesktopAlerts from "./components/DesktopAlerts";
import { ConfirmHost } from "./lib/confirm";
import { withChunkReload } from "./lib/chunks";
import PageErrorBoundary from "./components/PageErrorBoundary";

// lazy() plus .preload(), so a page's code can download while the PIN screen is up.
// withChunkReload: a tab opened before a deploy reloads once instead of blanking.
const lazyPage = (factory) => {
  const load = withChunkReload(factory);
  return Object.assign(lazy(load), { preload: () => load().catch(() => {}) });
};

const Dashboard = lazyPage(() => import("./pages/Dashboard"));
const Leads = lazyPage(() => import("./pages/Leads"));
const Projects = lazyPage(() => import("./pages/Projects"));
const ProjectDetail = lazyPage(() => import("./pages/ProjectDetail"));
const FFESchedules = lazyPage(() => import("./pages/FFESchedules"));
const StudioOperations = lazyPage(() => import("./pages/StudioOperations"));
const Tasks = lazyPage(() => import("./pages/TasksBoard"));
const TaskDetail = lazyPage(() => import("./pages/TaskDetail"));
const Attendance = lazyPage(() => import("./pages/Attendance"));
const Holidays = lazyPage(() => import("./pages/Holidays"));
const LiveMap = lazyPage(() => import("./pages/LiveMap"));
const Payroll = lazyPage(() => import("./pages/Payroll"));
const Accounting = lazyPage(() => import("./pages/Accounting"));
const Clients = lazyPage(() => import("./pages/Clients"));
const ClientDetail = lazyPage(() => import("./pages/ClientDetail"));
const Invoices = lazyPage(() => import("./pages/Invoices"));
const PaymentReminders = lazyPage(() => import("./pages/PaymentReminders"));
const ReceivedPayments = lazyPage(() => import("./pages/ReceivedPayments"));
const QuotationsAdv = lazyPage(() => import("./pages/QuotationsAdv"));
const QuotationBuilder = lazyPage(() => import("./pages/QuotationBuilder"));
const RBACAdmin = lazyPage(() => import("./pages/RBACAdmin"));
const Employees = lazyPage(() => import("./pages/Employees"));
const EmployeeDetail = lazyPage(() => import("./pages/EmployeeDetail"));
const Vendors = lazyPage(() => import("./pages/Vendors"));
const Library = lazyPage(() => import("./pages/Library"));
const VendorDetail = lazyPage(() => import("./pages/VendorDetail"));
const ClientPortal = lazyPage(() => import("./pages/ClientPortal"));
const Loans = lazyPage(() => import("./pages/Loans"));
const PurchaseOrders = lazyPage(() => import("./pages/PurchaseOrders"));
const Expenses = lazyPage(() => import("./pages/Expenses"));
const SuperAdminPanel = lazyPage(() => import("./pages/SuperAdminPanel"));
const CalendarPage = lazyPage(() => import("./pages/Calendar"));
const CompanySettings = lazyPage(() => import("./pages/CompanySettings"));
const AuditLog = lazyPage(() => import("./pages/AuditLog"));
const PrivacyPolicy = lazyPage(() => import("./pages/PrivacyPolicy"));
const LandingPage = lazyPage(() => import("./pages/LandingPage"));
const Timesheets = lazyPage(() => import("./pages/Timesheets"));
const AcceptInvite = lazyPage(() => import("./pages/AcceptInvite"));

// Shown while a page's code is still arriving. After ten seconds it offers a
// reload, so a stalled download never looks like an endless loading state.
function PageFallback() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 10_000);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div className="min-h-[40vh] flex flex-col items-center justify-center gap-4 px-6 text-center">
      <div className="overline" role="status">LOADING...</div>
      {slow && (
        <>
          <p className="text-sm text-[var(--ink-2)] max-w-sm">This page is taking longer than usual to arrive.</p>
          <button type="button" className="btn-ghost" onClick={() => window.location.reload()} data-testid="page-fallback-reload">
            Reload this page
          </button>
        </>
      )}
    </div>
  );
}

// The server did not answer (a restart during an update, or no internet). Not a
// sign-out: the session cookie is kept, so Try again normally just continues.
function ServerUnreachable({ onRetry }) {
  const [trying, setTrying] = useState(false);
  const retry = async () => {
    setTrying(true);
    try { await onRetry(); } finally { setTrying(false); }
  };
  return (
    <div className="min-h-screen flex items-center justify-center bg-white px-6">
      <div className="max-w-lg text-center" data-testid="server-unreachable-screen">
        <div className="overline mb-4">CAN&apos;T REACH THE SERVER</div>
        <h1 className="font-display font-bold tracking-tighter text-4xl mb-4">The ERP isn&apos;t answering.</h1>
        <p className="text-[var(--ink-2)] mb-6">
          It is probably restarting after an update, or your internet connection dropped. Everything already saved is safe.
          Try again in a minute; you won&apos;t need to sign in again unless your session has expired.
        </p>
        <button onClick={retry} disabled={trying} className="btn-primary" data-testid="server-retry-btn">
          {trying ? "Trying…" : "Try again"}
        </button>
      </div>
    </div>
  );
}

function ProtectedShell({ children, requirePerm, requireModule, requireSuperAdmin }) {
  const { user, loading, pinLocked, hasPerm, isPending, isRejected, isSuperAdmin, logout, isSuspended, serverDown, refresh, currentOrg } = useAuth();
  const navigate = useNavigate();
  useEffect(() => {
    if (!loading && !user && !serverDown) navigate("/login", { replace: true });
  }, [user, loading, serverDown, navigate]);
  const lockedOut = Boolean(pinLocked || user?.app_pin_setup_required);
  const page = children?.type;
  useEffect(() => {
    if (lockedOut) page?.preload?.();
  }, [lockedOut, page]);
  if (loading) return <div className="min-h-screen flex items-center justify-center overline">LOADING…</div>;
  if (!user && serverDown) return <ServerUnreachable onRetry={refresh} />;
  if (!user) return null;
  // Suspended workspace: show a clear message before the user is confused.
  if (isSuspended) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-white px-6">
        <div className="max-w-lg text-center" data-testid="suspended-workspace-screen">
          <div className="overline mb-4 text-[var(--warning)]">WORKSPACE SUSPENDED</div>
          <h1 className="font-display font-bold tracking-tighter text-5xl mb-4">Access paused.</h1>
          <p className="text-[var(--ink-2)] mb-6">
            Your workspace has been suspended by the platform administrator. This usually happens when a subscription payment is overdue. Please contact support to restore access.
          </p>
          <div className="text-xs font-mono uppercase tracking-wider text-[var(--ink-3)] mb-6">
            Signed in as <span className="text-[var(--ink)]">{user.email}</span>
          </div>
          <button onClick={logout} className="btn-primary" data-testid="suspended-signout-btn">
            Sign out
          </button>
        </div>
      </div>
    );
  }

  // Pending / rejected: block ERP access entirely.
  if (isPending || isRejected) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-white px-6">
        <div className="max-w-lg text-center" data-testid="pending-approval-screen">
          <div className="overline mb-4">
            {isRejected ? "ACCOUNT DEACTIVATED" : "AWAITING ADMIN APPROVAL"}
          </div>
          <h1 className="font-display font-bold tracking-tighter text-5xl mb-4">
            {isRejected ? "Not on the roster." : "You're on the list."}
          </h1>
          <p className="text-[var(--ink-2)] mb-6">
            {isRejected
              ? "Your account has been deactivated by an administrator. Please contact your studio owner to restore access."
              : "Your account is awaiting Admin approval. You'll get access as soon as it's granted."}
          </p>
          <div className="text-xs font-mono uppercase tracking-wider text-[var(--ink-3)] mb-6">
            Signed in as <span className="text-[var(--ink)]">{user.email}</span>
          </div>
          <button onClick={logout} className="btn-primary" data-testid="pending-signout-btn">
            Sign out
          </button>
        </div>
      </div>
    );
  }

  // Unmount protected screens while locked so previously loaded business data
  // is not left rendered beneath the opaque lock screen.
  if (pinLocked || user.app_pin_setup_required) return <div className="min-h-screen bg-[var(--surface-2)]" aria-hidden="true" />;

  if (requireSuperAdmin && !isSuperAdmin) {
    return (
      <Layout>
        <div className="max-w-lg mx-auto text-center py-24" data-testid="access-denied-sa">
          <div className="overline mb-3">403 · SUPER ADMIN ONLY</div>
          <h1 className="font-display font-bold tracking-tighter text-4xl mb-3">Platform zone.</h1>
          <p className="text-[var(--ink-2)]">This area is reserved for the platform owner.</p>
        </div>
      </Layout>
    );
  }

  const enabledModules = currentOrg?.features?.modules || {};
  if (requireModule && !isSuperAdmin && enabledModules[requireModule] === false) {
    const label = requireModule.replace(/_/g, " ");
    return (
      <Layout>
        <div className="max-w-lg mx-auto text-center py-24" data-testid="module-disabled">
          <div className="overline mb-3">MODULE NOT ENABLED</div>
          <h1 className="font-display font-bold tracking-tighter text-4xl mb-3 capitalize">{label} unavailable.</h1>
          <p className="text-[var(--ink-2)]">
            This workspace is configured without the <b>{label}</b> module. If you need it, ask your platform administrator to upgrade your workspace mode.
          </p>
        </div>
      </Layout>
    );
  }

  if (requirePerm && !hasPerm(requirePerm)) {
    return (
      <Layout>
        <div className="max-w-lg mx-auto text-center py-24" data-testid="access-denied">
          <div className="overline mb-3">403 · ACCESS RESTRICTED</div>
          <h1 className="font-display font-bold tracking-tighter text-4xl mb-3">Not for your eyes.</h1>
          <p className="text-[var(--ink-2)]">Your role doesn&apos;t include the <code className="font-mono text-[var(--accent-strong)]">{requirePerm}</code> permission. Ask an Admin.</p>
        </div>
      </Layout>
    );
  }
  return <Layout>{children}</Layout>;
}

function AppRouter() {
  const location = useLocation();
  useEffect(() => {
    if (!location.hash) window.scrollTo({ top: 0, behavior: "instant" });
  }, [location.pathname]);
  if (location.hash?.includes("session_id=")) {
    return <AuthCallback />;
  }
  return (
    <PageErrorBoundary resetKey={location.pathname} bare><Suspense fallback={<PageFallback />}><Routes>
      <Route path="/" element={<PublicRoot />} />
      <Route path="/login" element={<LoginRoute />} />
      <Route path="/privacy" element={<PrivacyPolicy />} />
      <Route path="/portal/:token" element={<ClientPortal />} />
      <Route path="/invite/:token" element={<AcceptInvite />} />
      <Route path="/dashboard" element={<ProtectedShell><Dashboard /></ProtectedShell>} />
      <Route path="/crm" element={<ProtectedShell requirePerm="leads.read" requireModule="crm"><Leads /></ProtectedShell>} />
      <Route path="/projects" element={<ProtectedShell requirePerm="projects.read" requireModule="projects"><Projects /></ProtectedShell>} />
      <Route path="/projects/:id" element={<ProtectedShell requirePerm="projects.read" requireModule="projects"><ProjectDetail /></ProtectedShell>} />
      <Route path="/ffe" element={<ProtectedShell requirePerm="projects.read" requireModule="projects"><FFESchedules /></ProtectedShell>} />
      <Route path="/operations" element={<ProtectedShell requirePerm="projects.read" requireModule="projects"><StudioOperations /></ProtectedShell>} />
      <Route path="/tasks" element={<ProtectedShell requirePerm="tasks.read" requireModule="tasks"><Tasks /></ProtectedShell>} />
      <Route path="/tasks/:id" element={<ProtectedShell requirePerm="tasks.read" requireModule="tasks"><TaskDetail /></ProtectedShell>} />
      <Route path="/calendar" element={<ProtectedShell requirePerm="calendar.read"><CalendarPage /></ProtectedShell>} />
      <Route path="/timesheets" element={<ProtectedShell requirePerm="projects.read" requireModule="projects"><Timesheets /></ProtectedShell>} />
      <Route path="/clients" element={<ProtectedShell requirePerm="clients.read" requireModule="clients"><Clients /></ProtectedShell>} />
      <Route path="/clients/:id" element={<ProtectedShell requirePerm="clients.read" requireModule="clients"><ClientDetail /></ProtectedShell>} />
      <Route path="/invoices" element={<ProtectedShell requirePerm="invoices.read" requireModule="invoices"><Invoices docType="invoice" /></ProtectedShell>} />
      <Route path="/invoices/:id" element={<InvoiceRedirect />} />
      <Route path="/invoices/reminders" element={<ProtectedShell requirePerm="finance.read" requireModule="invoices"><PaymentReminders /></ProtectedShell>} />
      <Route path="/invoices/received" element={<ProtectedShell requirePerm="finance.read" requireModule="invoices"><ReceivedPayments /></ProtectedShell>} />
      <Route path="/quotations" element={<ProtectedShell requirePerm="quotations.read" requireModule="quotations"><QuotationsAdv /></ProtectedShell>} />
      <Route path="/quotations/:id" element={<ProtectedShell requirePerm="quotations.read" requireModule="quotations"><QuotationBuilder /></ProtectedShell>} />
      <Route path="/employees" element={<ProtectedShell requirePerm="employees.read" requireModule="employees"><Employees /></ProtectedShell>} />
      <Route path="/employees/:id" element={<ProtectedShell requirePerm="employees.read" requireModule="employees"><EmployeeDetail /></ProtectedShell>} />
      <Route path="/vendors" element={<ProtectedShell requirePerm="vendors.read" requireModule="vendors"><Vendors /></ProtectedShell>} />
      <Route path="/library" element={<ProtectedShell requirePerm="vendors.read" requireModule="vendors"><Library /></ProtectedShell>} />
      <Route path="/vendors/:id" element={<ProtectedShell requirePerm="vendors.read" requireModule="vendors"><VendorDetail /></ProtectedShell>} />
      <Route path="/attendance" element={<ProtectedShell requirePerm="attendance.read" requireModule="attendance"><Attendance /></ProtectedShell>} />
      <Route path="/holidays" element={<ProtectedShell requirePerm="holidays.read" requireModule="attendance"><Holidays /></ProtectedShell>} />
      <Route path="/live-map" element={<ProtectedShell requirePerm="attendance.approve" requireModule="attendance"><LiveMap /></ProtectedShell>} />
      <Route path="/payroll" element={<ProtectedShell requirePerm="payroll.read" requireModule="payroll"><Payroll /></ProtectedShell>} />
      <Route path="/accounting" element={<ProtectedShell requirePerm="finance.read" requireModule="accounting"><Accounting /></ProtectedShell>} />
      <Route path="/loans" element={<ProtectedShell requirePerm="loans.read" requireModule="loans"><Loans /></ProtectedShell>} />
      <Route path="/purchase-orders" element={<ProtectedShell requirePerm="purchase_orders.read" requireModule="purchase_orders"><PurchaseOrders /></ProtectedShell>} />
      <Route path="/expenses" element={<ProtectedShell requirePerm="expenses.read" requireModule="expenses"><Expenses /></ProtectedShell>} />
      <Route path="/admin/rbac" element={<ProtectedShell requirePerm="users.read"><RBACAdmin /></ProtectedShell>} />
      <Route path="/settings/company" element={<ProtectedShell requirePerm="*.*"><CompanySettings /></ProtectedShell>} />
      <Route path="/settings/audit" element={<ProtectedShell requirePerm="*.*"><AuditLog /></ProtectedShell>} />
      <Route path="/super-admin" element={<ProtectedShell requireSuperAdmin><SuperAdminPanel /></ProtectedShell>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes></Suspense></PageErrorBoundary>
  );
}

function InvoiceRedirect() {
  const { pathname } = useLocation();
  const id = pathname.split("/").pop() || "";
  return <Navigate to={id ? `/invoices?q=${encodeURIComponent(id)}` : "/invoices"} replace />;
}

function PublicRoot() {
  const { user, loading, isPending, isRejected, isSuperAdmin } = useAuth();
  if (loading) return <div className="min-h-screen flex items-center justify-center overline">LOADING…</div>;
  // Pending/rejected users land in ProtectedShell to see the notice consistently.
  if (user && (isPending || isRejected)) return <Navigate to="/dashboard" replace />;
  if (user && isSuperAdmin && !user.org_id) return <Navigate to="/super-admin" replace />;
  if (user) return <Navigate to="/dashboard" replace />;
  return <LandingPage />;
}

function LoginRoute() {
  const { user, loading, isPending, isRejected, isSuperAdmin } = useAuth();
  if (loading) return <div className="min-h-screen flex items-center justify-center overline">LOADING…</div>;
  if (user && (isPending || isRejected)) return <Navigate to="/dashboard" replace />;
  if (user && isSuperAdmin && !user.org_id) return <Navigate to="/super-admin" replace />;
  if (user) return <Navigate to="/dashboard" replace />;
  return <Login />;
}

function App() {
  return (
    <div className="App">
      <AuthProvider>
        <BrowserRouter>
          <AppRouter />
          <MandatoryPinSetupOverlay />
          <PinLockOverlay />
          <DesktopAlerts />
        </BrowserRouter>
      </AuthProvider>
      <ConfirmHost />
      <Toaster
        position="bottom-right"
        toastOptions={{
          style: {
            borderRadius: "0.75rem",
            border: "1px solid #E8E6E1",
            fontSize: "13px",
            fontFamily: "'Inter', sans-serif",
            color: "#2C2C2C",
            boxShadow: "0 10px 30px -12px rgba(17,17,17,0.18)",
          },
        }}
      />
    </div>
  );
}

export default App;
