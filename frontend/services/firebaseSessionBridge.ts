import type { User } from 'firebase/auth';
import type { UserProfile } from '../modules/types';
import { setAuthToken, setCsrfToken } from './authTokenStorage';

export interface ExpressSessionBridgePayload {
  user: Omit<UserProfile, 'avatarInitials'> & { avatarInitials?: string };
  permissions: Record<string, boolean>;
  csrfToken: string;
  accessToken: string;
  session?: {
    id: string;
    expiresAt: string;
    maxAllowedExpiresAt?: string;
    rememberMe?: boolean;
    rememberMeMaxMinutes?: number;
    reauthenticated?: boolean;
  };
}

export interface BridgedExpressSession {
  user: UserProfile;
  permissions: Record<string, boolean>;
  csrfToken: string;
  accessToken: string;
  session: {
    id: string;
    expiresAt: string;
    rememberMe: boolean;
  };
}

export class FirebaseSessionBridgeError extends Error {
  public readonly status?: number;
  public readonly code: string;

  constructor(
    message: string,
    details: {
      status?: number;
      code?: string;
    } = {}
  ) {
    super(message);
    this.name = 'FirebaseSessionBridgeError';
    this.status = details.status;
    this.code = details.code || 'firebase_session_bridge_disabled';
  }
}

export interface FirebaseUserTokenSource {
  uid?: string;
  isAnonymous?: boolean;
  getIdToken: (forceRefresh?: boolean) => Promise<string>;
}

const DISABLED_BRIDGE_MESSAGE =
  'Firebase session bridge has been permanently disabled (410 Gone). Authenticate through the mandatory 4-layer login flow (Password -> CAPTCHA -> SMS OTP -> Google Authenticator).';

export async function exchangeFirebaseIdTokenForExpressSession(_options: {
  firebaseUser?: FirebaseUserTokenSource | User | null;
  rememberMe?: boolean;
  forceRefresh?: boolean;
  fetchImpl?: typeof fetch;
} = {}): Promise<BridgedExpressSession> {
  setAuthToken(null);
  setCsrfToken(null);
  throw new FirebaseSessionBridgeError(DISABLED_BRIDGE_MESSAGE, {
    status: 410,
    code: 'firebase_session_bridge_disabled',
  });
}

export async function refreshExpressSessionFromFirebaseAuth(_options: {
  firebaseUser?: FirebaseUserTokenSource | User | null;
  forceRefresh?: boolean;
  rememberMe?: boolean;
  fetchImpl?: typeof fetch;
} = {}): Promise<BridgedExpressSession> {
  setAuthToken(null);
  setCsrfToken(null);
  throw new FirebaseSessionBridgeError(DISABLED_BRIDGE_MESSAGE, {
    status: 410,
    code: 'firebase_session_bridge_disabled',
  });
}
