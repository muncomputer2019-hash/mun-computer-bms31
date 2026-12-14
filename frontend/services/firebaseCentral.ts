/**
 * Centralized Firebase Service Layer for MUN COMPUTER ERP.
 * Aggregates initialized Firebase App, Email/Password Authentication,
 * Cloud Firestore, Cloud Storage, real-time synchronization monitors,
 * and module CRUD/subscription exports across every ERP module.
 */

export {
  auth,
  db,
  storage,
  firebaseApp,
  firebaseInitError,
  resolvedFirebaseConfig,
  isFirebaseConfigured,
  isFirebaseStorageConfigured,
  hasActiveCloudAuth,
  hasSignedInFirebaseAccount,
  hasVerifiedFirebaseUser,
  isFirebaseEmailVerified,
  ensureBrowserLocalPersistence,
  waitForFirebaseAuthReady,
  signInFirebaseWithEmailPassword,
  signOutFirebase,
  sendFirebasePasswordResetLink,
  sendCurrentUserEmailVerification,
  reloadCurrentFirebaseUser,
  provisionFirebaseEmailUserWithoutSwitchingSession,
  updateFirebaseUserPasswordAndProfile,
  syncFirstLoginOrProfileFirebasePassword,
  testConnection,
  OperationType,
  handleFirestoreError,
  extractFirebaseErrorCode,
  extractFriendlyErrorMessage,
  isRetryableFirestoreError,
  getFirebaseRuntimeDiagnostics,
} from './firebase';

export {
  useCloudSync,
  getCloudSyncSnapshot,
  initCloudSyncMonitor,
  connectCloudDatabaseInteractive,
  runCloudWrite,
  runStrictCloudWrite,
  runStrictCloudWriteWithRetry,
  useModuleSyncState,
  reportModuleSyncState,
  reportModuleSyncError,
  ensureFirestoreUserProfile,
} from './cloudSync';

// Users & Sessions (Admin, Manager, Staff, Auditor, Customer Portal)
export {
  subscribeUsersFromFirestore,
  subscribeCurrentUserFromFirestore,
  createUserInFirestore,
  updateUserStatusInFirestore,
  updateUserProfileInFirestore,
  changeUserPasswordInFirestore,
  adminSetUserPasswordInFirestore,
  verifyUserCredentialsInFirestore,
  restoreActiveFirestoreSession,
  revokeActiveFirestoreSession,
} from './usersFirestore';

// Customers CRM
export {
  saveNewCustomerToFirestore,
  saveCustomerToFirestore,
  deleteCustomerFromFirestore,
  subscribeCustomersFromFirestore,
  subscribeCustomerByIdFromFirestore,
  recoverAllCustomersFromCloud,
} from './customerFirestore';

// Dashboard, Applications, Payments, Expenses, Refunds, Daily Cash, Products, Payroll, Feedback, Settings
export {
  saveApplicationToFirestore,
  subscribeApplicationsFromFirestore,
  savePaymentToFirestore,
  subscribePaymentsFromFirestore,
  saveExpenseToFirestore,
  subscribeExpensesFromFirestore,
  saveRefundToFirestore,
  subscribeRefundsFromFirestore,
  saveDailyCashToFirestore,
  subscribeDailyCashFromFirestore,
  saveProductToFirestore,
  subscribeProductsFromFirestore,
  saveEmployeeToFirestore,
  subscribeEmployeesFromFirestore,
  savePayrollRunToFirestore,
  subscribePayrollRunsFromFirestore,
  saveFeedbackToFirestore,
  subscribeFeedbacksFromFirestore,
  saveMasterSettingsToFirestore,
  subscribeMasterSettingsFromFirestore,
} from './erpFirestore';

// Invoices, Receipts, Deliveries, Income & Attendance Ledger
export {
  saveInvoiceToFirestore,
  subscribeInvoicesFromFirestore,
  saveReceiptToFirestore,
  subscribeReceiptsFromFirestore,
  saveDeliveryRecordToFirestore,
  subscribeDeliveryRecordsFromFirestore,
  saveIncomeToFirestore,
  subscribeIncomeFromFirestore,
  saveAttendanceToFirestore,
  subscribeAttendanceFromFirestore,
} from './erpLedgerFirestore';

// CSC Digital Service Center, Cyber Cafe, PVC, Grievances, RTI & Complaints
export {
  saveCscOrderToFirestore,
  subscribeCscOrdersFromFirestore,
  savePvcOrderToFirestore,
  subscribePvcOrdersFromFirestore,
  saveCscGrievanceToFirestore,
  subscribeCscGrievancesFromFirestore,
  saveCscDocumentToFirestore,
  subscribeCscDocumentsFromFirestore,
  subscribeCscOverridesFromFirestore,
  subscribePvcSlabsFromFirestore,
} from './cscFirestore';

// Banking, Financial Engine & Reports
export {
  FINANCE_COLLECTIONS,
  saveFinanceRecordToFirestore,
  deleteFinanceRecordFromFirestore,
  subscribeFinanceCollectionFromFirestore,
} from './financeFirestore';
export {
  saveReportTemplateToFirestore,
  subscribeReportTemplatesFromFirestore,
  saveReportArchiveToFirestore,
  subscribeReportArchivesFromFirestore,
  saveReportScheduleToFirestore,
  subscribeReportSchedulesFromFirestore,
  saveReportAuditLogToFirestore,
  subscribeReportAuditLogsFromFirestore,
} from './reportFirestore';

// Appointments & Services Catalog
export {
  saveAppointmentToFirestore,
  deleteAppointmentFromFirestore,
  subscribeAppointmentsFromFirestore,
} from './appointmentFirestore';
export {
  saveServiceCategoryToFirestore,
  saveServiceSubcategoryToFirestore,
  saveServiceToFirestore,
} from './servicesFirestore';

// Rewards, Scratch Cards, Referrals & Wallet Ledger
export {
  saveRewardSettingsToFirestore,
  saveScratchCardToFirestore,
  saveReferralEarningToFirestore,
  appendRewardLedgerToFirestore,
  appendRewardAuditToFirestore,
  subscribeRewardSettingsFromFirestore,
  subscribeRewardScratchCardsFromFirestore,
  subscribeRewardReferralEarningsFromFirestore,
  subscribeRewardLedgerFromFirestore,
} from './rewardsFirestore';

// Safe Additive Local Data Migration
export { runSafeAdditiveLocalMigration } from './localMigrationService';
