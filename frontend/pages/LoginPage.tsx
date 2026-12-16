import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  User,
} from 'lucide-react';
import QRCode from 'qrcode';
import { BRAND } from '../assets/brand';
import { BrandLogo } from '../components/BrandLogo';
import { ToastMessage, UserProfile } from '../modules/types';
import {
  confirmFirebasePasswordReset,
  verifyFirebasePasswordResetOobCode,
} from '../services/firebase';
import {
  SecurityApiError,
  securityRequest,
  setAuthToken,
  setCsrfToken,
} from '../services/securityApi';

export interface LoginPageProps {
  initialUserId?: string;
  initialSuccessBanner?: string | null;
  initialResetOobCode?: string | null;
  onClearResetOobCode?: () => void;
  onLoginSuccess: (
    user: UserProfile,
    permissions: Record<string, boolean>,
    sessionMeta?: { expiresAt?: string; rememberMe?: boolean }
  ) => void;
  onShowToast?: (
    type: ToastMessage['type'],
    title: string,
    description?: string
  ) => void;
}

type AuthStep =
  | 'LOGIN'
  | 'TOTP'
  | 'RECOVERY_CODES'
  | 'DEVICE_PENDING'
  | 'FORGOT_PASSWORD'
  | 'OOB_RESET';

interface CaptchaChallengeData {
  provider?: string;
  siteKey?: string;
  challengeId: string;
  svg: string;
  questionHint?: string;
}

interface PendingDeviceInfo {
  deviceId: string;
  deviceName?: string;
  browserInfo?: string;
  osInfo?: string;
  quotaExceeded?: boolean;
  approvedDeviceCount?: number;
  maxApprovedDevices?: number;
}

interface PendingLoginResult {
  user: UserProfile;
  permissions: Record<string, boolean>;
  expiresAt?: string;
  rememberMe: boolean;
}

function resolveCaptchaImageSrc(rawSvg: string): string {
  const trimmed = rawSvg.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:')) return trimmed;
  return `data:image/svg+xml;utf8,${encodeURIComponent(trimmed)}`;
}

function buildTotpOtpauthUri(
  secret: string,
  accountId: string,
  issuer = 'MUN COMPUTER'
): string {
  const cleanSecret = secret.trim().replace(/\s+/g, '').toUpperCase();
  const cleanAccount = accountId.trim() || 'User';
  const cleanIssuer = issuer.trim() || 'MUN COMPUTER';
  return `otpauth://totp/${encodeURIComponent(cleanIssuer)}:${encodeURIComponent(cleanAccount)}?secret=${encodeURIComponent(cleanSecret)}&issuer=${encodeURIComponent(cleanIssuer)}&algorithm=SHA1&digits=6&period=30`;
}

export const LoginPage: React.FC<LoginPageProps> = ({
  initialUserId = '',
  initialSuccessBanner = null,
  initialResetOobCode = null,
  onClearResetOobCode,
  onLoginSuccess,
  onShowToast,
}) => {
  const [step, setStep] = useState<AuthStep>(
    initialResetOobCode ? 'OOB_RESET' : 'LOGIN'
  );
  const [userId, setUserId] = useState(initialUserId);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);

  // Server 4-layer challenge tracking (Layer 1 -> ch1., Layer 2 -> ch2., Layer 3 -> ch3.)
  const [ch1ChallengeId, setCh1ChallengeId] = useState('');
  const [ch1CredSignature, setCh1CredSignature] = useState('');
  const [otpChallengeId, setOtpChallengeId] = useState('');
  const [totpChallengeId, setTotpChallengeId] = useState('');

  // CAPTCHA (preloaded dynamically for Layer 2)
  const [captcha, setCaptcha] = useState<CaptchaChallengeData | null>(null);
  const [captchaLoading, setCaptchaLoading] = useState(false);
  const [captchaAnswer, setCaptchaAnswer] = useState('');

  // SMS OTP (Layer 3)
  const [maskedMobile, setMaskedMobile] = useState('');
  const [smsOtp, setSmsOtp] = useState('');
  const [sandboxOtpPreview, setSandboxOtpPreview] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [sendingOtp, setSendingOtp] = useState(false);
  const smsOtpInputRef = useRef<HTMLInputElement | null>(null);

  // Google Authenticator TOTP (Layer 4)
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCodeInput, setRecoveryCodeInput] = useState('');
  const [useRecoveryMode, setUseRecoveryMode] = useState(false);
  const [totpSetup, setTotpSetup] = useState<{
    otpauthUri?: string;
    qrCodeDataUrl?: string;
    manualSecret?: string;
    accountLabel?: string;
    issuer?: string;
  } | null>(null);

  const [generatedRecoveryCodes, setGeneratedRecoveryCodes] = useState<string[]>([]);
  const [pendingLogin, setPendingLogin] = useState<PendingLoginResult | null>(null);
  const [pendingDevice, setPendingDevice] = useState<PendingDeviceInfo | null>(null);

  // Forgot password (OTP + TOTP) state
  const [forgotUserId, setForgotUserId] = useState(initialUserId);
  const [forgotChallengeId, setForgotChallengeId] = useState('');
  const [forgotMaskedMobile, setForgotMaskedMobile] = useState('');
  const [forgotTotpRequired, setForgotTotpRequired] = useState(false);
  const [forgotOtp, setForgotOtp] = useState('');
  const [forgotTotpCode, setForgotTotpCode] = useState('');
  const [forgotSandboxOtp, setForgotSandboxOtp] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);

  // OOB password reset state
  const [oobEmail, setOobEmail] = useState('');
  const [oobVerifying, setOobVerifying] = useState(Boolean(initialResetOobCode));
  const [oobNewPassword, setOobNewPassword] = useState('');
  const [oobConfirmPassword, setOobConfirmPassword] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(initialSuccessBanner);

  const loadCaptcha = useCallback(async (clearError = false) => {
    if (clearError) setErrorMsg(null);
    setCaptchaLoading(true);
    try {
      const res = await securityRequest<CaptchaChallengeData>('/api/auth/captcha');
      setCaptcha(res.data);
      setCaptchaAnswer('');
    } catch (err) {
      const msg =
        err instanceof SecurityApiError || err instanceof Error
          ? err.message
          : 'Unable to load security CAPTCHA.';
      setErrorMsg(msg);
    } finally {
      setCaptchaLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initialResetOobCode) {
      void loadCaptcha(false);
    }
  }, [initialResetOobCode, loadCaptcha]);

  useEffect(() => {
    if (initialUserId) {
      setUserId(initialUserId);
      setForgotUserId(initialUserId);
    }
  }, [initialUserId]);

  useEffect(() => {
    if (initialSuccessBanner) {
      setSuccessMsg(initialSuccessBanner);
    }
  }, [initialSuccessBanner]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  useEffect(() => {
    if (!initialResetOobCode) return;
    let active = true;
    setStep('OOB_RESET');
    setOobVerifying(true);
    setErrorMsg(null);
    verifyFirebasePasswordResetOobCode(initialResetOobCode)
      .then((email) => {
        if (!active) return;
        setOobEmail(email);
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Invalid or expired password reset link.'
        );
      })
      .finally(() => {
        if (active) setOobVerifying(false);
      });
    return () => {
      active = false;
    };
  }, [initialResetOobCode]);

  useEffect(() => {
    if (step !== 'TOTP' || !totpSetup || totpSetup.qrCodeDataUrl) return;
    const issuer = totpSetup.issuer || 'MUN COMPUTER';
    const accountId = totpSetup.accountLabel || userId.trim() || 'User';
    const uri =
      totpSetup.otpauthUri ||
      (totpSetup.manualSecret
        ? buildTotpOtpauthUri(totpSetup.manualSecret, accountId, issuer)
        : '');
    if (!uri) return;
    let active = true;
    void QRCode.toDataURL(uri, { width: 200, margin: 1 })
      .then((dataUrl) => {
        if (!active) return;
        setTotpSetup((prev) =>
          prev && !prev.qrCodeDataUrl
            ? { ...prev, otpauthUri: prev.otpauthUri || uri, qrCodeDataUrl: dataUrl }
            : prev
        );
      })
      .catch(() => {
        // Manual setup key remains available if canvas QR generation fails
      });
    return () => {
      active = false;
    };
  }, [step, totpSetup, userId]);

  const handleIdentifierOrPasswordChange = (
    nextUserId: string,
    nextPassword: string,
    nextRemember: boolean
  ) => {
    const nextSig = `${nextUserId.trim()}\n${nextPassword.trim()}\n${String(nextRemember)}`;
    if (ch1CredSignature && nextSig !== ch1CredSignature) {
      setCh1ChallengeId('');
      setCh1CredSignature('');
      setOtpChallengeId('');
      setMaskedMobile('');
      setSandboxOtpPreview(null);
      setSmsOtp('');
    }
  };

  /**
   * Executes Layer 1 (/api/auth/login-credentials) -> Layer 2 (/api/auth/verify-captcha)
   * or /api/auth/resend-otp if an active SMS OTP challenge is already issued.
   */
  const handleSendOtpFlow = async () => {
    if (sendingOtp || submitting) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    // Resend flow when Layer 2 already passed and an OTP challenge is active
    if (otpChallengeId) {
      if (resendCooldown > 0) {
        setErrorMsg(`Please wait ${resendCooldown}s before requesting another OTP.`);
        return;
      }
      setSendingOtp(true);
      try {
        const res = await securityRequest<{
          challengeId?: string;
          maskedMobile?: string;
          resendCooldownSeconds?: number;
          sandboxOtpPreview?: string;
        }>('/api/auth/resend-otp', {
          method: 'POST',
          body: JSON.stringify({ challengeId: otpChallengeId }),
        });
        if (res.data.challengeId) setOtpChallengeId(res.data.challengeId);
        if (res.data.maskedMobile) setMaskedMobile(res.data.maskedMobile);
        setSandboxOtpPreview(res.data.sandboxOtpPreview ?? null);
        setResendCooldown(res.data.resendCooldownSeconds ?? 60);
        setSuccessMsg('A new SMS OTP has been dispatched to your registered mobile.');
        smsOtpInputRef.current?.focus();
      } catch (err) {
        setErrorMsg(
          err instanceof SecurityApiError || err instanceof Error
            ? err.message
            : 'Unable to resend OTP.'
        );
      } finally {
        setSendingOtp(false);
      }
      return;
    }

    const cleanId = userId.trim();
    const cleanPwd = password.trim();
    const cleanCaptcha = captchaAnswer.trim();

    if (!cleanId || !cleanPwd) {
      setErrorMsg('User ID and Password are required.');
      return;
    }
    if (!captcha?.challengeId || !cleanCaptcha) {
      setErrorMsg('Enter the 5-character security CAPTCHA code before requesting SMS OTP.');
      return;
    }

    const credSignature = `${cleanId}\n${cleanPwd}\n${String(rememberMe)}`;
    setSendingOtp(true);
    try {
      let activeCh1Id = ch1ChallengeId;
      if (!activeCh1Id || ch1CredSignature !== credSignature) {
        const credRes = await securityRequest<{
          challengeId: string;
          nextStep: string;
          userId: string;
          captcha: CaptchaChallengeData;
        }>('/api/auth/login-credentials', {
          method: 'POST',
          timeoutMs: 15000,
          body: JSON.stringify({
            userId: cleanId,
            password: cleanPwd,
            rememberMe,
          }),
        });
        activeCh1Id = credRes.data.challengeId;
        setCh1ChallengeId(activeCh1Id);
        setCh1CredSignature(credSignature);
      }

      const capRes = await securityRequest<{
        challengeId: string;
        nextStep: string;
        maskedMobile: string;
        resendCooldownSeconds?: number;
        sandboxOtpPreview?: string;
      }>('/api/auth/verify-captcha', {
        method: 'POST',
        timeoutMs: 15000,
        body: JSON.stringify({
          challengeId: activeCh1Id,
          captchaId: captcha.challengeId,
          captchaAnswer: cleanCaptcha,
        }),
      });

      setCh1ChallengeId('');
      setOtpChallengeId(capRes.data.challengeId);
      setMaskedMobile(capRes.data.maskedMobile || '');
      setSandboxOtpPreview(capRes.data.sandboxOtpPreview || null);
      setResendCooldown(capRes.data.resendCooldownSeconds ?? 60);
      setSmsOtp('');
      setSuccessMsg(
        'OTP sent to your registered mobile number.'
      );
      setTimeout(() => {
        smsOtpInputRef.current?.focus();
      }, 40);
    } catch (err) {
      if (err instanceof SecurityApiError) {
        const nextCaptcha = (err.data as { captcha?: CaptchaChallengeData } | undefined)?.captcha;
        if (nextCaptcha) {
          setCaptcha(nextCaptcha);
          setCaptchaAnswer('');
        }
        // If challenge was rejected as consumed/expired, clear cached ch1ChallengeId cleanly
        if (err.status === 401 || err.status === 403) {
          setCh1ChallengeId('');
          setCh1CredSignature('');
        }
        setErrorMsg(err.message);
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to verify credentials and send OTP.');
      }
    } finally {
      setSendingOtp(false);
    }
  };

  /**
   * Main CTA ("Continue"):
   * - If SMS OTP has not been sent yet, runs Send OTP flow (Layers 1 + 2).
   * - Once SMS OTP challenge is issued, verifies Layer 3 (/api/auth/verify-sms-otp)
   *   and transitions to Layer 4 Google Authenticator TOTP.
   */
  const handleMainLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || sendingOtp) return;

    if (!otpChallengeId) {
      await handleSendOtpFlow();
      return;
    }

    setErrorMsg(null);
    const cleanOtp = smsOtp.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleanOtp)) {
      setErrorMsg('Enter the 6-digit SMS OTP sent to your registered mobile.');
      smsOtpInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    try {
      const res = await securityRequest<{
        challengeId: string;
        nextStep: string;
        requiresSetup?: boolean;
        totpEnabled?: boolean;
        totpVerified?: boolean;
        otpauthUri?: string;
        qrCodeDataUrl?: string;
        manualSecret?: string;
        accountLabel?: string;
        issuer?: string;
        user?: UserProfile;
        permissions?: Record<string, boolean>;
        csrfToken?: string;
        accessToken?: string;
        session?: {
          expiresAt?: string;
          rememberMe?: boolean;
        };
        device?: PendingDeviceInfo;
      }>('/api/auth/verify-sms-otp', {
        method: 'POST',
        timeoutMs: 15000,
        body: JSON.stringify({
          challengeId: otpChallengeId,
          otp: cleanOtp,
        }),
      });
      setOtpChallengeId('');

      if (res.data.user && res.data.nextStep !== 'TOTP') {
        if (res.data.csrfToken) setCsrfToken(res.data.csrfToken);
        if (res.data.accessToken) setAuthToken(res.data.accessToken);
        onShowToast?.('success', 'Signed In', `Welcome back, ${res.data.user.fullName}`);
        onLoginSuccess(res.data.user, res.data.permissions || {}, {
          expiresAt: res.data.session?.expiresAt,
          rememberMe: Boolean(res.data.session?.rememberMe ?? rememberMe),
        });
        return;
      }

      setTotpChallengeId(res.data.challengeId);
      if (res.data.requiresSetup && res.data.manualSecret) {
        const accountLabel = res.data.accountLabel || userId.trim();
        const issuer = res.data.issuer || 'MUN COMPUTER';
        const otpauthUri =
          res.data.otpauthUri ||
          `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountLabel)}?secret=${encodeURIComponent(res.data.manualSecret)}&issuer=${encodeURIComponent(issuer)}`;
        let qrCodeDataUrl = res.data.qrCodeDataUrl;
        if (!qrCodeDataUrl) {
          try {
            qrCodeDataUrl = await QRCode.toDataURL(otpauthUri, { width: 200, margin: 1 });
          } catch {
            qrCodeDataUrl = undefined;
          }
        }
        setTotpSetup({
          otpauthUri,
          qrCodeDataUrl,
          manualSecret: res.data.manualSecret,
          accountLabel,
          issuer,
        });
      } else {
        setTotpSetup(null);
      }
      setTotpCode('');
      setRecoveryCodeInput('');
      setUseRecoveryMode(false);
      setSuccessMsg(null);
      setStep('TOTP');
    } catch (err) {
      if (err instanceof SecurityApiError && (err.status === 401 || err.status === 403) && /Restart login/i.test(err.message)) {
        setOtpChallengeId('');
      }
      setErrorMsg(
        err instanceof SecurityApiError || err instanceof Error
          ? err.message
          : 'SMS OTP verification failed.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleTotpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);

    const bodyPayload = useRecoveryMode
      ? { challengeId: totpChallengeId, recoveryCode: recoveryCodeInput.trim() }
      : { challengeId: totpChallengeId, code: totpCode.trim() };

    if (useRecoveryMode && !recoveryCodeInput.trim()) {
      setErrorMsg('Enter a valid single-use recovery code.');
      return;
    }
    if (!useRecoveryMode && !/^\d{6}$/.test(totpCode.trim())) {
      setErrorMsg('Enter a valid 6-digit Google Authenticator code.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await securityRequest<{
        user: UserProfile;
        permissions: Record<string, boolean>;
        csrfToken?: string;
        accessToken?: string;
        recoveryCodes?: string[];
        requiresSetup?: boolean;
        manualSecret?: string;
        otpauthUri?: string;
        qrCodeDataUrl?: string;
        issuer?: string;
        accountLabel?: string;
        session?: {
          expiresAt?: string;
          rememberMe?: boolean;
        };
      }>('/api/auth/verify-totp', {
        method: 'POST',
        timeoutMs: 15000,
        body: JSON.stringify(bodyPayload),
      });

      if (res.data.requiresSetup && res.data.manualSecret) {
        const accountLabel = res.data.accountLabel || userId.trim();
        const issuer = res.data.issuer || 'MUN COMPUTER';
        const otpauthUri =
          res.data.otpauthUri ||
          `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountLabel)}?secret=${encodeURIComponent(res.data.manualSecret)}&issuer=${encodeURIComponent(issuer)}`;
        let qrCodeDataUrl = res.data.qrCodeDataUrl;
        if (!qrCodeDataUrl) {
          try {
            qrCodeDataUrl = await QRCode.toDataURL(otpauthUri, { width: 200, margin: 1 });
          } catch {
            qrCodeDataUrl = undefined;
          }
        }
        setTotpSetup({
          otpauthUri,
          qrCodeDataUrl,
          manualSecret: res.data.manualSecret,
          accountLabel,
          issuer,
        });
        setTotpCode('');
        setErrorMsg('Authenticator secret was re-initialized. Please scan the new QR code below.');
        setSubmitting(false);
        return;
      }

      if (res.data.csrfToken) setCsrfToken(res.data.csrfToken);
      if (res.data.accessToken) setAuthToken(res.data.accessToken);

      const loginPayload: PendingLoginResult = {
        user: res.data.user,
        permissions: res.data.permissions || {},
        expiresAt: res.data.session?.expiresAt,
        rememberMe: Boolean(res.data.session?.rememberMe ?? rememberMe),
      };

      if (Array.isArray(res.data.recoveryCodes) && res.data.recoveryCodes.length > 0) {
        setGeneratedRecoveryCodes(res.data.recoveryCodes);
        setPendingLogin(loginPayload);
        setStep('RECOVERY_CODES');
        return;
      }

      onShowToast?.('success', 'Signed In', `Welcome back, ${res.data.user.fullName}`);
      onLoginSuccess(loginPayload.user, loginPayload.permissions, {
        expiresAt: loginPayload.expiresAt,
        rememberMe: loginPayload.rememberMe,
      });
    } catch (err) {
      if (err instanceof SecurityApiError) {
        const errData = err.data as {
          code?: string;
          approvalRequired?: boolean;
          quotaExceeded?: boolean;
          approvedDeviceCount?: number;
          maxApprovedDevices?: number;
          device?: PendingDeviceInfo;
        } | undefined;
        if (errData?.code === 'DEVICE_APPROVAL_REQUIRED' && errData.device) {
          setPendingDevice({
            ...errData.device,
            quotaExceeded: errData.quotaExceeded,
            approvedDeviceCount: errData.approvedDeviceCount,
            maxApprovedDevices: errData.maxApprovedDevices,
          });
          setStep('DEVICE_PENDING');
          return;
        }
        setErrorMsg(err.message);
      } else {
        setErrorMsg(
          err instanceof Error ? err.message : 'Authenticator verification failed.'
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRequestForgotOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    if (!forgotUserId.trim()) {
      setErrorMsg('Enter your assigned User ID.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await securityRequest<{
        challengeId: string;
        maskedMobile: string;
        totpRequired?: boolean;
        sandboxOtpPreview?: string;
      }>('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ userId: forgotUserId.trim() }),
      });
      setForgotChallengeId(res.data.challengeId);
      setForgotMaskedMobile(res.data.maskedMobile || '');
      setForgotTotpRequired(Boolean(res.data.totpRequired));
      setForgotSandboxOtp(res.data.sandboxOtpPreview || null);
      setSuccessMsg(res.message || 'Password reset OTP dispatched.');
    } catch (err) {
      setErrorMsg(
        err instanceof SecurityApiError || err instanceof Error
          ? err.message
          : 'Unable to initiate password reset.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleCompleteForgotReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);
    if (newPassword !== confirmNewPassword) {
      setErrorMsg('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await securityRequest<{ reset: boolean }>('/api/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({
          challengeId: forgotChallengeId,
          otp: forgotOtp.trim(),
          totpCode: forgotTotpCode.trim() || undefined,
          newPassword,
          confirmPassword: confirmNewPassword,
        }),
      });
      setForgotChallengeId('');
      setForgotOtp('');
      setForgotTotpCode('');
      setNewPassword('');
      setConfirmNewPassword('');
      setUserId(forgotUserId.trim());
      setPassword('');
      resetToLogin(false);
      setSuccessMsg(
        res.message || 'Password updated successfully. Sign in using your new password.'
      );
    } catch (err) {
      setErrorMsg(
        err instanceof SecurityApiError || err instanceof Error
          ? err.message
          : 'Password reset failed.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleOobResetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!initialResetOobCode || submitting) return;
    setErrorMsg(null);
    if (!oobNewPassword || oobNewPassword !== oobConfirmPassword) {
      setErrorMsg('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      await confirmFirebasePasswordReset(initialResetOobCode, oobNewPassword);
      setSuccessMsg('Password reset complete. Sign in with your new password.');
      setOobNewPassword('');
      setOobConfirmPassword('');
      onClearResetOobCode?.();
      resetToLogin(false);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to complete password reset.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const resetToLogin = (clearSuccess = true) => {
    setStep('LOGIN');
    setCh1ChallengeId('');
    setCh1CredSignature('');
    setOtpChallengeId('');
    setTotpChallengeId('');
    setMaskedMobile('');
    setSmsOtp('');
    setSandboxOtpPreview(null);
    setResendCooldown(0);
    setTotpCode('');
    setRecoveryCodeInput('');
    setUseRecoveryMode(false);
    setTotpSetup(null);
    setGeneratedRecoveryCodes([]);
    setPendingLogin(null);
    setPendingDevice(null);
    setErrorMsg(null);
    if (clearSuccess) setSuccessMsg(null);
    void loadCaptcha(false);
  };

  const hasActiveAuthChallenge = Boolean(ch1ChallengeId || otpChallengeId || totpChallengeId);

  return (
    <div
      className="mun-login-shell"
      data-mun-login-active-challenge={hasActiveAuthChallenge ? 'true' : 'false'}
    >
      <main className="mun-login-stage">
        <header className="mun-login-header">
          <BrandLogo variant="login" />
          <div className="mun-login-brand-titles">
            <h1 className="mun-login-heading">{BRAND.name}</h1>
            <p className="mun-login-subtitle">{BRAND.portalSubtitle}</p>
            <p className="mun-login-restricted">{BRAND.portalRestrictedNotice}</p>
          </div>
        </header>

        <section className="mun-login-card" aria-label="MUN COMPUTER Business Management System">
          {successMsg && (
            <div className="mun-login-banner-success" role="status">
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{successMsg}</span>
            </div>
          )}

          {errorMsg && (
            <div className="mun-login-banner-error" role="alert">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {step === 'LOGIN' && (
            <form onSubmit={handleMainLoginSubmit} className="mun-login-form">
              <div className="mun-login-field-group">
                <label htmlFor="erp-user-id" className="mun-login-label">
                  User ID
                </label>
                <div className="mun-login-input-wrap">
                  <span className="mun-login-input-icon" aria-hidden="true">
                    <User className="h-4 w-4" />
                  </span>
                  <input
                    id="erp-user-id"
                    type="text"
                    autoComplete="username"
                    value={userId}
                    onChange={(e) => {
                      const val = e.target.value;
                      setUserId(val);
                      handleIdentifierOrPasswordChange(val, password, rememberMe);
                    }}
                    placeholder="e.g. MC2627110001"
                    required
                    className="mun-login-input mun-login-input-with-icon"
                  />
                </div>
              </div>

              <div className="mun-login-field-group">
                <label htmlFor="erp-password" className="mun-login-label">
                  Password
                </label>
                <div className="mun-login-input-wrap">
                  <span className="mun-login-input-icon" aria-hidden="true">
                    <Lock className="h-4 w-4" />
                  </span>
                  <input
                    id="erp-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => {
                      const val = e.target.value;
                      setPassword(val);
                      handleIdentifierOrPasswordChange(userId, val, rememberMe);
                    }}
                    placeholder="Enter your password"
                    required
                    className="mun-login-input mun-login-input-with-icon mun-login-input-with-toggle"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="mun-login-visibility-btn"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div className="mun-login-field-group">
                <div className="mun-login-label-row">
                  <label htmlFor="erp-captcha-answer" className="mun-login-label">
                    Security CAPTCHA
                  </label>
                </div>

                <div className="mun-login-captcha-row">
                  <div className="mun-login-captcha-box">
                    {captcha?.svg ? (
                      <img
                        src={resolveCaptchaImageSrc(captcha.svg)}
                        alt="Security CAPTCHA Challenge"
                        className="mun-login-captcha-img"
                      />
                    ) : (
                      <span className="text-xs text-neutral-500 px-2">
                        {captchaLoading ? 'Loading CAPTCHA...' : 'CAPTCHA unavailable'}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => void loadCaptcha(true)}
                      disabled={captchaLoading}
                      aria-label="Refresh CAPTCHA"
                      className="mun-login-captcha-refresh-btn"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${captchaLoading ? 'animate-spin' : ''}`}
                      />
                      <span>Refresh</span>
                    </button>
                  </div>

                  <div className="mun-login-captcha-input-wrap">
                    <input
                      id="erp-captcha-answer"
                      type="text"
                      value={captchaAnswer}
                      onChange={(e) => setCaptchaAnswer(e.target.value)}
                      placeholder="Enter 5-character code"
                      maxLength={8}
                      autoComplete="off"
                      required={!otpChallengeId}
                      disabled={Boolean(otpChallengeId)}
                      className="mun-login-input mun-login-input-mono uppercase"
                    />
                  </div>
                </div>
              </div>

              <div className="mun-login-field-group">
                <div className="mun-login-label-row">
                  <label htmlFor="erp-sms-otp" className="mun-login-label">
                    SMS OTP
                  </label>
                  {otpChallengeId && maskedMobile && (
                    <span className="text-xs font-medium text-blue-700">
                      Sent to {maskedMobile}
                    </span>
                  )}
                </div>

                {sandboxOtpPreview && (
                  <div className="mun-login-banner-sandbox">
                    Development OTP Preview:{' '}
                    <span className="font-bold font-mono">{sandboxOtpPreview}</span>
                  </div>
                )}

                <div className="mun-login-otp-row">
                  <button
                    type="button"
                    onClick={() => void handleSendOtpFlow()}
                    disabled={sendingOtp || submitting || (Boolean(otpChallengeId) && resendCooldown > 0)}
                    className="mun-login-send-otp-btn"
                  >
                    {sendingOtp ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>Sending...</span>
                      </>
                    ) : otpChallengeId && resendCooldown > 0 ? (
                      <span>Resend ({resendCooldown}s)</span>
                    ) : (
                      <span>Send OTP</span>
                    )}
                  </button>

                  <div className="mun-login-otp-input-wrap mun-login-input-wrap">
                    <span className="mun-login-input-icon" aria-hidden="true">
                      <Smartphone className="h-4 w-4" />
                    </span>
                    <input
                      id="erp-sms-otp"
                      ref={smsOtpInputRef}
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={smsOtp}
                      onChange={(e) => setSmsOtp(e.target.value)}
                      placeholder="Enter 6-digit OTP"
                      autoComplete="one-time-code"
                      className="mun-login-input mun-login-input-with-icon mun-login-input-mono"
                    />
                  </div>
                </div>
              </div>

              <div className="mun-login-meta-row">
                <label className="mun-login-checkbox-label">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => {
                      const nextRemember = e.target.checked;
                      setRememberMe(nextRemember);
                      handleIdentifierOrPasswordChange(userId, password, nextRemember);
                    }}
                    className="mun-login-checkbox"
                  />
                  <span>Keep session active (up to 4 hrs)</span>
                </label>

                <button
                  type="button"
                  onClick={() => {
                    setErrorMsg(null);
                    setSuccessMsg(null);
                    setForgotUserId(userId.trim());
                    setForgotChallengeId('');
                    setStep('FORGOT_PASSWORD');
                  }}
                  className="mun-login-link-btn"
                >
                  Forgot Password?
                </button>
              </div>

              <button
                type="submit"
                disabled={submitting || sendingOtp}
                className="mun-login-submit-btn"
              >
                {(submitting || sendingOtp) && (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                )}
                <span>
                  {submitting
                    ? 'Verifying OTP & Logging In...'
                    : sendingOtp
                      ? 'Sending OTP...'
                      : 'Continue'}
                </span>
              </button>
            </form>
          )}

          {step === 'TOTP' && (
            <form onSubmit={handleTotpSubmit} className="mun-login-form">
              <div className="space-y-1">
                <div className="flex items-center gap-1.5 text-sm font-bold text-neutral-900">
                  <ShieldCheck className="h-4 w-4 text-blue-700" />
                  <span>Step 4: Google Authenticator (TOTP)</span>
                </div>
                <p className="text-xs text-neutral-600">
                  {totpSetup
                    ? 'Scan the QR code or enter the setup key in Google Authenticator, then enter the 6-digit code.'
                    : 'Enter the 6-digit verification code from Google Authenticator.'}
                </p>
              </div>

              {totpSetup && !useRecoveryMode && (
                <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-3.5 space-y-3 text-center">
                  <div className="space-y-0.5">
                    <div className="text-xs font-bold text-blue-900">
                      First-Time Google Authenticator Registration
                    </div>
                    <div className="text-[11px] text-blue-800">
                      Issuer: {totpSetup.issuer || 'MUN COMPUTER'}
                      {totpSetup.accountLabel ? ` · Account: ${totpSetup.accountLabel}` : ''}
                    </div>
                  </div>
                  {totpSetup.qrCodeDataUrl && (
                    <img
                      src={totpSetup.qrCodeDataUrl}
                      alt="Google Authenticator Setup QR"
                      className="mx-auto h-44 w-44 rounded-lg bg-white p-1.5 border border-blue-200 shadow-xs"
                    />
                  )}
                  <ol className="text-left text-[11px] leading-relaxed text-neutral-700 bg-white border border-blue-100 rounded-md px-3 py-2 space-y-0.5 list-decimal list-inside">
                    <li>Open Google Authenticator on your mobile phone.</li>
                    <li>Tap the + button.</li>
                    <li>Select Scan a QR code.</li>
                    <li>Scan the QR code displayed on your computer.</li>
                    <li>Enter the generated six-digit verification code below.</li>
                    <li>Complete registration and verify TOTP.</li>
                  </ol>
                  {totpSetup.manualSecret && (
                    <div className="space-y-1">
                      <div className="text-[11px] font-medium text-neutral-700">
                        Optional Manual Setup Key
                      </div>
                      <div className="select-all font-mono text-xs break-all bg-white border border-blue-200 rounded px-2 py-1.5 text-neutral-900">
                        {totpSetup.manualSecret}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div>
                {useRecoveryMode ? (
                  <input
                    type="text"
                    value={recoveryCodeInput}
                    onChange={(e) => setRecoveryCodeInput(e.target.value)}
                    placeholder="XXXX-XXXX"
                    autoFocus
                    required
                    className="mun-login-input mun-login-input-mono text-center uppercase"
                  />
                ) : (
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value)}
                    placeholder="000000"
                    autoFocus
                    required
                    className="mun-login-input mun-login-input-mono text-center tracking-[0.35em]"
                  />
                )}
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="mun-login-submit-btn"
              >
                {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                <span>{submitting ? 'Signing In...' : 'Complete Sign-In & Open ERP'}</span>
              </button>

              <div className="mun-login-meta-row">
                <button
                  type="button"
                  onClick={() => resetToLogin(true)}
                  className="mun-login-link-btn"
                >
                  Start Over
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setErrorMsg(null);
                    setUseRecoveryMode((prev) => !prev);
                  }}
                  className="mun-login-link-btn"
                >
                  {useRecoveryMode
                    ? 'Use 6-digit authenticator code'
                    : 'Use a single-use recovery code'}
                </button>
              </div>
            </form>
          )}

          {step === 'RECOVERY_CODES' && pendingLogin && (
            <div className="mun-login-form">
              <div className="space-y-1">
                <h2 className="text-sm font-bold text-neutral-950 flex items-center gap-1.5">
                  <KeyRound className="h-4 w-4" />
                  <span>Save Your Single-Use Recovery Codes</span>
                </h2>
                <p className="text-xs text-neutral-600">
                  Store these 8 backup codes securely. Each code works once if you lose access to Google Authenticator.
                </p>
              </div>

              <div className="grid grid-cols-2 gap-2">
                {generatedRecoveryCodes.map((rc) => (
                  <div
                    key={rc}
                    className="select-all font-mono text-xs text-center py-1.5 px-2 rounded border border-blue-200 bg-blue-50 text-neutral-900"
                  >
                    {rc}
                  </div>
                ))}
              </div>

              <button
                type="button"
                onClick={() => {
                  onShowToast?.(
                    'success',
                    'Signed In',
                    `Welcome back, ${pendingLogin.user.fullName}`
                  );
                  onLoginSuccess(pendingLogin.user, pendingLogin.permissions, {
                    expiresAt: pendingLogin.expiresAt,
                    rememberMe: pendingLogin.rememberMe,
                  });
                }}
                className="mun-login-submit-btn"
              >
                Continue to Dashboard
              </button>
            </div>
          )}

          {step === 'DEVICE_PENDING' && pendingDevice && (
            <div className="mun-login-form text-center">
              <div className="mx-auto h-10 w-10 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center">
                <ShieldCheck className="h-5 w-5" />
              </div>
              <div className="space-y-1">
                <h2 className="text-sm font-bold text-neutral-950">
                  Master Admin Device Approval Required
                </h2>
                <p className="text-xs text-neutral-600">
                  {pendingDevice.quotaExceeded
                    ? `Global approved device quota (${pendingDevice.approvedDeviceCount ?? 3}/${pendingDevice.maxApprovedDevices ?? 3}) is full. Ask Master Admin to approve this device.`
                    : 'This device is pending verification by Master Admin before dashboard access is allowed.'}
                </p>
                <p className="text-xs font-mono font-semibold text-neutral-800 pt-1">
                  Device ID: {pendingDevice.deviceId}
                </p>
              </div>
              <button
                type="button"
                onClick={() => resetToLogin(true)}
                className="mun-login-secondary-btn"
              >
                Return to Sign In
              </button>
            </div>
          )}

          {step === 'FORGOT_PASSWORD' && (
            <div className="mun-login-form">
              <div className="space-y-1">
                <h2 className="text-sm font-bold text-neutral-950">
                  Reset Account Password
                </h2>
                <p className="text-xs text-neutral-600">
                  Verify your registered mobile OTP{forgotTotpRequired ? ' and Google Authenticator code' : ''} to set a new password.
                </p>
              </div>

              {!forgotChallengeId ? (
                <form onSubmit={handleRequestForgotOtp} className="mun-login-form">
                  <div className="mun-login-field-group">
                    <label htmlFor="forgot-user-id" className="mun-login-label">
                      User ID
                    </label>
                    <input
                      id="forgot-user-id"
                      type="text"
                      value={forgotUserId}
                      onChange={(e) => setForgotUserId(e.target.value)}
                      placeholder="e.g. MC2627110001"
                      required
                      className="mun-login-input"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="mun-login-submit-btn"
                  >
                    {submitting ? 'Sending OTP...' : 'Send Reset OTP'}
                  </button>
                </form>
              ) : (
                <form onSubmit={handleCompleteForgotReset} className="mun-login-form">
                  {forgotSandboxOtp && (
                    <div className="mun-login-banner-sandbox">
                      Development OTP Preview:{' '}
                      <span className="font-bold font-mono">{forgotSandboxOtp}</span>
                    </div>
                  )}
                  <p className="text-xs text-neutral-600">
                    OTP sent to {forgotMaskedMobile || 'registered mobile'}.
                  </p>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={forgotOtp}
                    onChange={(e) => setForgotOtp(e.target.value)}
                    placeholder="6-digit SMS OTP"
                    required
                    className="mun-login-input mun-login-input-mono"
                  />
                  {forgotTotpRequired && (
                    <input
                      type="text"
                      value={forgotTotpCode}
                      onChange={(e) => setForgotTotpCode(e.target.value)}
                      placeholder="Google Authenticator 6-digit or recovery code"
                      required
                      className="mun-login-input mun-login-input-mono"
                    />
                  )}
                  <div className="mun-login-input-wrap">
                    <input
                      type={showNewPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="New strong password (12+ chars)"
                      required
                      className="mun-login-input mun-login-input-with-toggle"
                    />
                    <button
                      type="button"
                      onClick={() => setShowNewPassword((p) => !p)}
                      aria-label={showNewPassword ? 'Hide password' : 'Show password'}
                      className="mun-login-visibility-btn"
                    >
                      {showNewPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                  <input
                    type={showNewPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={confirmNewPassword}
                    onChange={(e) => setConfirmNewPassword(e.target.value)}
                    placeholder="Confirm new password"
                    required
                    className="mun-login-input"
                  />
                  <button
                    type="submit"
                    disabled={submitting}
                    className="mun-login-submit-btn"
                  >
                    {submitting ? 'Updating...' : 'Reset Password'}
                  </button>
                </form>
              )}

              <button
                type="button"
                onClick={() => resetToLogin(true)}
                className="mun-login-secondary-btn"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Back to Login</span>
              </button>
            </div>
          )}

          {step === 'OOB_RESET' && (
            <form onSubmit={handleOobResetSubmit} className="mun-login-form">
              <div className="space-y-1">
                <h2 className="text-sm font-bold text-neutral-950">
                  Set New Password
                </h2>
                {oobVerifying ? (
                  <p className="text-xs text-neutral-600">Verifying reset link...</p>
                ) : (
                  <p className="text-xs text-neutral-600">
                    Resetting password for {oobEmail || 'your account'}.
                  </p>
                )}
              </div>

              <input
                type="password"
                autoComplete="new-password"
                value={oobNewPassword}
                onChange={(e) => setOobNewPassword(e.target.value)}
                placeholder="New strong password"
                required
                className="mun-login-input"
              />
              <input
                type="password"
                autoComplete="new-password"
                value={oobConfirmPassword}
                onChange={(e) => setOobConfirmPassword(e.target.value)}
                placeholder="Confirm new password"
                required
                className="mun-login-input"
              />

              <button
                type="submit"
                disabled={submitting || oobVerifying}
                className="mun-login-submit-btn"
              >
                {submitting ? 'Saving...' : 'Confirm Password Reset'}
              </button>

              <button
                type="button"
                onClick={() => {
                  onClearResetOobCode?.();
                  resetToLogin(true);
                }}
                className="mun-login-secondary-btn"
              >
                Back to Login
              </button>
            </form>
          )}
        </section>
      </main>

      <footer className="mun-login-footer">
        <div className="mun-login-footer-version" title={`Build ${BRAND.version}`}>
          Version v{BRAND.baseVersion}
        </div>
        <div>{BRAND.copyrightNotice}</div>
      </footer>
    </div>
  );
};
