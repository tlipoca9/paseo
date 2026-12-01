export type NativeEngineErrorCode =
  | "NATIVE_ADDON_UNAVAILABLE"
  | "NATIVE_NOT_A_DIRECTORY"
  | "NATIVE_PERMISSION_DENIED"
  | "NATIVE_HANDLE_LIMIT"
  | "NATIVE_WATCHER_ERROR"
  | "NATIVE_GIT_NOT_A_REPOSITORY"
  | "NATIVE_GIT_UNSUPPORTED_EXTENSION"
  | "NATIVE_GIT_INVALID_REVISION"
  | "NATIVE_GIT_IO_ERROR"
  | "NATIVE_HIGHLIGHT_ERROR"
  | "NATIVE_ENGINE_CLOSED";

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<NativeEngineErrorCode>([
  "NATIVE_ADDON_UNAVAILABLE",
  "NATIVE_NOT_A_DIRECTORY",
  "NATIVE_PERMISSION_DENIED",
  "NATIVE_HANDLE_LIMIT",
  "NATIVE_WATCHER_ERROR",
  "NATIVE_GIT_NOT_A_REPOSITORY",
  "NATIVE_GIT_UNSUPPORTED_EXTENSION",
  "NATIVE_GIT_INVALID_REVISION",
  "NATIVE_GIT_IO_ERROR",
  "NATIVE_HIGHLIGHT_ERROR",
  "NATIVE_ENGINE_CLOSED",
]);

function isNativeEngineErrorCode(value: string): value is NativeEngineErrorCode {
  return KNOWN_ERROR_CODES.has(value);
}

export interface NativeEngineErrorOptions {
  cause?: unknown;
  detail?: string;
}

export class NativeEngineError extends Error {
  readonly code: NativeEngineErrorCode;
  readonly detail: string | null;

  constructor(code: NativeEngineErrorCode, message: string, options?: NativeEngineErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "NativeEngineError";
    this.code = code;
    this.detail = options?.detail ?? null;
  }
}

const PREFIX_PATTERN = /^\[([A-Z0-9_]+)\]\s*(.*)$/s;

export function parseNativeError(
  error: unknown,
  fallbackCode: NativeEngineErrorCode,
): NativeEngineError {
  if (error instanceof NativeEngineError) {
    return error;
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const match = PREFIX_PATTERN.exec(rawMessage);
  if (match && isNativeEngineErrorCode(match[1])) {
    const body = match[2] || match[1];
    return new NativeEngineError(match[1], body, { cause: error });
  }
  return new NativeEngineError(fallbackCode, rawMessage, { cause: error });
}

export function isUnsupportedGitExtensionError(error: unknown): error is NativeEngineError {
  return error instanceof NativeEngineError && error.code === "NATIVE_GIT_UNSUPPORTED_EXTENSION";
}

export function isDegradableWatchError(error: unknown): error is NativeEngineError {
  return (
    error instanceof NativeEngineError &&
    (error.code === "NATIVE_PERMISSION_DENIED" || error.code === "NATIVE_HANDLE_LIMIT")
  );
}
