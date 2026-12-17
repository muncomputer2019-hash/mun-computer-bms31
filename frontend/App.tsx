import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  ApplicationRecord,
  CustomerRecord,
  DailyCashClosingRecord,
  ErpDashboardSummary,
  ErpNotificationDispatchItem,
  LanguageCode,
  MasterSettingsOverview,
  NotificationItem,
  PageKey,
  ServiceRateItem,
  ThemeMode,
  ToastMessage,
  TransactionRecord,
  UserProfile,
} from './modules/types';
import { computeApplicationPaymentState } from '../shared/paymentLedger';
import { SIDEBAR_NAV_ITEMS } from './modules/navigation';
import {
  cacheUiPrefs,
  extractFriendlyErrorMessage,
  getCachedUiPrefs,
  signOutFirebase,
  waitForFirebaseAuthReady,
} from './services/firebase';
import {
  ensureFirestoreUniqueCustomerAllocation,
  saveNewCustomerToFirestore,
  subscribeCustomersFromFirestore,
} from './services/customerFirestore';
import {
  clearCustomerLocalCache,
  reconcileTombstonesFromServer,
  setCustomerCacheSession,
  upsertCachedCustomer,
  upsertCachedCustomers,
} from './services/customerLocalCache';
import { isVerifiedCustomerRecord } from './services/customerCrmHelpers';
import {
  markAllNotificationsReadInFirestore,
  markNotificationReadInFirestore,
  saveApplicationToFirestore,
  saveNotificationToFirestore,
  saveUserUiPrefsToFirestore,
  subscribeApplicationsFromFirestore,
  subscribeDailyCashFromFirestore,
  subscribeExpensesFromFirestore,
  subscribeMasterSettingsFromFirestore,
  subscribeNotificationsFromFirestore,
  subscribePaymentsFromFirestore,
} from './services/erpFirestore';
import {
  syncMissingCatalogToFirestore,
  writeServiceAuditLogToFirestore,
} from './services/servicesFirestore';
import {
  ADDITIVE_PAN_TAX_SERVICE_NAMES,
  BUSINESS_TAX_CATEGORY_CODE,
  normalizeServiceName,
} from '../shared/serviceDedupe';
import {
  initCloudSyncMonitor,
  markPasswordChangedInFirestore,
  useCloudSync,
} from './services/cloudSync';
import { AUTH_SYNC_STORAGE_KEY, emitCrossTabAuthEvent } from './services/authTokenStorage';
import {
  attemptServerSessionRefresh,
  markCrossTabSessionRefreshed,
  SecurityApiError,
  securityRequest,
  setAuthToken,
  setCsrfToken,
  wasSessionRefreshedRecently,
} from './services/securityApi';
import {
  changeUserPasswordInFirestore,
  revokeActiveFirestoreSession,
  subscribeCurrentUserFromFirestore,
} from './services/usersFirestore';
import {
  clearClientAuthSessionStorage,
} from './services/clientAuth';
import {
  clearBrowserRuntimeSnapshot,
  observeRuntimeStatus,
  setRuntimeSyncSession,
} from './services/runtimeSync';
import { setActiveServerApiSession } from './services/realtimeApiSync';
import { erpApi } from './services/erpApi';
import { applyAppUpdateNow, startAutoUpdater } from './services/autoUpdater';
import { clearAllFormDrafts } from './utils/formDraftStorage';
import { ErrorBoundary } from './components/ErrorBoundary';
import { BrandLogo } from './components/BrandLogo';
import { LanguageProvider } from './i18n/translations';
import {
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LogOut,
  ShieldAlert,
} from 'lucide-react';
import { LoginPage } from './pages/LoginPage';
import type { QuickCreateMode } from './components/QuickCreateModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import { ToastContainer } from './components/ToastContainer';
import { Button } from './components/Button';

const DashboardLayout = lazy(() =>
  import('./layouts/DashboardLayout').then((m) => ({ default: m.DashboardLayout }))
);
const QuickCreateModal = lazy(() =>
  import('./components/QuickCreateModal').then((m) => ({ default: m.QuickCreateModal }))
);
const ApplicationDetailModal = lazy(() =>
  import('./components/ApplicationDetailModal').then((m) => ({
    default: m.ApplicationDetailModal,
  }))
);

const DashboardPage = lazy(() =>
  import('./pages/DashboardPage').then((m) => ({ default: m.DashboardPage }))
);
const NotificationsPage = lazy(() =>
  import('./pages/DirectoryPages').then((m) => ({ default: m.NotificationsPage }))
);
const CustomersCrmPage = lazy(() =>
  import('./pages/erp/CustomersCrmPage').then((m) => ({ default: m.CustomersCrmPage }))
);
const ServicesCatalogPage = lazy(() =>
  import('./pages/erp/ServicesCatalogPage').then((m) => ({ default: m.ServicesCatalogPage }))
);
const CustomerFeedbackPage = lazy(() =>
  import('./pages/CustomerFeedbackPage').then((m) => ({ default: m.CustomerFeedbackPage }))
);
const ApplicationsWorkspacePage = lazy(() =>
  import('./pages/erp/ApplicationsWorkspacePage').then((m) => ({
    default: m.ApplicationsWorkspacePage,
  }))
);
const BillsReceiptsPage = lazy(() =>
  import('./pages/erp/BillsReceiptsPage').then((m) => ({ default: m.BillsReceiptsPage }))
);
const WbsedclBillingPage = lazy(() =>
  import('./pages/erp/WbsedclBillingPage').then((m) => ({ default: m.WbsedclBillingPage }))
);
const FinancialLedgerPage = lazy(() =>
  import('./pages/erp/FinancialLedgerPage').then((m) => ({ default: m.FinancialLedgerPage }))
);
const PayrollEmployeesPage = lazy(() =>
  import('./pages/erp/PayrollEmployeesPage').then((m) => ({ default: m.PayrollEmployeesPage }))
);
const ProductsInventoryPage = lazy(() =>
  import('./pages/erp/ProductsInventoryPage').then((m) => ({ default: m.ProductsInventoryPage }))
);
const FinanceEngineHubPage = lazy(() =>
  import('./pages/finance/FinanceEngineHubPage').then((m) => ({ default: m.FinanceEngineHubPage }))
);
const ChartOfAccountsPage = lazy(() =>
  import('./pages/finance/ChartOfAccountsPage').then((m) => ({ default: m.ChartOfAccountsPage }))
);
const BankingAndCspPage = lazy(() =>
  import('./pages/finance/BankingAndCspPage').then((m) => ({ default: m.BankingAndCspPage }))
);
const ReportsDashboardPage = lazy(() =>
  import('./pages/reports/ReportsDashboardPage').then((m) => ({ default: m.ReportsDashboardPage }))
);
const AllReportsCenterPage = lazy(() =>
  import('./pages/reports/AllReportsCenterPage').then((m) => ({ default: m.AllReportsCenterPage }))
);
const BusinessAnalyticsPage = lazy(() =>
  import('./pages/reports/BusinessAnalyticsPage').then((m) => ({
    default: m.BusinessAnalyticsPage,
  }))
);
const CustomReportBuilderPage = lazy(() =>
  import('./pages/reports/CustomReportBuilderPage').then((m) => ({
    default: m.CustomReportBuilderPage,
  }))
);
const ScheduledReportsPage = lazy(() =>
  import('./pages/reports/ScheduledReportsPage').then((m) => ({ default: m.ScheduledReportsPage }))
);
const ReportArchiveAuditPage = lazy(() =>
  import('./pages/reports/ReportArchiveAuditPage').then((m) => ({
    default: m.ReportArchiveAuditPage,
  }))
);
const ModulePlaceholderPage = lazy(() =>
  import('./pages/ModulePlaceholderPage').then((m) => ({ default: m.ModulePlaceholderPage }))
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const MasterSettingsHub = lazy(() =>
  import('./pages/master-settings/MasterSettingsHub').then((m) => ({
    default: m.MasterSettingsHub,
  }))
);
const CustomerVerificationPage = lazy(() =>
  import('./pages/CustomerVerificationPage').then((m) => ({
    default: m.CustomerVerificationPage,
  }))
);
const PublicAppointmentBookingPage = lazy(() =>
  import('./pages/PublicAppointmentBookingPage').then((m) => ({
    default: m.PublicAppointmentBookingPage,
  }))
);
const AppointmentsWorkspacePage = lazy(() =>
  import('./pages/erp/AppointmentsWorkspacePage').then((m) => ({
    default: m.AppointmentsWorkspacePage,
  }))
);
const UsersPage = lazy(() =>
  import('./pages/UserManagementPages').then((m) => ({ default: m.UsersPage }))
);
const AddUserPage = lazy(() =>
  import('./pages/UserManagementPages').then((m) => ({ default: m.AddUserPage }))
);
const UserProfilePage = lazy(() =>
  import('./pages/UserManagementPages').then((m) => ({ default: m.UserProfilePage }))
);
const RolesPage = lazy(() =>
  import('./pages/AccessControlPages').then((m) => ({ default: m.RolesPage }))
);
const PermissionsPage = lazy(() =>
  import('./pages/AccessControlPages').then((m) => ({ default: m.PermissionsPage }))
);
const ApprovalsManagementPage = lazy(() =>
  import('./pages/ApprovalsPages').then((m) => ({ default: m.ApprovalsManagementPage }))
);
const SecurityLogsPage = lazy(() =>
  import('./pages/SecurityAuditPages').then((m) => ({ default: m.SecurityLogsPage }))
);
const SessionsPage = lazy(() =>
  import('./pages/SecurityAuditPages').then((m) => ({ default: m.SessionsPage }))
);
const SecurityDashboardPage = lazy(() =>
  import('./pages/security/SecurityDashboardPage').then((m) => ({
    default: m.SecurityDashboardPage,
  }))
);
const DeviceMonitoringPage = lazy(() =>
  import('./pages/security/DeviceMonitoringPage').then((m) => ({
    default: m.DeviceMonitoringPage,
  }))
);
const BackupRecoveryPage = lazy(() =>
  import('./pages/security/BackupRecoveryPage').then((m) => ({ default: m.BackupRecoveryPage }))
);
const DataRecoveryPage = lazy(() =>
  import('./pages/security/DataRecoveryPage').then((m) => ({ default: m.DataRecoveryPage }))
);
const QaDashboardPage = lazy(() =>
  import('./pages/qa/QaDashboardPage').then((m) => ({ default: m.QaDashboardPage }))
);
const TestExecutionWorkbenchPage = lazy(() =>
  import('./pages/qa/TestExecutionWorkbenchPage').then((m) => ({
    default: m.TestExecutionWorkbenchPage,
  }))
);
const BugAndRegressionPage = lazy(() =>
  import('./pages/qa/BugAndRegressionPage').then((m) => ({ default: m.BugAndRegressionPage }))
);
const ReleaseUatPage = lazy(() =>
  import('./pages/qa/ReleaseUatPage').then((m) => ({ default: m.ReleaseUatPage }))
);
const CscServicesAndRatesPage = lazy(() =>
  import('./pages/csc/CscServicesAndRatesPage').then((m) => ({
    default: m.CscServicesAndRatesPage,
  }))
);
const PvcPrintingPage = lazy(() =>
  import('./pages/csc/PvcPrintingPage').then((m) => ({ default: m.PvcPrintingPage }))
);
const CscOrdersPage = lazy(() =>
  import('./pages/csc/CscOrdersPage').then((m) => ({ default: m.CscOrdersPage }))
);
const GrievanceRtiPage = lazy(() =>
  import('./pages/csc/GrievanceRtiPage').then((m) => ({ default: m.GrievanceRtiPage }))
);
const OfficialSchemesHubPage = lazy(() =>
  import('./pages/csc/OfficialSchemesHubPage').then((m) => ({
    default: m.OfficialSchemesHubPage,
  }))
);
const OperatorControlPage = lazy(() =>
  import('./pages/csc/OperatorControlPage').then((m) => ({ default: m.OperatorControlPage }))
);
const AnnapurnaYojanaPage = lazy(() =>
  import('./pages/csc/AnnapurnaYojanaPage').then((m) => ({ default: m.AnnapurnaYojanaPage }))
);
const CustomerPortalPage = lazy(() =>
  import('./pages/csc/CustomerPortalPage').then((m) => ({ default: m.CustomerPortalPage }))
);

const PageLoadingFallback: React.FC = () => (
  <div className="p-6 space-y-4 animate-pulse">
    <div className="h-7 w-48 rounded bg-neutral-200 dark:bg-neutral-800" />
    <div className="h-44 w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/50" />
  </div>
);

function parseVerifyCustomerIdFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const paramId = params.get('verifyCustomer');
    if (paramId && paramId.trim()) return paramId.trim();
    const match = /^\/verify\/([^/]+)/i.exec(window.location.pathname || '');
    if (match && match[1]) return decodeURIComponent(match[1]).trim();
  } catch {
    // Ignore URL parsing issues
  }
  return null;
}

function parseFirebaseResetOobCodeFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const mode = params.get('mode');
    const oobCode = params.get('oobCode');
    if (mode === 'resetPassword' && oobCode && oobCode.trim()) {
      return oobCode.trim();
    }
  } catch {
    // Ignore URL parsing issues
  }
  return null;
}

interface PublicAppointmentRoute {
  mode: 'book' | 'track';
  appointmentId: string | null;
  token: string | null;
}

function parsePublicAppointmentFromLocation(): PublicAppointmentRoute | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const trackId = params.get('trackAppointment')?.trim();
    const token = (params.get('token') || params.get('trackingToken') || '').trim() || null;
    if (trackId) {
      return { mode: 'track', appointmentId: trackId, token };
    }
    const bookFlag = params.get('bookAppointment');
    const pathname = (window.location.pathname || '').replace(/\/+$/, '').toLowerCase();
    if (
      bookFlag === '1' ||
      bookFlag === 'true' ||
      pathname === '/book' ||
      pathname === '/appointments/book'
    ) {
      return { mode: 'book', appointmentId: null, token: null };
    }
  } catch {
    // Ignore URL parsing issues
  }
  return null;
}

const INACTIVITY_TIMEOUT_MS = 60 * 60 * 1000; // 60 minutes

export function MunComputerApp() {
  const [publicVerifyCustomerId, setPublicVerifyCustomerId] = useState<string | null>(() =>
    parseVerifyCustomerIdFromLocation()
  );
  const [publicAppointmentRoute, setPublicAppointmentRoute] = useState<PublicAppointmentRoute | null>(
    () => parsePublicAppointmentFromLocation()
  );
  const [firebaseResetOobCode, setFirebaseResetOobCode] = useState<string | null>(() =>
    parseFirebaseResetOobCodeFromLocation()
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      setPublicVerifyCustomerId(parseVerifyCustomerIdFromLocation());
      setPublicAppointmentRoute(parsePublicAppointmentFromLocation());
      setFirebaseResetOobCode(parseFirebaseResetOobCodeFromLocation());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const [initialBootstrap] = useState(() => {
    const cachedPrefs = getCachedUiPrefs();
    let cachedUser: UserProfile | null = null;
    try {
      const raw = typeof window !== 'undefined' ? localStorage.getItem('mun_cached_user_profile') : null;
      if (raw) cachedUser = JSON.parse(raw);
    } catch {}
    return {
      initialUser: cachedUser,
      readyForData: Boolean(cachedUser),
      authChecking: !cachedUser,
      initialPage: (cachedUser?.role === 'CUSTOMER' ? 'customer-portal' : 'dashboard') as PageKey,
      theme: (cachedPrefs.theme ?? 'light') as ThemeMode,
      language: (cachedPrefs.language ?? 'en') as LanguageCode,
    };
  });

  const [authChecking, setAuthChecking] = useState(initialBootstrap.authChecking);
  const [authReadyForData, setAuthReadyForData] = useState(initialBootstrap.readyForData);
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(initialBootstrap.initialUser);
  const [inspectedUser, setInspectedUser] = useState<UserProfile | null>(null);
  const [activePage, setActivePage] = useState<PageKey>(initialBootstrap.initialPage);
  const [workspaceLoadError, setWorkspaceLoadError] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sessionExpiresAt, setSessionExpiresAt] = useState<string | null>(null);
  const [sessionRememberMe, setSessionRememberMe] = useState<boolean>(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [loginPrefillUserId, setLoginPrefillUserId] = useState<string>('');
  const [loginSuccessBanner, setLoginSuccessBanner] = useState<string | null>(null);
  const signingOutRef = useRef(false);
  const authChannelRef = useRef<BroadcastChannel | null>(null);
  const currentUserRef = useRef<UserProfile | null>(currentUser);
  const activePageRef = useRef<PageKey>(activePage);
  const lastSessionCheckAtRef = useRef<number>(0);
  const loadedWorkspaceKeyRef = useRef<string | null>(null);
  currentUserRef.current = currentUser;
  activePageRef.current = activePage;

  // Phase 03 Theme, Localization & Master Configuration Workspace
  const [theme, setTheme] = useState<ThemeMode>(initialBootstrap.theme);
  const [language, setLanguage] = useState<LanguageCode>(initialBootstrap.language);
  const [masterOverview, setMasterOverview] = useState<MasterSettingsOverview | null>(null);
  const [serviceRates, setServiceRates] = useState<ServiceRateItem[]>([]);
  const [dailyCashClosings, setDailyCashClosings] = useState<DailyCashClosingRecord[]>([]);

  // Live Operational & Enterprise ERP State
  const cloudSync = useCloudSync();
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [applications, setApplications] = useState<ApplicationRecord[]>([]);
  const [transactions, setTransactions] = useState<TransactionRecord[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [erpSummary, setErpSummary] = useState<ErpDashboardSummary | null>(null);
  const [erpNotifications, setErpNotifications] = useState<ErpNotificationDispatchItem[]>([]);
  const [fsRawApps, setFsRawApps] = useState<import('./modules/types').ErpApplicationItem[]>([]);
  const [fsRawPayments, setFsRawPayments] = useState<import('./modules/types').ErpPaymentItem[]>([]);
  const [fsRawExpenses, setFsRawExpenses] = useState<import('./modules/types').ErpExpenseItem[]>([]);
  const [fsRawCustomersCount, setFsRawCustomersCount] = useState<number>(0);
  const fsSyncLoadedRef = useRef<{
    customers: boolean;
    apps: boolean;
    payments: boolean;
    notifications: boolean;
  }>({
    customers: false,
    apps: false,
    payments: false,
    notifications: false,
  });
  const lastWorkspaceLoadedAtRef = useRef<number>(0);
  const lastSyncSignaturesRef = useRef<Record<string, string>>({});
  const [appLaunchContext, setAppLaunchContext] = useState<{
    scope?: string;
    customerId?: string | null;
    serviceId?: string | null;
    selectedAppNo?: string | null;
    selectedAppTab?: 'overview' | 'print';
    startWizard?: boolean;
  }>({});
  const [pendingCustomerProfileId, setPendingCustomerProfileId] = useState<string | null>(null);
  const [quickReportKey, setQuickReportKey] = useState<string | null>(null);
  const [cscLaunchServiceId, setCscLaunchServiceId] = useState<string | null>(null);
  const [cscSelectedCategoryId, setCscSelectedCategoryId] = useState<string>('ALL');
  const [annapurnaAutoOpenCreate, setAnnapurnaAutoOpenCreate] = useState(false);

  // Modals & Notifications
  const [quickCreateOpen, setQuickCreateOpen] = useState(false);
  const [quickCreateMode, setQuickCreateMode] = useState<QuickCreateMode>('application');
  const [selectedApplication, setSelectedApplication] = useState<ApplicationRecord | null>(null);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const showToast = useCallback(
    (
      type: ToastMessage['type'],
      title: string,
      description?: string,
      action?: ToastMessage['action']
    ) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev, { id, type, title, description, action }]);
      if (!action) {
        setTimeout(() => {
          dismissToast(id);
        }, 4200);
      } else {
        setTimeout(() => {
          dismissToast(id);
        }, 15000);
      }
    },
    [dismissToast]
  );

  // Sync Tailwind v4 class-based dark mode on <html>
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.toggle('dark', theme === 'dark');
    }
  }, [theme]);

  // Safe deployment update detector (never force-reloads mid-form; offers manual refresh action)
  useEffect(() => {
    return startAutoUpdater((info) => {
      showToast(
        'info',
        `New Update Available (v${info.nextVersion})`,
        'Save your current work and refresh when ready.',
        {
          label: 'Refresh Now',
          onClick: () => {
            void applyAppUpdateNow(info.nextBuildId);
          },
        }
      );
    });
  }, [showToast]);

  const wipeSensitiveUiState = useCallback(() => {
    setMasterOverview(null);
    setServiceRates([]);
    setDailyCashClosings([]);
    setErpSummary(null);
    setErpNotifications([]);
    setCustomers([]);
    setApplications([]);
    setTransactions([]);
    setNotifications([]);
    setFsRawApps([]);
    setFsRawPayments([]);
    setFsRawExpenses([]);
    setFsRawCustomersCount(0);
    setInspectedUser(null);
    setSelectedApplication(null);
    fsSyncLoadedRef.current = { customers: false, apps: false, payments: false, notifications: false };
    lastWorkspaceLoadedAtRef.current = 0;
    loadedWorkspaceKeyRef.current = null;
    lastSyncSignaturesRef.current = {};
  }, []);

  // Authoritative HTTP-only server cookie session restoration across tabs
  useEffect(() => {
    let active = true;
    setCustomerCacheSession({ authenticated: false });
    setRuntimeSyncSession({ authenticated: false });

    const areUsersEquivalent = (a: UserProfile | null, b: UserProfile | null): boolean => {
      if (a === b) return true;
      if (!a || !b) return false;
      if (
        a.userId !== b.userId ||
        a.role !== b.role ||
        a.status !== b.status ||
        a.fullName !== b.fullName ||
        a.email !== b.email ||
        a.mobile !== b.mobile ||
        a.branch !== b.branch ||
        a.firebaseUid !== b.firebaseUid ||
        a.mustChangePassword !== b.mustChangePassword ||
        a.passwordMigrationRequired !== b.passwordMigrationRequired ||
        a.isFirstLogin !== b.isFirstLogin ||
        a.isMasterAdmin !== b.isMasterAdmin ||
        a.avatarInitials !== b.avatarInitials
      ) {
        return false;
      }
      const ap = a.permissions || {};
      const bp = b.permissions || {};
      const aKeys = Object.keys(ap);
      const bKeys = Object.keys(bp);
      if (aKeys.length !== bKeys.length) return false;
      for (const k of aKeys) {
        if (Boolean(ap[k]) !== Boolean(bp[k])) return false;
      }
      return true;
    };

    const hydrateSession = async (force = false) => {
      const now = Date.now();
      if (!force && currentUserRef.current && now - lastSessionCheckAtRef.current < 60_000) {
        return;
      }
      lastSessionCheckAtRef.current = now;
      securityRequest<{
        authenticated: boolean;
        reason?: string;
        user: Omit<UserProfile, 'avatarInitials'> | null;
        permissions: Record<string, boolean>;
        csrfToken: string | null;
        runtimeBootId?: string | null;
        runtimeCold?: boolean;
        runtimeRevision?: number;
        runtimePurgedAt?: string | null;
        device?: {
          deviceId: string;
          verificationStatus: string;
        } | null;
        session?: {
          id: string;
          expiresAt: string;
          rememberMe?: boolean;
        } | null;
      }>('/api/auth/session-status', {
        timeoutMs: 4000,
        suppressNetworkErrorLog: true,
      })
        .then(async (res) => {
          if (!active) return;
          observeRuntimeStatus(res.data);
          // Guard against partial hydration: require authenticated === true, valid userId, role, ACTIVE status, and non-revoked device
          const hasCompleteUser = Boolean(
            res.data.authenticated &&
              res.data.user &&
              res.data.user.userId &&
              res.data.user.role &&
              res.data.user.status === 'ACTIVE' &&
              (!res.data.device ||
                (res.data.device.verificationStatus !== 'REVOKED' &&
                  res.data.device.verificationStatus !== 'SUSPICIOUS'))
          );
          if (!hasCompleteUser || !res.data.user) {
            setActiveServerApiSession({ authenticated: false });
            setCustomerCacheSession({ authenticated: false });
            setRuntimeSyncSession({ authenticated: false });
            wipeSensitiveUiState();
            setCsrfToken(null);
            setAuthToken(null);
            setCurrentUser(null);
            setAuthReadyForData(false);
            setSessionExpiresAt(null);
            setSessionRememberMe(false);
            try {
              localStorage.removeItem('mun_cached_user_profile');
            } catch {}
            return;
          }
          setCsrfToken(res.data.csrfToken ?? null);
          const initials = res.data.user.fullName
            .split(' ')
            .map((p) => p[0])
            .slice(0, 2)
            .join('')
            .toUpperCase();
          const loadedUser: UserProfile = {
            ...res.data.user,
            avatarInitials: initials || 'MC',
            permissions: res.data.permissions || {},
          };
          const prevUser = currentUserRef.current;
          if (!prevUser || !areUsersEquivalent(prevUser, loadedUser)) {
            try {
              localStorage.setItem('mun_cached_user_profile', JSON.stringify(loadedUser));
            } catch {}
          }
          setActiveServerApiSession({
            authenticated: true,
            userId: loadedUser.userId,
            role: loadedUser.role,
          });
          setCustomerCacheSession({
            authenticated: true,
            userId: loadedUser.userId,
            role: loadedUser.role,
          });
          setRuntimeSyncSession({
            authenticated: true,
            userId: loadedUser.userId,
            role: loadedUser.role,
          });
          if (!active) return;
          setCurrentUser((prev) =>
            prev && areUsersEquivalent(prev, loadedUser) ? prev : loadedUser
          );
          setAuthReadyForData(true);
          if (res.data.session?.expiresAt) {
            setSessionExpiresAt((prev) =>
              prev === res.data.session?.expiresAt ? prev : res.data.session?.expiresAt || null
            );
            const nextRemember = Boolean(res.data.session.rememberMe);
            setSessionRememberMe((prev) => (prev === nextRemember ? prev : nextRemember));
          }
          if (loadedUser.role === 'CUSTOMER') {
            const curPage = activePageRef.current;
            if (!prevUser || prevUser.role !== 'CUSTOMER' || (curPage !== 'customer-portal' && curPage !== 'user-profile')) {
              setActivePage('customer-portal');
            }
          }
        })
        .catch((err: unknown) => {
          if (!active) return;
          // Classify hydration failure:
          // - HTTP 401 -> authoritative unauthorized / expired / revoked session -> clear local state.
          // - HTTP 503 / 5xx / 429 / network drop / timeout -> transient outage -> preserve valid session.
          const isAuthoritativeUnauth = err instanceof SecurityApiError && err.status === 401;
          if (!isAuthoritativeUnauth) {
            return;
          }
          setActiveServerApiSession({ authenticated: false });
          setCustomerCacheSession({ authenticated: false });
          setRuntimeSyncSession({ authenticated: false });
          wipeSensitiveUiState();
          setCsrfToken(null);
          setAuthToken(null);
          setCurrentUser(null);
          setAuthReadyForData(false);
          try {
            localStorage.removeItem('mun_cached_user_profile');
          } catch {}
        })
        .finally(() => {
          if (active) setAuthChecking(false);
        });
    };

    const hydrateServerSession = (force = false) => {
      void hydrateSession(force);
    };

    void hydrateSession(true);

    const handleAuthExpired = () => {
      if (!active) return;
      clearClientAuthSessionStorage();
      setActiveServerApiSession({ authenticated: false });
      setCustomerCacheSession({ authenticated: false });
      setRuntimeSyncSession({ authenticated: false });
      clearCustomerLocalCache();
      void clearBrowserRuntimeSnapshot();
      wipeSensitiveUiState();
      authChannelRef.current?.postMessage({ type: 'LOGOUT' });
      emitCrossTabAuthEvent('LOGOUT');
      setCsrfToken(null);
      setAuthToken(null);
      setCurrentUser(null);
      setAuthReadyForData(false);
      setSessionExpiresAt(null);
      setSessionRememberMe(false);
      showToast('error', 'Session Expired', 'Please sign in again to continue.');
    };
    const handleFirebaseAuthLost = () => {
      if (!active) return;
      setFsRawApps([]);
      setFsRawPayments([]);
      setFsRawExpenses([]);
      setFsRawCustomersCount(0);
      fsSyncLoadedRef.current = { customers: false, apps: false, payments: false, notifications: false };
    };
    const handlePasswordChangeRequired = () => {
      if (!active) return;
      setCustomerCacheSession({ authenticated: false });
      setRuntimeSyncSession({ authenticated: false });
      setCurrentUser((prev) =>
        prev
          ? {
              ...prev,
              mustChangePassword: true,
              passwordMigrationRequired: true,
            }
          : prev
      );
      setAuthReadyForData(false);
    };
    let lastSkippedCloudWarnAt = 0;
    const handleCloudWriteSkipped = (evt: Event) => {
      if (!active) return;
      const now = Date.now();
      if (now - lastSkippedCloudWarnAt < 15_000) return;
      lastSkippedCloudWarnAt = now;
      const detail = (evt as CustomEvent<{ reason?: string; message?: string }>).detail;
      showToast(
        'info',
        detail?.reason === 'email-unverified' ? 'Email Verification Needed' : 'Cloud Firestore Sync Skipped',
        detail?.message || 'Saved on server, but browser-to-Firestore cloud sync is inactive.'
      );
    };
    const clearLocalSessionState = () => {
      clearClientAuthSessionStorage();
      setActiveServerApiSession({ authenticated: false });
      setCustomerCacheSession({ authenticated: false });
      setRuntimeSyncSession({ authenticated: false });
      clearCustomerLocalCache();
      void clearBrowserRuntimeSnapshot();
      wipeSensitiveUiState();
      setCsrfToken(null);
      setAuthToken(null);
      setCurrentUser(null);
      setAuthReadyForData(false);
      setSessionExpiresAt(null);
      setSessionRememberMe(false);
      setLogoutConfirmOpen(false);
      try {
        localStorage.removeItem('mun_cached_user_profile');
      } catch {}
    };

    const handleStorageSync = (evt: StorageEvent) => {
      if (!active || evt.key !== AUTH_SYNC_STORAGE_KEY || !evt.newValue) return;
      try {
        const parsed = JSON.parse(evt.newValue) as { type?: string };
        if (parsed?.type === 'LOGOUT') {
          clearLocalSessionState();
        } else if (parsed?.type === 'LOGIN') {
          hydrateServerSession(true);
        }
      } catch {
        // Ignore malformed cross-tab event
      }
    };

    const handleVisibilityRefresh = () => {
      if (!active || typeof document === 'undefined') return;
      if (document.visibilityState === 'visible') {
        hydrateServerSession(false);
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('mun:auth-expired', handleAuthExpired);
      window.addEventListener('mun:auth-lost', handleFirebaseAuthLost);
      window.addEventListener('mun:password-change-required', handlePasswordChangeRequired);
      window.addEventListener('mun:cloud-write-skipped', handleCloudWriteSkipped);
      window.addEventListener('storage', handleStorageSync);
      document.addEventListener('visibilitychange', handleVisibilityRefresh);
    }

    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('mun_auth_sync');
      authChannelRef.current = channel;
      channel.onmessage = (
        evt: MessageEvent<{ type?: string; at?: number; csrfToken?: string | null }>
      ) => {
        if (!active) return;
        if (evt.data?.type === 'LOGOUT') {
          clearLocalSessionState();
        } else if (evt.data?.type === 'LOGIN') {
          hydrateServerSession(true);
        } else if (evt.data?.type === 'REFRESHED') {
          markCrossTabSessionRefreshed(evt.data.at, evt.data.csrfToken);
        }
      };
    }

    const silentRefreshTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!active || wasSessionRefreshedRecently(8 * 60 * 1000)) return;
      void attemptServerSessionRefresh().catch((refreshErr) => {
        console.warn('[Auth] Silent session refresh warning:', refreshErr);
      });
    }, 10 * 60 * 1000);

    return () => {
      active = false;
      clearInterval(silentRefreshTimer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('mun:auth-expired', handleAuthExpired);
        window.removeEventListener('mun:auth-lost', handleFirebaseAuthLost);
        window.removeEventListener('mun:password-change-required', handlePasswordChangeRequired);
        window.removeEventListener('mun:cloud-write-skipped', handleCloudWriteSkipped);
        window.removeEventListener('storage', handleStorageSync);
        document.removeEventListener('visibilitychange', handleVisibilityRefresh);
      }
      authChannelRef.current?.close();
      authChannelRef.current = null;
    };
  }, [showToast, wipeSensitiveUiState]);

  const loadPhase03Workspace = useCallback(
    async (
      role?: UserProfile['role'],
      options?: { applyUiPrefs?: boolean }
    ): Promise<boolean> => {
      lastWorkspaceLoadedAtRef.current = Date.now();
      try {
        if (role === 'CUSTOMER') {
          setWorkspaceLoadError(null);
          return true;
        }
        const results = await Promise.allSettled([
          securityRequest<MasterSettingsOverview>('/api/master-settings/overview'),
          securityRequest<{ rates: ServiceRateItem[] }>('/api/service-rates'),
          securityRequest<DailyCashClosingRecord[]>('/api/daily-cash'),
          erpApi.getDashboardSummary(),
          erpApi.listNotifications(),
          erpApi.listCustomers({ compact: true, includeDeleted: false }),
          erpApi.getTombstones(),
        ]);
        const [ovRes, ratesRes, cashRes, erpDashRes, erpNotifRes, custRes, tombRes] = results;

        const labels = [
          'Master Settings',
          'Service Rates',
          'Daily Cash',
          'Dashboard Summary',
          'Notifications',
          'Customers',
          'Customer Tombstones',
        ];
        const failures: string[] = [];
        results.forEach((res, idx) => {
          if (res.status === 'rejected') {
            const err = res.reason;
            if (err instanceof SecurityApiError && err.status === 401) {
              return;
            }
            const msg = extractFriendlyErrorMessage(err, `Failed to load ${labels[idx]}.`);
            failures.push(`${labels[idx]}: ${msg}`);
          }
        });

        if (ovRes.status === 'fulfilled') {
          setMasterOverview(ovRes.value.data);
          if (options?.applyUiPrefs) {
            const nextLang = ovRes.value.data.userLanguage ?? 'en';
            const nextTheme = ovRes.value.data.appearanceTheme ?? 'light';
            setLanguage((prev) => (prev === nextLang ? prev : nextLang));
            setTheme((prev) => (prev === nextTheme ? prev : nextTheme));
            cacheUiPrefs({ theme: nextTheme, language: nextLang });
          }
        }
        if (ratesRes.status === 'fulfilled') {
          setServiceRates(ratesRes.value.data.rates);
        }
        if (cashRes.status === 'fulfilled') {
          setDailyCashClosings(cashRes.value.data);
        }

        let reconciledActiveCount: number | null = null;
        if (custRes.status === 'fulfilled' && !fsSyncLoadedRef.current.customers) {
          const serverTombstones =
            tombRes.status === 'fulfilled' ? tombRes.value.data.deletedCustomerIds ?? [] : [];
          const tombstones = reconcileTombstonesFromServer(serverTombstones);
          const tombSet = new Set(tombstones);

          const apiList = custRes.value.data.filter((c) => !tombSet.has(c.customerId));
          const mergedCache = upsertCachedCustomers(apiList, { deletedIds: tombstones });

          const activeList = mergedCache.filter((c) => !c.deletedAt && !c.isArchived);
          reconciledActiveCount = activeList.length;
          setCustomers(
            activeList.map((c) => ({
              id: c.id,
              customerCode: c.customerId,
              fullName: c.fullName || c.name || 'Customer',
              phone: c.mobile,
              email: c.email,
              segment: c.segment,
              status: c.status === 'Active' ? 'Active' : 'Inactive',
              totalApplications: c.stats?.applicationCount ?? 0,
              totalSpent: c.stats?.totalPaid ?? c.totalBusiness ?? 0,
              createdAt: (c.createdAt || new Date().toISOString()).slice(0, 10),
            }))
          );
        }

        if (erpDashRes.status === 'fulfilled') {
          const dash = erpDashRes.value.data;
          if (!fsSyncLoadedRef.current.apps) {
            setErpSummary(
              reconciledActiveCount !== null
                ? {
                    ...dash,
                    kpis: {
                      ...dash.kpis,
                      totalCustomers: Math.max(dash.kpis.totalCustomers ?? 0, reconciledActiveCount),
                    },
                  }
                : dash
            );
            setApplications(
              (dash.recentApplications || []).map((a) => ({
                id: a.id,
                applicationNo: a.applicationNo,
                customerId: 0,
                customerCode: a.customerId,
                customerName: a.customerSnapshot.fullName,
                customerPhone: a.customerSnapshot.mobile,
                serviceName: a.serviceSnapshot.name,
                category: a.serviceSnapshot.categoryName,
                feeAmount: a.financialSummary.serviceCharge,
                paidAmount: a.financialSummary.totalPaid,
                assignedTo: a.assignedStaffId || 'Unassigned',
                status:
                  a.status === 'Completed' || a.status === 'Approved'
                    ? 'Completed'
                    : a.status === 'On Hold' || a.status === 'Rejected' || a.status === 'Cancelled'
                      ? 'On Hold'
                      : a.status === 'Processing' || a.status === 'Under Review'
                        ? 'Processing'
                        : 'Pending',
                submittedAt: a.createdAt,
                dueDate: a.expectedCompletionDate,
                notes: `Status: ${a.status}`,
              }))
            );
          }
          if (!fsSyncLoadedRef.current.payments) {
            setTransactions(
              (dash.recentPayments || []).map((p) => ({
                id: p.id,
                referenceNo: p.receiptNo || p.transactionId,
                applicationNo: p.applicationNo,
                customerCode: p.customerId,
                customerName: p.customerName || p.customerId,
                paymentMethod:
                  p.paymentMethod === 'UPI'
                    ? 'Mobile Banking'
                    : p.paymentMethod === 'Other'
                      ? 'Cash'
                      : p.paymentMethod,
                amount: p.amount,
                type: 'Collection',
                status: p.verificationStatus === 'Confirmed' ? 'Paid' : 'Pending',
                recordedAt: p.recordedAt,
              }))
            );
          }
        }
        if (erpNotifRes.status === 'fulfilled' && !fsSyncLoadedRef.current.notifications) {
          setErpNotifications(erpNotifRes.value.data);
          setNotifications(
            erpNotifRes.value.data.map((n) => {
              const withRead = n as ErpNotificationDispatchItem & { isRead?: boolean };
              return {
                id: n.id,
                title: n.eventKey,
                message: n.messagePreview,
                category: n.applicationNo ? ('Application' as const) : ('System' as const),
                createdAt: n.createdAt,
                isRead: Boolean(withRead.isRead),
              };
            })
          );
        }

        if (failures.length > 0) {
          const summaryMsg =
            failures.length === 1
              ? failures[0]
              : `${failures.length} workspace requests failed (${failures.slice(0, 2).join('; ')})`;
          console.warn('[Workspace Load Partial Failure]', failures);
          setWorkspaceLoadError(summaryMsg);
          showToast('error', 'Data Loading Issue', summaryMsg);
          return false;
        } else {
          setWorkspaceLoadError(null);
          return true;
        }
      } catch (err) {
        if (err instanceof SecurityApiError && err.status === 401) {
          return false;
        }
        const msg = extractFriendlyErrorMessage(err, 'Failed to load ERP workspace data.');
        console.warn('[Workspace Load Error]', msg);
        setWorkspaceLoadError(msg);
        showToast('error', 'Workspace Load Failed', msg);
        return false;
      }
    },
    [showToast]
  );

  useEffect(() => {
    initCloudSyncMonitor(currentUserRef.current);
  }, [
    currentUser?.userId,
    currentUser?.role,
    currentUser?.status,
    currentUser?.firebaseUid,
    currentUser?.mustChangePassword,
  ]);

  const activeSessionUid =
    cloudSync.sessionUserId ||
    currentUser?.firebaseUid ||
    currentUser?.userId ||
    null;

  useEffect(() => {
    const user = currentUserRef.current;
    if (user && authReadyForData) {
      const workspaceKey = `${user.userId}:${user.role}`;
      if (loadedWorkspaceKeyRef.current !== workspaceKey) {
        loadedWorkspaceKeyRef.current = workspaceKey;
        void loadPhase03Workspace(user.role, { applyUiPrefs: true });
      }
    } else if (!currentUser) {
      loadedWorkspaceKeyRef.current = null;
      setWorkspaceLoadError(null);
      setMasterOverview(null);
      setServiceRates([]);
      setDailyCashClosings([]);
      setErpSummary(null);
      setErpNotifications([]);
      setCustomers([]);
      setApplications([]);
      setTransactions([]);
      setNotifications([]);
      setFsRawApps([]);
      setFsRawPayments([]);
      setFsRawExpenses([]);
      setFsRawCustomersCount(0);
      fsSyncLoadedRef.current = { customers: false, apps: false, payments: false, notifications: false };
      lastWorkspaceLoadedAtRef.current = 0;
      lastSyncSignaturesRef.current = {};
    }
  }, [currentUser?.userId, currentUser?.role, Boolean(currentUser), authReadyForData, loadPhase03Workspace]);

  useEffect(() => {
    const user = currentUserRef.current;
    if (!user || !authReadyForData || !activeSessionUid) return;
    if (user.role !== 'ADMIN' && user.role !== 'MANAGER' && !user.isMasterAdmin) {
      return;
    }
    let cancelled = false;
    const syncKey = `mun_catalog_additive_fs_sync_v2_${activeSessionUid}`;
    try {
      if (typeof window !== 'undefined' && window.sessionStorage.getItem(syncKey) === 'done') {
        return;
      }
    } catch {
      // Ignore storage access restriction
    }

    (async () => {
      try {
        const [cRes, subRes, sRes, tombRes] = await Promise.all([
          erpApi.listServiceCategories(),
          erpApi.listServiceSubcategories(),
          erpApi.listServices(),
          erpApi.getTombstones().catch(() => null),
        ]);
        if (cancelled) return;
        const deletedCategoryCodes = new Set(tombRes?.data?.deletedCategoryCodes ?? []);
        const deletedServiceNames = new Set(
          (tombRes?.data?.deletedServiceNames ?? [])
            .map((name) => normalizeServiceName(name))
            .filter(Boolean)
        );
        const activeNormalizedServiceNames = new Set(
          sRes.data
            .filter((s) => !s.deletedAt)
            .map((s) => normalizeServiceName(s.name))
            .filter(Boolean)
        );
        const missingAgri =
          !deletedCategoryCodes.has('CAT-22') && !cRes.data.some((c) => c.code === 'CAT-22');
        const missingPanTax =
          !deletedCategoryCodes.has(BUSINESS_TAX_CATEGORY_CODE) &&
          ADDITIVE_PAN_TAX_SERVICE_NAMES.some((name) => {
            const norm = normalizeServiceName(name);
            return norm && !activeNormalizedServiceNames.has(norm) && !deletedServiceNames.has(norm);
          });
        const needsCatalogSync =
          cRes.data.length === 0 ||
          sRes.data.length === 0 ||
          missingAgri ||
          missingPanTax;
        if (!needsCatalogSync) {
          try {
            if (typeof window !== 'undefined') window.sessionStorage.setItem(syncKey, 'done');
          } catch {
            // Ignore storage access restriction
          }
          return;
        }
        const fsRes = await syncMissingCatalogToFirestore({
          categories: cRes.data,
          subcategories: subRes.data,
          services: sRes.data,
          restoreDeleted: false,
        });
        if (cancelled) return;
        try {
          if (typeof window !== 'undefined') window.sessionStorage.setItem(syncKey, 'done');
        } catch {
          // Ignore storage access restriction
        }
        if (
          fsRes.createdCategories > 0 ||
          fsRes.createdSubcategories > 0 ||
          fsRes.createdServices > 0 ||
          fsRes.rehomedServices > 0
        ) {
          void writeServiceAuditLogToFirestore({
            actorUserId: user.userId,
            eventType: 'SERVICE_CATALOG_SYNCED',
            summary: `Auto-synced Services Catalog updates to Firestore (+${fsRes.createdCategories} categories, +${fsRes.createdSubcategories} subcategories, +${fsRes.createdServices} services, ${fsRes.rehomedServices} re-homed).`,
          }).catch((auditErr) => {
            console.warn('[CatalogSync] Service audit log warning:', auditErr);
          });
        }
      } catch (err) {
        console.warn('[CatalogSync] Background startup catalog check warning:', err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [currentUser?.userId, currentUser?.role, currentUser?.isMasterAdmin, authReadyForData, activeSessionUid]);

  // Real-time Firestore auto-fetch subscriptions on load / auth restore
  useEffect(() => {
    if (
      !currentUser ||
      !authReadyForData ||
      !activeSessionUid ||
      currentUser.role === 'CUSTOMER'
    ) {
      fsSyncLoadedRef.current = { customers: false, apps: false, payments: false, notifications: false };
      return;
    }

    let lastSyncToastAt = 0;
    const handleSubscriptionError = (moduleLabel: string) => (err: unknown) => {
      const now = Date.now();
      if (now - lastSyncToastAt < 10_000) return;
      lastSyncToastAt = now;
      showToast(
        'error',
        `${moduleLabel} Sync Error`,
        extractFriendlyErrorMessage(err, `Failed to sync ${moduleLabel.toLowerCase()} from cloud.`)
      );
    };

    lastSyncSignaturesRef.current = {};

    const hashSyncFields = (len: number, getPart: (idx: number) => string): string => {
      let h = 2166136261;
      for (let i = 0; i < len; i += 1) {
        const s = getPart(i);
        for (let j = 0; j < s.length; j += 1) {
          h ^= s.charCodeAt(j);
          h = Math.imul(h, 16777619);
        }
      }
      return `${len}:${h >>> 0}`;
    };

    const accessOpts = {
      role: currentUser.role,
      status: currentUser.status,
      uid: activeSessionUid,
    };
    const unsubCust = subscribeCustomersFromFirestore(
      (fsCustomers) => {
        fsSyncLoadedRef.current.customers = true;
        const activeList = fsCustomers.filter((c) => !c.deletedAt && !c.isArchived);
        const sig = hashSyncFields(
          activeList.length,
          (i) =>
            `${activeList[i].customerId}|${activeList[i].updatedAt || activeList[i].createdAt}|${activeList[i].status}|${activeList[i].stats?.applicationCount ?? 0}|${activeList[i].stats?.totalPaid ?? 0}`
        );
        if (lastSyncSignaturesRef.current.customers === sig) return;
        lastSyncSignaturesRef.current.customers = sig;
        const verifiedActiveIds = activeList
          .filter((c) => isVerifiedCustomerRecord(c))
          .map((c) => c.customerId);
        upsertCachedCustomers(activeList, { allowUntombstoneIds: verifiedActiveIds });
        setFsRawCustomersCount(activeList.length);
        setCustomers(
          activeList.map((c) => ({
            id: c.id,
            customerCode: c.customerId,
            fullName: c.fullName,
            phone: c.mobile,
            email: c.email,
            segment: c.segment,
            status: c.status === 'Active' ? 'Active' : 'Inactive',
            totalApplications: c.stats?.applicationCount ?? 0,
            totalSpent: c.stats?.totalPaid ?? 0,
            createdAt: c.createdAt.slice(0, 10),
          }))
        );
      },
      handleSubscriptionError('Customers'),
      accessOpts
    );

    const unsubApps = subscribeApplicationsFromFirestore(
      (fsApps) => {
        fsSyncLoadedRef.current.apps = true;
        const activeApps = fsApps.filter((a) => !a.archivedAt);
        const sig = hashSyncFields(
          activeApps.length,
          (i) =>
            `${activeApps[i].applicationNo}|${activeApps[i].updatedAt || activeApps[i].createdAt}|${activeApps[i].status}|${activeApps[i].assignedStaffId || ''}|${activeApps[i].financialSummary?.totalPaid ?? 0}|${activeApps[i].financialSummary?.serviceCharge ?? 0}`
        );
        if (lastSyncSignaturesRef.current.apps === sig) return;
        lastSyncSignaturesRef.current.apps = sig;
        setFsRawApps(activeApps);
        setApplications(
          activeApps.map((a) => ({
            id: a.id,
            applicationNo: a.applicationNo,
            customerId: 0,
            customerCode: a.customerId,
            customerName: a.customerSnapshot.fullName,
            customerPhone: a.customerSnapshot.mobile,
            serviceName: a.serviceSnapshot.name,
            category: a.serviceSnapshot.categoryName,
            feeAmount: a.financialSummary.serviceCharge,
            paidAmount: a.financialSummary.totalPaid,
            assignedTo: a.assignedStaffId || 'Unassigned',
            status:
              a.status === 'Completed' || a.status === 'Approved'
                ? 'Completed'
                : a.status === 'On Hold' || a.status === 'Rejected' || a.status === 'Cancelled'
                  ? 'On Hold'
                  : a.status === 'Processing' || a.status === 'Under Review'
                    ? 'Processing'
                    : 'Pending',
            submittedAt: a.createdAt,
            dueDate: a.expectedCompletionDate,
            notes: `Status: ${a.status}`,
          }))
        );
      },
      handleSubscriptionError('Applications'),
      accessOpts
    );

    const unsubPayments = subscribePaymentsFromFirestore(
      (fsPayments) => {
        fsSyncLoadedRef.current.payments = true;
        const sig = hashSyncFields(
          fsPayments.length,
          (i) =>
            `${fsPayments[i].transactionId}|${fsPayments[i].editedAt || fsPayments[i].recordedAt}|${fsPayments[i].verificationStatus}|${fsPayments[i].amount}`
        );
        if (lastSyncSignaturesRef.current.payments === sig) return;
        lastSyncSignaturesRef.current.payments = sig;
        setFsRawPayments(fsPayments);
        setTransactions(
          fsPayments.map((p) => ({
            id: p.id,
            referenceNo: p.receiptNo || p.transactionId,
            applicationNo: p.applicationNo,
            customerCode: p.customerId,
            customerName: p.customerName || p.customerId,
            paymentMethod:
              p.paymentMethod === 'UPI'
                ? 'Mobile Banking'
                : p.paymentMethod === 'Other'
                  ? 'Cash'
                  : p.paymentMethod,
            amount: p.amount,
            type: 'Collection',
            status: p.verificationStatus === 'Confirmed' ? 'Paid' : 'Pending',
            recordedAt: p.recordedAt,
          }))
        );
      },
      handleSubscriptionError('Payments'),
      accessOpts
    );

    const unsubExpenses = subscribeExpensesFromFirestore(
      (fsExps) => {
        const sig = hashSyncFields(
          fsExps.length,
          (i) => `${fsExps[i].voucherNo}|${fsExps[i].createdAt}|${fsExps[i].status}|${fsExps[i].amount}`
        );
        if (lastSyncSignaturesRef.current.expenses === sig) return;
        lastSyncSignaturesRef.current.expenses = sig;
        setFsRawExpenses(fsExps);
      },
      handleSubscriptionError('Expenses'),
      accessOpts
    );

    const unsubCash = subscribeDailyCashFromFirestore(
      (fsCash) => {
        if (fsCash.length > 0) {
          const sig = hashSyncFields(
            fsCash.length,
            (i) =>
              `${fsCash[i].closingCode}|${fsCash[i].approvalStatus}|${fsCash[i].actualCashCount}|${fsCash[i].createdAt}`
          );
          if (lastSyncSignaturesRef.current.dailyCash === sig) return;
          lastSyncSignaturesRef.current.dailyCash = sig;
          setDailyCashClosings(fsCash);
        }
      },
      handleSubscriptionError('Daily Cash'),
      accessOpts
    );

    const unsubSettings = subscribeMasterSettingsFromFirestore(
      (fsOv) => {
        if (!fsOv) return;
        setMasterOverview((prev) => (prev ? { ...prev, ...fsOv } : (fsOv as MasterSettingsOverview)));
      },
      handleSubscriptionError('Settings'),
      accessOpts
    );

    const unsubCurrentUser = subscribeCurrentUserFromFirestore(
      currentUser.userId,
      (liveProfile) => {
        if (!liveProfile) return;
        setCurrentUser((prev) => {
          if (!prev) return prev;
          const nextPerms = liveProfile.permissions ?? prev.permissions;
          const nextUser: UserProfile = {
            ...prev,
            ...liveProfile,
            permissions: nextPerms,
          };
          const sameCore =
            prev.userId === nextUser.userId &&
            prev.role === nextUser.role &&
            prev.status === nextUser.status &&
            prev.fullName === nextUser.fullName &&
            prev.email === nextUser.email &&
            prev.mobile === nextUser.mobile &&
            prev.branch === nextUser.branch &&
            prev.mustChangePassword === nextUser.mustChangePassword &&
            prev.passwordMigrationRequired === nextUser.passwordMigrationRequired &&
            prev.isFirstLogin === nextUser.isFirstLogin &&
            prev.isMasterAdmin === nextUser.isMasterAdmin;
          if (!sameCore) return nextUser;
          const prevPerms = prev.permissions || {};
          const curPerms = nextPerms || {};
          const pKeys = Object.keys(prevPerms);
          if (pKeys.length !== Object.keys(curPerms).length) return nextUser;
          for (const k of pKeys) {
            if (Boolean(prevPerms[k]) !== Boolean(curPerms[k])) return nextUser;
          }
          return prev;
        });
      },
      undefined,
      accessOpts
    );

    const unsubNotifications = subscribeNotificationsFromFirestore(
      (fsNotifs) => {
        fsSyncLoadedRef.current.notifications = true;
        const sig = hashSyncFields(
          fsNotifs.length,
          (i) => `${fsNotifs[i].notificationId || fsNotifs[i].id}|${fsNotifs[i].isRead ? 1 : 0}|${fsNotifs[i].createdAt}`
        );
        if (lastSyncSignaturesRef.current.notifications === sig) return;
        lastSyncSignaturesRef.current.notifications = sig;
        setErpNotifications(fsNotifs);
        setNotifications(
          fsNotifs.map((n) => ({
            id: n.id,
            title: n.eventKey,
            message: n.messagePreview,
            category: n.applicationNo ? ('Application' as const) : ('System' as const),
            createdAt: n.createdAt,
            isRead: Boolean(n.isRead),
          }))
        );
      },
      handleSubscriptionError('Notifications'),
      accessOpts
    );

    return () => {
      unsubCust();
      unsubApps();
      unsubPayments();
      unsubExpenses();
      unsubCash();
      unsubSettings();
      unsubCurrentUser();
      unsubNotifications();
    };
  }, [currentUser?.userId, currentUser?.role, currentUser?.status, authReadyForData, activeSessionUid, showToast]);

  // Automatic legacy localStorage/backend migration on Admin/Manager login is intentionally disabled.
  // Admins can explicitly invoke manual additive migration in Settings if ever required.

  // Keep Dashboard KPI summary synchronized with live Firestore counts & amounts
  useEffect(() => {
    if (!activeSessionUid) return;
    if (
      !fsSyncLoadedRef.current.customers &&
      !fsSyncLoadedRef.current.apps &&
      !fsSyncLoadedRef.current.payments
    ) {
      return;
    }
    const todayPrefix = new Date().toISOString().slice(0, 10);
    let totalCollection = 0;
    let todayCollection = 0;
    const paymentsByApp = new Map<string, typeof fsRawPayments>();
    for (const p of fsRawPayments) {
      if (p.applicationNo) {
        const list = paymentsByApp.get(p.applicationNo);
        if (list) list.push(p);
        else paymentsByApp.set(p.applicationNo, [p]);
      }
      if (p.verificationStatus !== 'Confirmed' || p.isVoided) continue;
      const amt = Number(p.amount || 0);
      totalCollection += amt;
      if (String(p.recordedAt || '').startsWith(todayPrefix)) {
        todayCollection += amt;
      }
    }
    let totalExpenses = 0;
    for (const e of fsRawExpenses) {
      if (e.status === 'Approved') {
        totalExpenses += Number(e.amount || 0);
      }
    }
    const breakdown: Record<string, number> = {};
    let activeApplications = 0;
    let pendingApplications = 0;
    let completedApplications = 0;
    let rejectedOrCancelled = 0;
    let unassignedApplications = 0;
    let totalOutstanding = 0;
    for (const a of fsRawApps) {
      breakdown[a.status] = (breakdown[a.status] || 0) + 1;
      if (a.status === 'Completed') {
        completedApplications += 1;
      } else if (a.status === 'Rejected' || a.status === 'Cancelled') {
        rejectedOrCancelled += 1;
      } else {
        activeApplications += 1;
        if (['Draft', 'Submitted', 'Pending Customer', 'Pending Office'].includes(a.status)) {
          pendingApplications += 1;
        }
      }
      if (!a.assignedStaffId) {
        unassignedApplications += 1;
      }
      const appPays = paymentsByApp.get(a.applicationNo) ?? a.payments ?? [];
      const appRefs = a.refunds ?? [];
      const appCorrs = a.paymentCorrections ?? [];
      const hasEmbeddedFinancialSummary =
        typeof a.financialSummary?.balanceDue === 'number' &&
        appPays.length === (a.payments?.length ?? 0) &&
        appCorrs.length === 0;
      const computedDue = hasEmbeddedFinancialSummary
        ? a.status === 'Cancelled' || a.status === 'Rejected'
          ? 0
          : Math.max(0, Number(a.financialSummary.balanceDue || 0))
        : computeApplicationPaymentState({
            application: a,
            payments: appPays,
            refunds: appRefs,
            corrections: appCorrs,
          }).balanceDue;
      totalOutstanding += computedDue;
    }
    totalOutstanding = Math.round((totalOutstanding + Number.EPSILON) * 100) / 100;
    const recentApplications = fsRawApps.slice(0, 10);
    const recentPayments = fsRawPayments.slice(0, 10);
    setErpSummary((prev) => {
      const nextTotalCustomers = fsSyncLoadedRef.current.customers
        ? fsRawCustomersCount
        : Math.max(fsRawCustomersCount, prev?.kpis.totalCustomers ?? 0);
      const nextTotalApps = fsSyncLoadedRef.current.apps
        ? fsRawApps.length
        : Math.max(fsRawApps.length, prev?.kpis.totalApplications ?? 0);
      const nextTotalOutstanding =
        fsSyncLoadedRef.current.apps && fsRawApps.length > 0
          ? totalOutstanding
          : prev?.kpis.totalOutstanding ?? totalOutstanding;
      const nextNetCash = totalCollection - totalExpenses;
      if (
        prev &&
        prev.kpis.totalCustomers === nextTotalCustomers &&
        prev.kpis.totalApplications === nextTotalApps &&
        prev.kpis.activeApplications === activeApplications &&
        prev.kpis.pendingApplications === pendingApplications &&
        prev.kpis.completedApplications === completedApplications &&
        prev.kpis.rejectedOrCancelled === rejectedOrCancelled &&
        prev.kpis.todayCollection === todayCollection &&
        prev.kpis.totalCollection === totalCollection &&
        prev.kpis.totalOutstanding === nextTotalOutstanding &&
        prev.kpis.totalExpenses === totalExpenses &&
        prev.kpis.netCashBalance === nextNetCash &&
        prev.recentApplications.length === recentApplications.length &&
        prev.recentPayments.length === recentPayments.length &&
        prev.recentApplications[0]?.applicationNo === recentApplications[0]?.applicationNo &&
        prev.recentPayments[0]?.transactionId === recentPayments[0]?.transactionId
      ) {
        return prev;
      }
      return {
        kpis: {
          totalCustomers: nextTotalCustomers,
          totalApplications: nextTotalApps,
          activeApplications,
          pendingApplications,
          completedApplications,
          rejectedOrCancelled,
          todayCollection,
          totalCollection,
          totalOutstanding: nextTotalOutstanding,
          totalExpenses,
          netCashBalance: nextNetCash,
        },
        reminders: prev?.reminders ?? {
          pendingFollowUps: 0,
          missingOrPendingDocs: 0,
          unassignedApplications,
          overdueSlaApplications: 0,
          pendingReassignments: 0,
          pendingCancellations: 0,
        },
        recentApplications,
        recentPayments,
        recentNotifications: prev?.recentNotifications ?? [],
        applicationStatusBreakdown: breakdown,
      };
    });
  }, [activeSessionUid, fsRawCustomersCount, fsRawApps, fsRawPayments, fsRawExpenses]);

  useEffect(() => {
    const user = currentUserRef.current;
    if (!user || !authReadyForData) return;
    const handleCloudReconnect = () => {
      void loadPhase03Workspace(user.role, { applyUiPrefs: false });
    };
    let deltaTimer: number | null = null;
    const handleDataMutation = () => {
      if (user.role === 'CUSTOMER') return;
      if (fsSyncLoadedRef.current.customers && fsSyncLoadedRef.current.apps) return;
      if (deltaTimer !== null) window.clearTimeout(deltaTimer);
      deltaTimer = window.setTimeout(() => {
        deltaTimer = null;
        if (!fsSyncLoadedRef.current.apps) {
          void erpApi
            .getDashboardSummary()
            .then((res) => {
              if (!fsSyncLoadedRef.current.apps) setErpSummary(res.data);
            })
            .catch(() => {});
        }
        if (!fsSyncLoadedRef.current.customers) {
          void erpApi
            .listCustomers({ compact: true, includeDeleted: false })
            .then((res) => {
              if (fsSyncLoadedRef.current.customers) return;
              const activeList = upsertCachedCustomers(res.data).filter(
                (c) => !c.deletedAt && !c.isArchived
              );
              setCustomers(
                activeList.map((c) => ({
                  id: c.id,
                  customerCode: c.customerId,
                  fullName: c.fullName || c.name || 'Customer',
                  phone: c.mobile,
                  email: c.email,
                  segment: c.segment,
                  status: c.status === 'Active' ? 'Active' : 'Inactive',
                  totalApplications: c.stats?.applicationCount ?? 0,
                  totalSpent: c.stats?.totalPaid ?? c.totalBusiness ?? 0,
                  createdAt: (c.createdAt || new Date().toISOString()).slice(0, 10),
                }))
              );
            })
            .catch(() => {});
        }
      }, 250);
    };
    window.addEventListener('mun:customer-created', handleDataMutation);
    window.addEventListener('mun:customers-changed', handleDataMutation);
    window.addEventListener('mun:applications-changed', handleDataMutation);
    window.addEventListener('mun:cloud-reconnected', handleCloudReconnect);
    return () => {
      if (deltaTimer !== null) window.clearTimeout(deltaTimer);
      window.removeEventListener('mun:customer-created', handleDataMutation);
      window.removeEventListener('mun:customers-changed', handleDataMutation);
      window.removeEventListener('mun:applications-changed', handleDataMutation);
      window.removeEventListener('mun:cloud-reconnected', handleCloudReconnect);
    };
  }, [currentUser?.userId, currentUser?.role, Boolean(currentUser), authReadyForData, loadPhase03Workspace]);

  const performLogout = useCallback(
    async (title = 'Signed Out', description = 'Session ended.') => {
      if (signingOutRef.current) return;
      signingOutRef.current = true;
      setLoggingOut(true);

      try {
        await revokeActiveFirestoreSession();
      } finally {
        clearClientAuthSessionStorage();
        clearAllFormDrafts();
        setActiveServerApiSession({ authenticated: false });
        setCustomerCacheSession({ authenticated: false });
        setRuntimeSyncSession({ authenticated: false });
        clearCustomerLocalCache();
        void clearBrowserRuntimeSnapshot();
        wipeSensitiveUiState();
        authChannelRef.current?.postMessage({ type: 'LOGOUT' });
        emitCrossTabAuthEvent('LOGOUT');
        setCsrfToken(null);
        setAuthToken(null);
        setCurrentUser(null);
        setAuthReadyForData(false);
        setAuthChecking(false);
        setSessionExpiresAt(null);
        setSessionRememberMe(false);
        setLogoutConfirmOpen(false);
        setLoggingOut(false);
        signingOutRef.current = false;
        showToast('info', title, description);
      }
    },
    [showToast, wipeSensitiveUiState]
  );

  // Absolute server session expiry watcher (240-min Remember Me or 60-min standard cap)
  useEffect(() => {
    if (!currentUser || !sessionExpiresAt) return;
    const expiryMs = Date.parse(sessionExpiresAt);
    if (!Number.isFinite(expiryMs)) return;

    const checkExpiry = () => {
      if (Date.now() >= expiryMs) {
        performLogout(
          'Session Expired',
          sessionRememberMe
            ? 'Your 4-hour (240-minute) Remember Me session has expired. Please sign in again.'
            : 'Your session expired. Please sign in again.'
        );
      }
    };

    checkExpiry();
    const timer = setInterval(checkExpiry, 15_000);
    return () => clearInterval(timer);
  }, [Boolean(currentUser), sessionExpiresAt, sessionRememberMe, performLogout]);

  // 60-minute inactivity auto-logout timer
  useEffect(() => {
    if (!currentUser || typeof window === 'undefined') return;
    let timeoutId: ReturnType<typeof setTimeout>;

    const resetTimer = () => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        performLogout(
          'Session Timed Out',
          'Automatically signed out after 60 minutes of inactivity.'
        );
      }, INACTIVITY_TIMEOUT_MS);
    };

    const events: Array<keyof WindowEventMap> = [
      'mousemove',
      'mousedown',
      'keydown',
      'scroll',
      'touchstart',
    ];
    events.forEach((evt) => window.addEventListener(evt, resetTimer, { passive: true }));
    resetTimer();

    return () => {
      clearTimeout(timeoutId);
      events.forEach((evt) => window.removeEventListener(evt, resetTimer));
    };
  }, [Boolean(currentUser), performLogout]);

  const handleChangeTheme = useCallback(
    async (nextTheme: ThemeMode) => {
      setTheme(nextTheme);
      cacheUiPrefs({ theme: nextTheme });
      const user = currentUserRef.current;
      if (user) {
        if (user.role === 'ADMIN' || user.isMasterAdmin) {
          try {
            await securityRequest('/api/master-settings/appearance', {
              method: 'PUT',
              body: JSON.stringify({ theme: nextTheme }),
            });
          } catch {
            // Keep UI theme responsive even if global persistence request fails
          }
        }
        void saveUserUiPrefsToFirestore({ appearanceTheme: nextTheme }).catch((prefErr) => {
          console.warn('[UI Prefs] Theme persistence warning:', prefErr);
        });
      }
    },
    [currentUser?.userId, currentUser?.role, currentUser?.isMasterAdmin]
  );

  const handleChangeLanguage = useCallback(
    async (nextLang: LanguageCode) => {
      setLanguage(nextLang);
      cacheUiPrefs({ language: nextLang });
      const user = currentUserRef.current;
      if (user) {
        try {
          await securityRequest('/api/master-settings/user-language', {
            method: 'PUT',
            body: JSON.stringify({ language: nextLang }),
          });
        } catch (langErr) {
          console.warn('[UI Prefs] Language persistence warning:', langErr);
        }
        if (activeSessionUid) {
          void saveUserUiPrefsToFirestore({ userLanguage: nextLang }).catch((prefErr) => {
            console.warn('[UI Prefs] Language Firestore sync warning:', prefErr);
          });
        }
      }
    },
    [currentUser?.userId, activeSessionUid]
  );

  const handleLoginSuccess = async (
    user: UserProfile,
    permissions: Record<string, boolean>,
    sessionMeta?: { expiresAt?: string; rememberMe?: boolean }
  ) => {
    const rememberMe = Boolean(sessionMeta?.rememberMe);
    const enrichedUser: UserProfile = {
      ...user,
      permissions,
      mustChangePassword: Boolean(user.mustChangePassword),
      passwordMigrationRequired: Boolean(user.passwordMigrationRequired),
      isFirstLogin: Boolean(user.isFirstLogin),
    };
    setActiveServerApiSession({
      authenticated: true,
      userId: enrichedUser.userId,
      role: enrichedUser.role,
    });
    initCloudSyncMonitor(enrichedUser);
    setCustomerCacheSession({
      authenticated: true,
      userId: enrichedUser.userId,
      role: enrichedUser.role,
    });
    setRuntimeSyncSession({
      authenticated: true,
      userId: enrichedUser.userId,
      role: enrichedUser.role,
    });
    setLoginSuccessBanner(null);
    setLoginPrefillUserId('');
    setCurrentUser(enrichedUser);
    setAuthChecking(false);
    setInspectedUser(null);
    setSessionExpiresAt(sessionMeta?.expiresAt ?? null);
    setSessionRememberMe(rememberMe);
    setActivePage(user.role === 'CUSTOMER' ? 'customer-portal' : 'dashboard');
    setAuthReadyForData(true);
    loadedWorkspaceKeyRef.current = `${user.userId}:${user.role}`;
    void loadPhase03Workspace(user.role, { applyUiPrefs: true });
    authChannelRef.current?.postMessage({ type: 'LOGIN' });
    emitCrossTabAuthEvent('LOGIN');
  };

  const handleLogout = async () => {
    await performLogout();
  };

  const handleConsumeInitialCustomer = useCallback(() => {
    setPendingCustomerProfileId(null);
  }, []);

  const handleConsumeWizardLaunch = useCallback(() => {
    setAppLaunchContext((prev) => ({
      ...prev,
      startWizard: false,
      selectedAppNo: null,
      selectedAppTab: undefined,
    }));
  }, []);

  const handleConsumeCscService = useCallback(() => {
    setCscLaunchServiceId(null);
  }, []);

  const handleConsumeAnnapurnaAutoOpen = useCallback(() => {
    setAnnapurnaAutoOpenCreate(false);
  }, []);

  const handleNavigate = useCallback((page: PageKey) => {
    if (page === 'user-profile') {
      setInspectedUser(null);
    }
    setActivePage(page);
    if (page === 'dashboard' || page === 'notifications') {
      if (Date.now() - lastWorkspaceLoadedAtRef.current > 30_000) {
        void loadPhase03Workspace(currentUserRef.current?.role, { applyUiPrefs: false });
      }
    }
  }, [loadPhase03Workspace]);

  const handleOpenQuickCreate = (mode: QuickCreateMode) => {
    if (mode === 'application') {
      setAppLaunchContext({
        scope: 'all',
        customerId: null,
        serviceId: null,
        selectedAppNo: null,
        startWizard: true,
      });
      setActivePage('applications');
      return;
    }
    setQuickCreateMode(mode);
    setQuickCreateOpen(true);
  };

  const handleCreateCustomer = async (
    payload: Omit<
      CustomerRecord,
      'id' | 'customerCode' | 'totalApplications' | 'totalSpent' | 'createdAt'
    >
  ) => {
    let createdApiCustomerId: string | null = null;
    try {
      await waitForFirebaseAuthReady();

      const reserved = await erpApi.reserveCustomerId({
        fullName: payload.fullName,
        mobile: payload.phone,
        village: 'Mamudpur',
      });
      const allocated = await ensureFirestoreUniqueCustomerAllocation({
        candidateId: reserved.data.customerId,
        referenceNo: reserved.data.referenceNo,
        mobile: payload.phone,
      });

      const res = await erpApi.createCustomer({
        reservedCustomerId: allocated.customerId,
        referenceNo: allocated.referenceNo,
        fullName: payload.fullName,
        mobile: payload.phone,
        whatsapp: payload.phone,
        email: payload.email,
        segment: payload.segment,
        village: 'Mamudpur',
        district: 'Murshidabad',
        country: 'India',
      });
      createdApiCustomerId = res.data.customerId;
      const savedCustomer = upsertCachedCustomer(await saveNewCustomerToFirestore(res.data), {
        allowUntombstone: true,
      });
      const newRecord: CustomerRecord = {
        id: savedCustomer.id,
        customerCode: savedCustomer.customerId,
        fullName: savedCustomer.fullName || savedCustomer.name || payload.fullName,
        phone: savedCustomer.mobile,
        email: savedCustomer.email,
        segment: savedCustomer.segment,
        status: savedCustomer.status === 'Active' ? 'Active' : 'Inactive',
        totalApplications: savedCustomer.stats?.applicationCount ?? 0,
        totalSpent: savedCustomer.stats?.totalPaid ?? savedCustomer.totalBusiness ?? 0,
        createdAt: (savedCustomer.createdAt || new Date().toISOString()).slice(0, 10),
      };
      setCustomers((prev) => [
        newRecord,
        ...prev.filter((c) => c.customerCode !== newRecord.customerCode),
      ]);
      setFsRawCustomersCount((prev) => prev + 1);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mun:customer-created', { detail: savedCustomer }));
      }
      await loadPhase03Workspace(currentUser?.role);
      showToast(
        'success',
        'Customer Saved Permanently',
        `${savedCustomer.customerId} — ${savedCustomer.fullName} permanently synced.`
      );
    } catch (err) {
      if (createdApiCustomerId) {
        await erpApi.deleteCustomer(createdApiCustomerId).catch((rollbackErr) => {
          console.warn('[CustomerCreate] Rollback delete warning:', rollbackErr);
        });
      }
      const msg = extractFriendlyErrorMessage(err, 'Unable to save customer record.');
      showToast('error', 'Save Failed', msg);
      throw err;
    }
  };

  const handleCreateApplication = async () => {
    setAppLaunchContext({
      scope: 'all',
      customerId: null,
      serviceId: null,
      selectedAppNo: null,
      selectedAppTab: undefined,
      startWizard: true,
    });
    setActivePage('applications');
  };

  const handleOpenApplicationBill = useCallback((appNo: string) => {
    setAppLaunchContext({
      scope: 'all',
      customerId: null,
      serviceId: null,
      selectedAppNo: appNo,
      selectedAppTab: 'print',
      startWizard: false,
    });
    setActivePage('applications');
  }, []);

  const handleOpenCustomerProfile = useCallback((customerId: string) => {
    if (!customerId) return;
    setPendingCustomerProfileId(customerId);
    setActivePage('customers');
  }, []);

  const handleUpdateApplicationStatus = async (
    id: number,
    status: ApplicationRecord['status']
  ): Promise<boolean> => {
    const target = applications.find((app) => app.id === id);
    if (!target?.applicationNo) return false;
    try {
      const res = await erpApi.transitionStatus(target.applicationNo, {
        nextStatus: status,
        remarks: 'Updated from Dashboard detail modal',
      });
      await saveApplicationToFirestore(res.data);
      await loadPhase03Workspace(currentUser?.role);
      showToast('success', 'Status Saved', `${target.applicationNo} moved to ${status}.`);
      return true;
    } catch (err) {
      showToast(
        'error',
        'Status Update Failed',
        extractFriendlyErrorMessage(err, 'Could not save application status.')
      );
      return false;
    }
  };

  const handleMarkNotificationRead = async (notifId: number) => {
    const docId = `NOTIF-${notifId}`;
    const readAtIso = new Date().toISOString();
    setNotifications((prev) => prev.map((n) => (n.id === notifId ? { ...n, isRead: true } : n)));
    setErpNotifications((prev) =>
      prev.map((n) => (n.id === notifId ? { ...n, isRead: true, readAt: readAtIso } : n))
    );
    try {
      await markNotificationReadInFirestore(docId, readAtIso);
    } catch (err) {
      showToast(
        'error',
        'Notification Update Failed',
        extractFriendlyErrorMessage(err, 'Could not persist notification read status.')
      );
      void loadPhase03Workspace(currentUser?.role);
    }
  };

  const handleMarkAllRead = async () => {
    const readAtIso = new Date().toISOString();
    const unreadDocIds = notifications
      .filter((n) => !n.isRead)
      .map((n) => `NOTIF-${n.id}`);
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
    setErpNotifications((prev) => prev.map((n) => ({ ...n, isRead: true, readAt: readAtIso })));
    try {
      if (unreadDocIds.length > 0) {
        await markAllNotificationsReadInFirestore(unreadDocIds, readAtIso);
      } else {
        await erpApi.markAllNotificationsRead();
      }
      showToast('info', 'Notifications Cleared', 'All notifications marked as read.');
    } catch (err) {
      showToast(
        'error',
        'Notification Sync Failed',
        extractFriendlyErrorMessage(err, 'Could not mark notifications as read.')
      );
      void loadPhase03Workspace(currentUser?.role);
    }
  };

  const handleDispatchNotification = async (payload: {
    customerId: string;
    channel: 'DASHBOARD' | 'SMS' | 'EMAIL_SMTP' | 'WHATSAPP';
    eventKey: string;
    consentCategory: string;
    messagePreview: string;
  }) => {
    try {
      const res = await erpApi.sendNotification(payload);
      const saved = await saveNotificationToFirestore(res.data);
      setErpNotifications((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)]);
      setNotifications((prev) => [
        {
          id: saved.id,
          title: saved.eventKey,
          message: saved.messagePreview,
          category: saved.applicationNo ? 'Application' : 'System',
          createdAt: saved.createdAt,
          isRead: Boolean(saved.isRead),
        },
        ...prev.filter((item) => item.id !== saved.id),
      ]);
      showToast('success', `Notification: ${saved.status}`, saved.statusReason);
    } catch (err) {
      showToast(
        'error',
        'Notification Dispatch Failed',
        extractFriendlyErrorMessage(err, 'Unable to dispatch and persist notification.')
      );
      throw err;
    }
  };

  const isAuthorizedForPage = (page: PageKey, user: UserProfile): boolean => {
    if (user.role === 'ADMIN') return true;
    if (user.role === 'CUSTOMER') {
      return page === 'customer-portal' || page === 'user-profile';
    }
    if (page === 'csc-operators') {
      return user.role === 'MANAGER';
    }
    const navItem = SIDEBAR_NAV_ITEMS.find((n) => n.id === page);
    if (!navItem?.requiredPermission) return true;
    return Boolean(user.permissions?.[navItem.requiredPermission]);
  };

  const renderPage = (user: UserProfile) => {
    if (!isAuthorizedForPage(activePage, user)) {
      return (
        <div className="max-w-lg bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-6">
          <h2 className="text-base font-semibold text-neutral-950 dark:text-white">
            Access Restricted
          </h2>
          <p className="mt-1.5 text-sm text-neutral-600 dark:text-neutral-300">
            Your current role ({user.role}) does not have permission to access this module.
          </p>
          <div className="mt-4">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setActivePage(user.role === 'CUSTOMER' ? 'customer-portal' : 'dashboard')}
            >
              Return to {user.role === 'CUSTOMER' ? 'Citizen Portal' : 'Dashboard'}
            </Button>
          </div>
        </div>
      );
    }

    switch (activePage) {
      case 'dashboard':
        return (
          <DashboardPage
            currentUser={user}
            dashboardPreferences={masterOverview?.dashboardPreferences}
            serviceRates={serviceRates}
            pendingApprovalsCount={masterOverview?.pendingProposalsCount ?? 0}
            erpSummary={erpSummary}
            customers={customers}
            applications={applications}
            transactions={transactions}
            onNavigate={handleNavigate}
            onOpenApplicationScope={(scope, appNo) => {
              setAppLaunchContext({
                scope,
                customerId: null,
                serviceId: null,
                selectedAppNo: appNo ?? null,
                selectedAppTab: undefined,
                startWizard: false,
              });
              setActivePage('applications');
            }}
            onOpenApplicationBill={handleOpenApplicationBill}
            onOpenCustomerProfile={handleOpenCustomerProfile}
            onRefreshErp={loadPhase03Workspace}
            onOpenQuickCreate={handleOpenQuickCreate}
            onSelectApplication={setSelectedApplication}
            onShowToast={showToast}
          />
        );
      case 'customers':
        return (
          <CustomersCrmPage
            currentUser={user}
            initialCustomerId={pendingCustomerProfileId}
            onConsumeInitialCustomer={handleConsumeInitialCustomer}
            onStartApplicationForCustomer={(customerId) => {
              setAppLaunchContext({
                scope: 'all',
                customerId,
                serviceId: null,
                selectedAppNo: null,
                selectedAppTab: undefined,
                startWizard: true,
              });
              setActivePage('applications');
            }}
            onOpenApplicationBill={handleOpenApplicationBill}
            onShowToast={showToast}
          />
        );
      case 'feedback':
        return (
          <CustomerFeedbackPage
            currentUser={user}
            onShowToast={showToast}
          />
        );
      case 'services':
        return (
          <ServicesCatalogPage
            currentUser={user}
            onStartApplicationForService={(serviceId) => {
              setAppLaunchContext({
                scope: 'all',
                customerId: null,
                serviceId,
                selectedAppNo: null,
                selectedAppTab: undefined,
                startWizard: true,
              });
              setActivePage('applications');
            }}
            onOpenAnnapurnaCases={(opts) => {
              setAnnapurnaAutoOpenCreate(Boolean(opts?.openNewCase));
              handleNavigate('annapurna-yojana');
            }}
            onShowToast={showToast}
          />
        );
      case 'applications':
        return (
          <ApplicationsWorkspacePage
            currentUser={user}
            initialScope={appLaunchContext.scope}
            initialCustomerId={appLaunchContext.customerId}
            initialServiceId={appLaunchContext.serviceId}
            initialSelectedAppNo={appLaunchContext.selectedAppNo}
            initialSelectedTab={appLaunchContext.selectedAppTab}
            startWizardOnOpen={appLaunchContext.startWizard}
            onConsumeWizardLaunch={handleConsumeWizardLaunch}
            onOpenCustomerProfile={handleOpenCustomerProfile}
            onShowToast={showToast}
          />
        );
      case 'appointments':
        return (
          <AppointmentsWorkspacePage
            currentUser={user}
            companyProfile={masterOverview?.companyProfile}
            onShowToast={showToast}
          />
        );
      case 'bills-receipts':
        return (
          <BillsReceiptsPage
            currentUser={user}
            onOpenApplicationBill={handleOpenApplicationBill}
            onOpenCustomerProfile={handleOpenCustomerProfile}
            onShowToast={showToast}
          />
        );
      case 'wbsedcl-billing':
        return <WbsedclBillingPage currentUser={user} onShowToast={showToast} />;
      case 'transactions':
      case 'cashbook':
      case 'expenses':
      case 'income':
        return (
          <FinancialLedgerPage
            currentUser={user}
            mode={activePage}
            dailyCashClosings={dailyCashClosings}
            onNavigate={handleNavigate}
            onOpenApplicationBill={handleOpenApplicationBill}
            onOpenCustomerProfile={handleOpenCustomerProfile}
            onShowToast={showToast}
          />
        );
      case 'finance-hub':
        return (
          <FinanceEngineHubPage
            currentUser={user}
            onNavigate={handleNavigate}
            onShowToast={showToast}
          />
        );
      case 'chart-of-accounts':
        return (
          <ChartOfAccountsPage
            currentUser={user}
            onShowToast={showToast}
          />
        );
      case 'banking-csp':
        return (
          <BankingAndCspPage
            currentUser={user}
            onShowToast={showToast}
          />
        );
      case 'employees':
        return (
          <PayrollEmployeesPage
            currentUser={user}
            onShowToast={showToast}
          />
        );
      case 'products':
      case 'inventory':
        return (
          <ProductsInventoryPage
            currentUser={user}
            mode={activePage}
            onShowToast={showToast}
          />
        );
      case 'reports':
        return (
          <ReportsDashboardPage
            currentUser={user}
            onNavigate={handleNavigate}
            onQuickOpenReport={(key) => {
              setQuickReportKey(key);
              setActivePage('reports-catalog');
            }}
            onShowToast={showToast}
          />
        );
      case 'reports-catalog':
        return (
          <AllReportsCenterPage
            currentUser={user}
            companyProfile={masterOverview?.companyProfile}
            initialReportKey={quickReportKey}
            onShowToast={showToast}
          />
        );
      case 'reports-analytics':
        return <BusinessAnalyticsPage onShowToast={showToast} />;
      case 'reports-builder':
        return (
          <CustomReportBuilderPage
            companyProfile={masterOverview?.companyProfile}
            onShowToast={showToast}
          />
        );
      case 'reports-scheduler':
        return <ScheduledReportsPage onShowToast={showToast} />;
      case 'reports-archive':
        return <ReportArchiveAuditPage currentUser={user} onShowToast={showToast} />;
      case 'notifications':
        return (
          <NotificationsPage
            notifications={notifications}
            liveDispatches={erpNotifications}
            customers={customers}
            currentUserRole={user.role}
            onMarkAllRead={handleMarkAllRead}
            onMarkNotificationRead={handleMarkNotificationRead}
            onDispatchNotification={handleDispatchNotification}
          />
        );
      case 'master-settings':
        return (
          <MasterSettingsHub
            currentUser={user}
            theme={theme}
            onChangeTheme={handleChangeTheme}
            onChangeLanguage={handleChangeLanguage}
            onNavigate={handleNavigate}
            onOverviewUpdated={(ov) => setMasterOverview(ov)}
            onShowToast={showToast}
          />
        );
      case 'settings':
        return (
          <SettingsPage
            currentUser={user}
            onShowToast={showToast}
          />
        );
      // Phase 02 Security & User Management Routes
      case 'users':
        return (
          <UsersPage
            currentUser={user}
            onNavigate={handleNavigate}
            onInspectProfile={(target) => {
              setInspectedUser({
                ...target,
                avatarInitials: target.fullName
                  .split(' ')
                  .map((p) => p[0])
                  .slice(0, 2)
                  .join('')
                  .toUpperCase(),
              });
              setActivePage('user-profile');
            }}
            onShowToast={showToast}
          />
        );
      case 'add-user':
        return (
          <AddUserPage
            currentUser={user}
            onNavigate={handleNavigate}
            onShowToast={showToast}
          />
        );
      case 'user-profile':
        return (
          <UserProfilePage
            viewer={user}
            targetUser={inspectedUser ?? user}
            onProfileUpdated={(updated) => {
              if (updated.userId === user.userId) {
                setCurrentUser((prev) => (prev ? { ...prev, ...updated } : prev));
                if (
                  !updated.mustChangePassword &&
                  !updated.passwordMigrationRequired &&
                  updated.isFirstLogin !== true
                ) {
                  setAuthReadyForData(true);
                }
              } else {
                setInspectedUser(updated);
              }
            }}
            onShowToast={showToast}
          />
        );
      case 'roles':
        return <RolesPage />;
      case 'permissions':
        return <PermissionsPage currentUser={user} onShowToast={showToast} />;
      case 'registration-requests':
        return <ApprovalsManagementPage mode="requests" currentUser={user} onShowToast={showToast} />;
      case 'approvals':
        return <ApprovalsManagementPage mode="approvals" currentUser={user} onShowToast={showToast} />;
      case 'login-history':
        return <SecurityLogsPage mode="login-history" onShowToast={showToast} />;
      case 'security-logs':
        return <SecurityLogsPage mode="security-logs" onShowToast={showToast} />;
      case 'sessions':
        return (
          <SessionsPage
            onShowToast={showToast}
            onCurrentSessionRevoked={() => {
              void performLogout(
                'Session Revoked',
                'Your active session has been signed out.'
              );
            }}
          />
        );
      case 'security-dashboard':
        return <SecurityDashboardPage currentUser={user} onShowToast={showToast} />;
      case 'device-monitoring':
        return <DeviceMonitoringPage currentUser={user} onShowToast={showToast} />;
      case 'backup-recovery':
        return <BackupRecoveryPage currentUser={user} onShowToast={showToast} />;
      case 'data-recovery':
        return <DataRecoveryPage currentUser={user} onShowToast={showToast} />;
      case 'qa-dashboard':
        return (
          <QaDashboardPage
            currentUser={user}
            onNavigate={handleNavigate}
            onShowToast={showToast}
          />
        );
      case 'qa-workbench':
        return <TestExecutionWorkbenchPage currentUser={user} onShowToast={showToast} />;
      case 'qa-bugs':
        return <BugAndRegressionPage currentUser={user} onShowToast={showToast} />;
      case 'qa-release':
        return <ReleaseUatPage currentUser={user} onShowToast={showToast} />;
      case 'csc-service-categories':
      case 'csc-services':
        return (
          <CscServicesAndRatesPage
            currentUser={user}
            viewMode={activePage === 'csc-service-categories' ? 'categories' : 'sub-services'}
            selectedCategoryId={cscSelectedCategoryId}
            onSelectCategoryId={setCscSelectedCategoryId}
            onNavigate={handleNavigate}
            onOpenAnnapurnaCases={(opts) => {
              setAnnapurnaAutoOpenCreate(Boolean(opts?.openNewCase));
              handleNavigate('annapurna-yojana');
            }}
            onStartOrderForService={(serviceId) => {
              setCscLaunchServiceId(serviceId);
              setActivePage('csc-orders');
            }}
            onShowToast={showToast}
          />
        );
      case 'csc-orders':
        return (
          <CscOrdersPage
            currentUser={user}
            initialServiceId={cscLaunchServiceId}
            onConsumeInitialService={handleConsumeCscService}
            onShowToast={showToast}
          />
        );
      case 'csc-pvc':
        return <PvcPrintingPage currentUser={user} onShowToast={showToast} />;
      case 'csc-grievances':
        return <GrievanceRtiPage currentUser={user} onShowToast={showToast} />;
      case 'csc-schemes':
        return (
          <OfficialSchemesHubPage
            currentUser={user}
            onStartOrderForService={(serviceId) => {
              setCscLaunchServiceId(serviceId);
              setActivePage('csc-orders');
            }}
            onOpenAnnapurnaCases={(opts) => {
              setAnnapurnaAutoOpenCreate(Boolean(opts?.openNewCase));
              handleNavigate('annapurna-yojana');
            }}
            onShowToast={showToast}
          />
        );
      case 'csc-operators':
        return <OperatorControlPage currentUser={user} onShowToast={showToast} />;
      case 'annapurna-yojana':
        return (
          <AnnapurnaYojanaPage
            currentUser={user}
            autoOpenCreate={annapurnaAutoOpenCreate}
            onConsumeAutoOpenCreate={handleConsumeAnnapurnaAutoOpen}
            onShowToast={showToast}
          />
        );
      case 'customer-portal':
        return <CustomerPortalPage currentUser={user} onShowToast={showToast} />;
      default: {
        const moduleConfig = SIDEBAR_NAV_ITEMS.find((n) => n.id === activePage);
        if (!moduleConfig) return null;
        return (
          <ModulePlaceholderPage
            moduleConfig={moduleConfig}
            onNavigate={handleNavigate}
          />
        );
      }
    }
  };

  if (firebaseResetOobCode) {
    return (
      <ErrorBoundary>
        <LanguageProvider language={language} onChangeLanguage={handleChangeLanguage}>
          <LoginPage
            initialUserId={loginPrefillUserId}
            initialSuccessBanner={loginSuccessBanner}
            initialResetOobCode={firebaseResetOobCode}
            onClearResetOobCode={() => {
              if (typeof window !== 'undefined') {
                const url = new URL(window.location.href);
                url.searchParams.delete('mode');
                url.searchParams.delete('oobCode');
                url.searchParams.delete('apiKey');
                url.searchParams.delete('lang');
                window.history.replaceState({}, '', url.pathname + url.search);
              }
              setFirebaseResetOobCode(null);
            }}
            onLoginSuccess={handleLoginSuccess}
            onShowToast={showToast}
          />
          <ToastContainer toasts={toasts} onDismiss={dismissToast} />
        </LanguageProvider>
      </ErrorBoundary>
    );
  }

  if (publicVerifyCustomerId) {
    return (
      <ErrorBoundary>
        <LanguageProvider language={language} onChangeLanguage={handleChangeLanguage}>
          <Suspense fallback={<PageLoadingFallback />}>
            <CustomerVerificationPage
              customerId={publicVerifyCustomerId}
              isAuthenticatedSession={Boolean(currentUser)}
              onExit={() => {
                if (typeof window !== 'undefined') {
                  window.history.replaceState({}, '', '/');
                }
                setPublicVerifyCustomerId(null);
              }}
            />
          </Suspense>
          <ToastContainer toasts={toasts} onDismiss={dismissToast} />
        </LanguageProvider>
      </ErrorBoundary>
    );
  }

  if (publicAppointmentRoute) {
    return (
      <ErrorBoundary>
        <LanguageProvider language={language} onChangeLanguage={handleChangeLanguage}>
          <Suspense fallback={<PageLoadingFallback />}>
            <PublicAppointmentBookingPage
              initialMode={publicAppointmentRoute.mode}
              initialTrackAppointmentId={publicAppointmentRoute.appointmentId}
              initialTrackToken={publicAppointmentRoute.token}
              onExitToPortal={() => {
                if (typeof window !== 'undefined') {
                  window.history.replaceState({}, '', '/');
                }
                setPublicAppointmentRoute(null);
              }}
            />
          </Suspense>
          <ToastContainer toasts={toasts} onDismiss={dismissToast} />
        </LanguageProvider>
      </ErrorBoundary>
    );
  }

  if (authChecking && !currentUser) {
    return (
      <div className="min-h-screen bg-white dark:bg-neutral-950 flex flex-col">
        <div className="h-14 border-b border-neutral-200 dark:border-neutral-800 px-6 flex items-center justify-between">
          <div className="h-5 w-40 rounded bg-neutral-200 dark:bg-neutral-800 animate-pulse" />
          <div className="h-7 w-24 rounded bg-neutral-200 dark:bg-neutral-800 animate-pulse" />
        </div>
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="w-full max-w-md space-y-4">
            <div className="h-8 w-56 rounded bg-neutral-200 dark:bg-neutral-800 animate-pulse mx-auto" />
            <div className="h-64 w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/60 p-6 space-y-4 animate-pulse">
              <div className="h-4 w-1/3 rounded bg-neutral-200 dark:bg-neutral-800" />
              <div className="h-10 w-full rounded bg-neutral-200 dark:bg-neutral-800" />
              <div className="h-10 w-full rounded bg-neutral-200 dark:bg-neutral-800" />
              <div className="h-10 w-full rounded bg-neutral-300 dark:bg-neutral-700" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <ErrorBoundary>
      <LanguageProvider language={language} onChangeLanguage={handleChangeLanguage}>
        {!currentUser ? (
          <LoginPage
            initialUserId={loginPrefillUserId}
            initialSuccessBanner={loginSuccessBanner}
            onLoginSuccess={handleLoginSuccess}
            onShowToast={showToast}
          />
        ) : currentUser.mustChangePassword ||
          currentUser.passwordMigrationRequired ||
          currentUser.isFirstLogin === true ? (
          <ForcePasswordChangeGate
            user={currentUser}
            onCompleteRelogin={(signedUserId) => {
              clearClientAuthSessionStorage();
              setActiveServerApiSession({ authenticated: false });
              setCustomerCacheSession({ authenticated: false });
              setRuntimeSyncSession({ authenticated: false });
              clearCustomerLocalCache();
              void clearBrowserRuntimeSnapshot();
              wipeSensitiveUiState();
              void signOutFirebase().catch(() => {});
              authChannelRef.current?.postMessage({ type: 'LOGOUT' });
              emitCrossTabAuthEvent('LOGOUT');
              setCsrfToken(null);
              setAuthToken(null);
              setCurrentUser(null);
              setAuthReadyForData(false);
              setAuthChecking(false);
              setSessionExpiresAt(null);
              setSessionRememberMe(false);
              setLogoutConfirmOpen(false);
              setLoginPrefillUserId(signedUserId);
              setLoginSuccessBanner(
                'Password successfully changed! You have been signed out automatically. Sign in again using your new password.'
              );
            }}
            onRequestLogout={() => setLogoutConfirmOpen(true)}
            onShowToast={showToast}
          />
        ) : (
          <Suspense fallback={<PageLoadingFallback />}>
            <DashboardLayout
              activePage={activePage}
              user={currentUser}
              customers={customers}
              applications={applications}
              transactions={transactions}
              notifications={notifications}
              mobileMenuOpen={mobileMenuOpen}
              theme={theme}
              logoSrc={masterOverview?.companyProfile.logoUrl}
              sessionExpiresAt={sessionExpiresAt}
              sessionRememberMe={sessionRememberMe}
              onChangeTheme={handleChangeTheme}
              onChangeLanguage={handleChangeLanguage}
              onSetMobileMenuOpen={setMobileMenuOpen}
              onNavigate={handleNavigate}
              onOpenQuickCreate={handleOpenQuickCreate}
              onSelectApplication={setSelectedApplication}
              onMarkAllRead={handleMarkAllRead}
              onRequestLogout={() => setLogoutConfirmOpen(true)}
            >
              {workspaceLoadError && (
                <div
                  role="alert"
                  className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 dark:border-red-900/70 bg-red-50 dark:bg-red-950/40 px-4 py-2.5 text-sm text-red-800 dark:text-red-200"
                >
                  <span>
                    <strong className="font-semibold">Workspace Sync Alert:</strong> {workspaceLoadError}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void loadPhase03Workspace(currentUser.role)}
                      className="rounded border border-red-300 dark:border-red-800 bg-white dark:bg-neutral-900 px-2.5 py-1 text-xs font-medium text-red-700 dark:text-red-200 hover:bg-red-100 dark:hover:bg-red-900/50"
                    >
                      Retry
                    </button>
                    <button
                      type="button"
                      onClick={() => setWorkspaceLoadError(null)}
                      className="rounded px-2 py-1 text-xs text-red-600 dark:text-red-300 hover:underline"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}
              <Suspense fallback={<PageLoadingFallback />}>
                {renderPage(currentUser)}
              </Suspense>
            </DashboardLayout>
          </Suspense>
        )}

        {quickCreateOpen && (
          <Suspense fallback={null}>
            <QuickCreateModal
              isOpen={quickCreateOpen}
              mode={quickCreateMode}
              customers={customers}
              onClose={() => setQuickCreateOpen(false)}
              onCreateCustomer={handleCreateCustomer}
              onCreateApplication={handleCreateApplication}
            />
          </Suspense>
        )}

        {selectedApplication && (
          <Suspense fallback={null}>
            <ApplicationDetailModal
              application={selectedApplication}
              onClose={() => setSelectedApplication(null)}
              onUpdateStatus={handleUpdateApplicationStatus}
              onOpenApplicationBill={handleOpenApplicationBill}
            />
          </Suspense>
        )}

        <ConfirmDialog
          isOpen={logoutConfirmOpen}
          onClose={() => {
            if (!loggingOut) setLogoutConfirmOpen(false);
          }}
          onConfirm={handleLogout}
          loading={loggingOut}
          title="Sign out of MUN COMPUTER?"
          description="Your active HTTP-only server authentication session will be signed out immediately across open tabs."
          confirmLabel="Sign Out"
          variant="primary"
        />

        <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      </LanguageProvider>
    </ErrorBoundary>
  );
}

interface ForcePasswordChangeGateProps {
  user: UserProfile;
  onCompleteRelogin: (userId: string) => void;
  onRequestLogout: () => void;
  onShowToast: (
    type: 'success' | 'error' | 'info',
    title: string,
    description?: string
  ) => void;
}

const ForcePasswordChangeGate: React.FC<ForcePasswordChangeGateProps> = ({
  user,
  onCompleteRelogin,
  onRequestLogout,
  onShowToast,
}) => {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [changedSuccess, setChangedSuccess] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completedLogoutRef = useRef(false);

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current);
    };
  }, []);

  const triggerRelogin = useCallback(() => {
    if (completedLogoutRef.current) return;
    completedLogoutRef.current = true;
    if (redirectTimerRef.current) {
      clearTimeout(redirectTimerRef.current);
      redirectTimerRef.current = null;
    }
    onCompleteRelogin(user.userId);
  }, [onCompleteRelogin, user.userId]);

  const cleanNewCheck = newPassword.trim();
  const cleanCurrentCheck = currentPassword.trim();
  const cleanConfirmCheck = confirmPassword.trim();
  const policyChecks = [
    { label: 'At least 12 characters', passed: cleanNewCheck.length >= 12 },
    { label: 'Uppercase letter (A-Z)', passed: /[A-Z]/.test(cleanNewCheck) },
    { label: 'Lowercase letter (a-z)', passed: /[a-z]/.test(cleanNewCheck) },
    { label: 'Number (0-9)', passed: /\d/.test(cleanNewCheck) },
    { label: 'Special character (!@#$...)', passed: /[^A-Za-z0-9]/.test(cleanNewCheck) },
    {
      label: 'Different from initial password',
      passed: Boolean(cleanNewCheck && cleanCurrentCheck && cleanNewCheck !== cleanCurrentCheck),
    },
    {
      label: 'Matches confirmation password',
      passed: Boolean(cleanNewCheck && cleanConfirmCheck && cleanNewCheck === cleanConfirmCheck),
    },
  ];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || changedSuccess) return;
    setErrorMsg(null);
    const cleanCurrent = currentPassword.trim();
    const cleanNew = newPassword.trim();
    const cleanConfirm = confirmPassword.trim();
    if (!cleanCurrent) {
      setErrorMsg('Enter your current password.');
      return;
    }
    if (
      cleanNew.length < 12 ||
      !/[A-Z]/.test(cleanNew) ||
      !/[a-z]/.test(cleanNew) ||
      !/\d/.test(cleanNew) ||
      !/[^A-Za-z0-9]/.test(cleanNew)
    ) {
      setErrorMsg(
        'New password must be at least 12 characters and include uppercase, lowercase, number, and symbol.'
      );
      return;
    }
    if (cleanNew === cleanCurrent) {
      setErrorMsg('New password must be different from your current password.');
      return;
    }
    if (cleanNew !== cleanConfirm) {
      setErrorMsg('New password and confirmation do not match.');
      return;
    }

    setSubmitting(true);
    try {
      await changeUserPasswordInFirestore(user.userId, cleanCurrent, cleanNew);
      await revokeActiveFirestoreSession();

      setCsrfToken(null);
      setAuthToken(null);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setChangedSuccess(true);
      onShowToast(
        'success',
        'Password Successfully Changed',
        'Signing out automatically. Please log in again with your new password.'
      );
      redirectTimerRef.current = setTimeout(() => {
        triggerRelogin();
      }, 1100);
    } catch (err) {
      const msg = extractFriendlyErrorMessage(err, 'Unable to update password.');
      setErrorMsg(msg);
      onShowToast('error', 'Password Change Failed', msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-neutral-50 dark:bg-neutral-950 flex flex-col justify-center py-10 px-4 sm:px-6 lg:px-8">
      <div className="sm:mx-auto sm:w-full sm:max-w-md">
        <div className="flex justify-center">
          <BrandLogo size="lg" className="justify-center" />
        </div>
        <h1 className="mt-5 text-center text-2xl font-bold tracking-tight text-neutral-950 dark:text-white">
          First-Login Password Update Required
        </h1>
        <p className="mt-1.5 text-center text-xs text-neutral-500 dark:text-neutral-400">
          Account <span className="font-mono font-semibold">{user.userId}</span> must set a strong new password and sign in again before accessing the ERP dashboard.
        </p>
      </div>

      <div className="mt-6 sm:mx-auto sm:w-full sm:max-w-md">
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl shadow-sm p-6 sm:p-8">
          {errorMsg && (
            <div
              role="alert"
              className="mb-5 p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-start gap-2"
            >
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {changedSuccess ? (
            <div className="space-y-4 text-center py-2">
              <div className="mx-auto h-12 w-12 rounded-full bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 flex items-center justify-center text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-neutral-950 dark:text-white">
                  Password Successfully Changed
                </h2>
                <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-300">
                  Your new password has been saved and previous sessions have been revoked. Returning to the login screen automatically...
                </p>
              </div>
              <Button
                type="button"
                variant="primary"
                className="w-full justify-center"
                onClick={triggerRelogin}
              >
                Return to Login Now
              </Button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                  Current Password
                </label>
                <div className="relative">
                  <Lock className="h-4 w-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type={showCurrent ? 'text' : 'password'}
                    name="current-password"
                    autoComplete="current-password"
                    required
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="Enter your initial/current password"
                    className="w-full h-10 pl-9 pr-10 text-sm bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-lg focus:outline-none focus:border-neutral-950 dark:focus:border-white"
                  />
                  <button
                    type="button"
                    aria-label={showCurrent ? 'Hide current password' : 'Show current password'}
                    onClick={() => setShowCurrent((prev) => !prev)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 cursor-pointer"
                  >
                    {showCurrent ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                  New Strong Password
                </label>
                <div className="relative">
                  <KeyRound className="h-4 w-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type={showNew ? 'text' : 'password'}
                    name="new-password"
                    autoComplete="new-password"
                    required
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="12+ chars (A-Z, a-z, 0-9, symbol)"
                    className="w-full h-10 pl-9 pr-10 text-sm bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-lg focus:outline-none focus:border-neutral-950 dark:focus:border-white"
                  />
                  <button
                    type="button"
                    aria-label={showNew ? 'Hide new password' : 'Show new password'}
                    onClick={() => setShowNew((prev) => !prev)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 cursor-pointer"
                  >
                    {showNew ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                  Confirm New Password
                </label>
                <div className="relative">
                  <KeyRound className="h-4 w-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type={showConfirm ? 'text' : 'password'}
                    name="confirm-new-password"
                    autoComplete="new-password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter new password"
                    className="w-full h-10 pl-9 pr-10 text-sm bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-lg focus:outline-none focus:border-neutral-950 dark:focus:border-white"
                  />
                  <button
                    type="button"
                    aria-label={showConfirm ? 'Hide confirm password' : 'Show confirm password'}
                    onClick={() => setShowConfirm((prev) => !prev)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 cursor-pointer"
                  >
                    {showConfirm ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div className="p-3 rounded-lg bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-1.5">
                <p className="text-[11px] font-semibold text-neutral-700 dark:text-neutral-300">
                  Password Security Policy (Last 5 Passwords Blocked)
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
                  {policyChecks.map((rule) => (
                    <div
                      key={rule.label}
                      className={`flex items-center gap-1.5 text-[11px] ${
                        rule.passed
                          ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                          : 'text-neutral-500 dark:text-neutral-400'
                      }`}
                    >
                      <Check
                        className={`h-3.5 w-3.5 shrink-0 ${
                          rule.passed ? 'opacity-100' : 'opacity-35'
                        }`}
                      />
                      <span>{rule.label}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="pt-1 space-y-2.5">
                <Button
                  type="submit"
                  variant="primary"
                  className="w-full justify-center"
                  loading={submitting}
                >
                  Save New Password &amp; Sign Out
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="w-full justify-center"
                  onClick={onRequestLogout}
                  icon={<LogOut className="h-4 w-4" />}
                >
                  Sign Out
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
