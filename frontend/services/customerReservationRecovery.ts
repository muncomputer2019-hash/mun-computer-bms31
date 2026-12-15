import type { ErpCustomerItem } from '../modules/types';
import { extractFriendlyErrorMessage } from './firebase';
import { SecurityApiError } from './securityApi';

export type CustomerRegistrationErrorKind =
  | 'DUPLICATE_CONFLICT'
  | 'UNCERTAIN_NEEDS_VERIFY'
  | 'PAYLOAD_CONFLICT'
  | 'FORBIDDEN'
  | 'VALIDATION_ERROR'
  | 'OTHER_ERROR';

export interface ClassifiedCustomerRegistrationError {
  kind: CustomerRegistrationErrorKind;
  message: string;
  code?: string;
  status?: number;
}

export function classifyCustomerRegistrationError(
  err: unknown,
  fallback = 'Unable to save customer to Cloud Firestore.'
): ClassifiedCustomerRegistrationError {
  const message = extractFriendlyErrorMessage(err, fallback);

  if (err instanceof SecurityApiError) {
    const code = String(err.code || '').trim();
    const status = err.status;

    // MANDATORY RULE: Timeouts, network failures, 5xx, or uncertain reservation states
    // MUST NEVER classify as DUPLICATE_CONFLICT.
    if (
      code === 'REQUEST_TIMEOUT' ||
      code === 'NETWORK_ERROR' ||
      err.commitStatus === 'UNCERTAIN' ||
      status === 503 ||
      status === 504 ||
      code === 'FIRESTORE_TIMEOUT' ||
      code === 'IDEMPOTENCY_OPERATION_UNCERTAIN' ||
      code === 'DUPLICATE_IDEMPOTENT_REQUEST'
    ) {
      return {
        kind: 'UNCERTAIN_NEEDS_VERIFY',
        message,
        code,
        status,
      };
    }

    if (
      status === 409 &&
      (code === 'DUPLICATE_CUSTOMER_CONFLICT' ||
        (code === 'HTTP_409' && /Potential duplicate customer detected/i.test(message)))
    ) {
      return {
        kind: 'DUPLICATE_CONFLICT',
        message,
        code: 'DUPLICATE_CUSTOMER_CONFLICT',
        status,
      };
    }

    if (
      status === 409 &&
      (code === 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH' ||
        code === 'IDEMPOTENCY_KEY_ACTOR_MISMATCH' ||
        code === 'RESERVED_ID_ALREADY_ASSIGNED')
    ) {
      return {
        kind: 'PAYLOAD_CONFLICT',
        message,
        code,
        status,
      };
    }

    if (status === 403) {
      return {
        kind: 'FORBIDDEN',
        message,
        code,
        status,
      };
    }

    if (status === 400 || status === 422) {
      return {
        kind: 'VALIDATION_ERROR',
        message,
        code,
        status,
      };
    }

    return {
      kind: 'OTHER_ERROR',
      message,
      code,
      status,
    };
  }

  return {
    kind: 'OTHER_ERROR',
    message,
  };
}

export type ReservationVerificationRecoveryResult =
  | {
      outcome: 'COMMITTED_RECOVERED';
      customerId: string;
      referenceNo: string;
      customer: ErpCustomerItem | null;
      message: string;
    }
  | {
      outcome: 'RESERVED_RECOVERED';
      customerId: string;
      referenceNo: string;
      message: string;
    }
  | {
      outcome: 'NOT_FOUND_SAFE_TO_RETRY';
      idempotencyKey: string;
      message: string;
    }
  | {
      outcome: 'VERIFY_FAILED_UNCERTAIN';
      idempotencyKey: string;
      message: string;
    };

export async function recoverCustomerReservationAfterUncertainError(params: {
  idempotencyKey: string;
  verifyFn: (idempotencyKey: string) => Promise<{
    data: {
      found: boolean;
      recovered: boolean;
      status: 'RESERVED' | 'COMMITTED';
      customerId: string;
      referenceNo: string;
      committedCustomer?: ErpCustomerItem | null;
    };
  }>;
}): Promise<ReservationVerificationRecoveryResult> {
  try {
    const verifyRes = await params.verifyFn(params.idempotencyKey);
    const data = verifyRes.data;
    if (data.status === 'COMMITTED') {
      return {
        outcome: 'COMMITTED_RECOVERED',
        customerId: data.customerId,
        referenceNo: data.referenceNo || `MCR-${data.customerId.replace(/^MCC-/, '')}`,
        customer: data.committedCustomer ?? null,
        message: `Server already completed customer registration ${data.customerId}. Recovered saved record without creating a duplicate.`,
      };
    }
    return {
      outcome: 'RESERVED_RECOVERED',
      customerId: data.customerId,
      referenceNo: data.referenceNo || `MCR-${data.customerId.replace(/^MCC-/, '')}`,
      message: `Verified reserved Customer ID ${data.customerId} on server after connection delay. Click "Complete Registration" to save without allocating another ID.`,
    };
  } catch (verifyErr) {
    if (
      verifyErr instanceof SecurityApiError &&
      (verifyErr.status === 404 || verifyErr.code === 'RESERVATION_NOT_FOUND')
    ) {
      return {
        outcome: 'NOT_FOUND_SAFE_TO_RETRY',
        idempotencyKey: params.idempotencyKey,
        message:
          'Server did not allocate a Customer ID before the connection dropped. You can safely retry using the same registration attempt.',
      };
    }
    return {
      outcome: 'VERIFY_FAILED_UNCERTAIN',
      idempotencyKey: params.idempotencyKey,
      message: extractFriendlyErrorMessage(
        verifyErr,
        'Unable to verify reservation status with server due to a connection issue. Click "Verify Reservation" before retrying.'
      ),
    };
  }
}
