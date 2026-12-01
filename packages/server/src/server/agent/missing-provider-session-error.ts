/**
 * Thrown when resuming a provider session that does not exist on disk (for example, an ACP
 * session whose backing store is created lazily on the first turn and was closed before any
 * turn ran). Callers may fall back to a fresh session only when the active segment has no turns.
 */
export class MissingProviderSessionError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string, message?: string, options?: { cause?: unknown }) {
    super(message ?? `Provider session "${sessionId}" not found`, options);
    this.name = "MissingProviderSessionError";
    this.sessionId = sessionId;
  }
}

export function isMissingProviderSessionError(
  error: unknown,
  sessionId?: string,
): error is MissingProviderSessionError {
  if (!(error instanceof MissingProviderSessionError)) {
    return false;
  }
  return sessionId === undefined || error.sessionId === sessionId;
}
