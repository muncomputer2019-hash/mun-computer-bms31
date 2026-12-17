export type Fast2SmsTemplatePurpose =
  | 'SERVICE_REQUEST'
  | 'LOGIN_OTP'
  | 'ACCOUNT_REGISTRATION'
  | 'PASSWORD_CHANGED'
  | 'TASK_COMPLETED'
  | 'PAYMENT_RECEIVED'
  | 'PORTAL_LOGIN_OTP';

export const FAST2SMS_TEMPLATE_PURPOSES: ReadonlyArray<{
  key: Fast2SmsTemplatePurpose;
  label: string;
}> = [
  { key: 'SERVICE_REQUEST', label: 'Service Request Registration' },
  { key: 'LOGIN_OTP', label: 'Login OTP Verification' },
  { key: 'ACCOUNT_REGISTRATION', label: 'Account Registration / User ID' },
  { key: 'PASSWORD_CHANGED', label: 'Password Change Notification' },
  { key: 'TASK_COMPLETED', label: 'Task Completion Notice' },
  { key: 'PAYMENT_RECEIVED', label: 'Payment Received Confirmation' },
  { key: 'PORTAL_LOGIN_OTP', label: 'Portal Login OTP' },
];

export const FAST2SMS_TEMPLATE_ENV_KEYS: Record<Fast2SmsTemplatePurpose, readonly string[]> = {
  SERVICE_REQUEST: [
    'FAST2SMS_TEMPLATE_ID_SERVICE_REQUEST',
    'FAST2SMS_TPL_SERVICE_REG',
    'FAST2SMS_TPL_SERVICE_REQUEST',
  ],
  LOGIN_OTP: [
    'FAST2SMS_TEMPLATE_ID_LOGIN_OTP',
    'FAST2SMS_TPL_LOGIN_OTP',
    'FAST2SMS_TEMPLATE_ID',
  ],
  ACCOUNT_REGISTRATION: [
    'FAST2SMS_TEMPLATE_ID_ACCOUNT_REGISTRATION',
    'FAST2SMS_TPL_ACCOUNT_REGISTRATION',
    'FAST2SMS_TPL_ACCOUNT_REG',
  ],
  PASSWORD_CHANGED: [
    'FAST2SMS_TEMPLATE_ID_PASSWORD_CHANGED',
    'FAST2SMS_TPL_PASSWORD_CHANGED',
    'FAST2SMS_TPL_PWD_CHANGED',
  ],
  TASK_COMPLETED: [
    'FAST2SMS_TEMPLATE_ID_TASK_COMPLETED',
    'FAST2SMS_TPL_TASK_DONE',
    'FAST2SMS_TPL_TASK_COMPLETED',
  ],
  PAYMENT_RECEIVED: [
    'FAST2SMS_TEMPLATE_ID_PAYMENT_RECEIVED',
    'FAST2SMS_TPL_PAYMENT_REC',
    'FAST2SMS_TPL_PAYMENT_RECEIVED',
  ],
  PORTAL_LOGIN_OTP: [
    'FAST2SMS_TEMPLATE_ID_PORTAL_LOGIN_OTP',
    'FAST2SMS_TPL_PORTAL_LOGIN_OTP',
    'FAST2SMS_TPL_PORTAL_OTP',
  ],
};

export function cleanFast2SmsTemplateId(raw?: string): string {
  let val = String(raw || '').trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

export function resolveFast2SmsEnvTemplateId(purpose: Fast2SmsTemplatePurpose): string {
  const keys = FAST2SMS_TEMPLATE_ENV_KEYS[purpose] || [];
  for (const envKey of keys) {
    const val = cleanFast2SmsTemplateId(process.env[envKey]);
    if (val) return val;
  }
  return '';
}

export function resolveFast2SmsEnvDefaultTemplateId(): string {
  for (const envKey of [
    'FAST2SMS_TEMPLATE_ID',
    'FAST2SMS_TEMPLATE_ID_LOGIN_OTP',
    'FAST2SMS_TPL_LOGIN_OTP',
  ]) {
    const val = cleanFast2SmsTemplateId(process.env[envKey]);
    if (val) return val;
  }
  return '';
}

export interface DefaultFast2SmsGatewayConfig {
  apiKey: string;
  route: 'dlt' | 'dlt_manual' | 'otp' | 'q';
  senderId: string;
  templateId: string;
  templates: Record<Fast2SmsTemplatePurpose, string>;
}

/**
 * Legacy sealed credential fallback has been intentionally removed.
 * Fast2SMS credentials must be configured via server environment variables
 * (FAST2SMS_API_KEY, FAST2SMS_SENDER_ID, FAST2SMS_TEMPLATE_ID, FAST2SMS_TPL_*) or
 * encrypted Master Settings -> API Integrations in Firestore.
 */
export function getDefaultFast2SmsGatewayConfig(): DefaultFast2SmsGatewayConfig | null {
  return null;
}
