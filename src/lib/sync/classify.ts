import { ERROR_MESSAGES } from '@/lib/errors/messages';
import type { OpError, OpKind, TransportError } from './types';

export type Outcome = 'retry' | 'conflict' | 'attention' | 'auth';

/** PostgREST codes for a missing, expired or invalid token. */
const AUTH_CODES = new Set(['PGRST301', 'PGRST302', 'PGRST303']);

/**
 * What to do after a failed send. Network errors, timeouts, 5xx and 429 retry; a stale base on an
 * update or delete is a conflict; an expired session pauses the whole queue; anything else the
 * server refused (validation, permission, other 4xx and named P0001 errors) needs attention.
 */
export function classify(error: TransportError, kind: OpKind): Outcome {
  if (error.type === 'network') return 'retry';
  if (error.type === 'auth') return 'auth';
  const { status, code, message } = error;
  if (status === 401 || (code && AUTH_CODES.has(code)) || message === 'not_authenticated') return 'auth';
  if (status >= 500 || status === 429 || status === 408 || status === 0) return 'retry';
  // log_brew's brew_conflict means the id belongs to another account: never a retryable conflict.
  if (message === 'brew_conflict' && kind !== 'create') return 'conflict';
  return 'attention';
}

/** The code to keep on the op (a named error when there is one, else the HTTP or Postgres code). */
export function errorCode(error: TransportError): string {
  if (error.type === 'network') return 'network';
  if (error.type === 'auth') return 'sync_auth';
  if (error.message in ERROR_MESSAGES) return error.message;
  return error.code ?? `http_${error.status}`;
}

export function toOpError(error: TransportError): OpError {
  return { code: errorCode(error), message: error.message };
}
