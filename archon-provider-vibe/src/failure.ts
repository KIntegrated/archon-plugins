// Maps vibe's structured failure signals onto the contract's failure classes.
//
// Every branch reads a machine value vibe owns: a `PublicError.code` (vibe `TurnErrorCode`),
// an HTTP status in `PublicError.details.httpStatus`, a JSON-RPC error code, the
// `data.harnessCode` vibe attaches to it, or a spawn errno. Message text is kept only as
// evidence; nothing here branches on it, so a vibe rewording cannot change retry behaviour.
import type { ProviderFailure, ProviderFailureClass } from '@archon/provider-contract';
import { VibeProcessError, VibeProtocolError, VibeRpcError } from './app-server/rpc';
import type { PublicError } from './app-server/wire';

/** vibe `TurnErrorCode` → failure class. A code missing here is newer than this table: `unknown`. */
const TURN_ERROR_CLASSES: Readonly<Record<string, ProviderFailureClass>> = {
  rate_limit: 'rate_limited',
  // HTTP 402: the account has no credit left; retrying does not help until it is added.
  usage_limit: 'quota_exhausted',
  invalid_api_key: 'auth',
  sign_in_expired: 'auth',
  // The sign-in could not be checked (e.g. the machine slept); no request was sent.
  credential_unavailable: 'transient',
  invalid_model: 'misconfigured',
  // A price budget is set but the model has no price, so vibe cannot enforce it.
  pricing_unavailable: 'misconfigured',
  images_not_supported: 'misconfigured',
  invalid_image_attachment: 'misconfigured',
  incomplete_stream: 'transient',
  backend_error: 'transient',
  context_too_long: 'unknown',
  response_too_long: 'unknown',
  refusal: 'unknown',
  compaction_failed: 'unknown',
  internal_error: 'unknown',
};

/** A backend error's HTTP status refines `backend_error`, the code vibe gives every API failure. */
function classFromHttpStatus(status: number): ProviderFailureClass | undefined {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'quota_exhausted';
  if (status === 429) return 'rate_limited';
  if (status === 503 || status === 529) return 'overloaded';
  if (status >= 500) return 'transient';
  return undefined;
}

function httpStatus(details: unknown): number | undefined {
  if (typeof details !== 'object' || details === null) return undefined;
  const value = (details as Record<string, unknown>).httpStatus;
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function evidenceOf(code: string | number | null | undefined, message: string): string {
  const text = message.trim();
  if (code === null || code === undefined)
    return text || 'vibe reported a failure without a message';
  return text ? `${String(code)}: ${text}` : String(code);
}

export function classifyTurnError(error: PublicError): ProviderFailure {
  const status = httpStatus(error.details);
  const byCode = error.code ? TURN_ERROR_CLASSES[error.code] : undefined;
  const cls =
    error.code === 'backend_error' && status !== undefined
      ? (classFromHttpStatus(status) ?? 'transient')
      : (byCode ?? 'unknown');
  return { class: cls, evidence: evidenceOf(error.code, error.message) };
}

/** A failure raised before or around the turn: opening the session, the process, the wire. */
export interface StartFailure {
  failure: ProviderFailure;
  /** The resume target does not exist; no model work was done (contract `sessionNotFound`). */
  sessionNotFound?: true;
}

function harnessCode(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const value = (data as Record<string, unknown>).harnessCode;
  return typeof value === 'string' ? value : undefined;
}

export function classifyStartError(error: unknown): StartFailure {
  if (error instanceof VibeRpcError) {
    // The message already names the method and vibe's code: `session/start: invalid_params: …`.
    const evidence = error.message;
    if (error.code === 'not_found' && harnessCode(error.data) === 'session_not_found') {
      // The engine owns the one retry on a fresh session; the class stays honest.
      return { failure: { class: 'unknown', evidence }, sessionNotFound: true };
    }
    // Archon builds every request from declared fields, so vibe refusing its parameters means
    // a value the operator supplied: an unknown model, agent or approval policy.
    if (error.code === 'invalid_params') return { failure: { class: 'misconfigured', evidence } };
    return { failure: { class: 'unknown', evidence } };
  }
  if (error instanceof VibeProcessError) {
    if (error.kind === 'spawn_failed') {
      const cls =
        error.errno === 'ENOENT' || error.errno === 'EACCES' ? 'misconfigured' : 'transient';
      return { failure: { class: cls, evidence: evidenceOf(error.errno, error.message) } };
    }
    return { failure: { class: 'transient', evidence: error.message } };
  }
  if (error instanceof VibeProtocolError) {
    // The installed vibe speaks a shape this provider cannot read: the operator must align versions.
    return { failure: { class: 'misconfigured', evidence: error.message } };
  }
  return {
    failure: {
      class: 'unknown',
      evidence: error instanceof Error ? error.message : 'unexpected failure',
    },
  };
}
