use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineErrorCode {
    NotADirectory,
    PermissionDenied,
    HandleLimit,
    WatcherError,
    GitNotARepository,
    GitUnsupportedExtension,
    GitInvalidRevision,
    GitIoError,
    HighlightError,
    EngineClosed,
}

impl EngineErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotADirectory => "NATIVE_NOT_A_DIRECTORY",
            Self::PermissionDenied => "NATIVE_PERMISSION_DENIED",
            Self::HandleLimit => "NATIVE_HANDLE_LIMIT",
            Self::WatcherError => "NATIVE_WATCHER_ERROR",
            Self::GitNotARepository => "NATIVE_GIT_NOT_A_REPOSITORY",
            Self::GitUnsupportedExtension => "NATIVE_GIT_UNSUPPORTED_EXTENSION",
            Self::GitInvalidRevision => "NATIVE_GIT_INVALID_REVISION",
            Self::GitIoError => "NATIVE_GIT_IO_ERROR",
            Self::HighlightError => "NATIVE_HIGHLIGHT_ERROR",
            Self::EngineClosed => "NATIVE_ENGINE_CLOSED",
        }
    }
}

#[derive(Debug, Clone)]
pub struct EngineError {
    pub code: EngineErrorCode,
    pub message: String,
}

impl EngineError {
    pub fn new(code: EngineErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn from_io(err: std::io::Error, context: &str) -> Self {
        let code = match err.kind() {
            std::io::ErrorKind::PermissionDenied => EngineErrorCode::PermissionDenied,
            std::io::ErrorKind::NotADirectory => EngineErrorCode::NotADirectory,
            _ => match err.raw_os_error() {
                Some(libc::EACCES) | Some(libc::EPERM) => EngineErrorCode::PermissionDenied,
                Some(libc::EMFILE) | Some(libc::ENFILE) | Some(libc::ENOSPC) => {
                    EngineErrorCode::HandleLimit
                }
                _ => EngineErrorCode::WatcherError,
            },
        };
        Self::new(code, format!("{context}: {err}"))
    }

    pub fn to_napi_error(&self) -> napi::Error {
        napi::Error::new(
            napi::Status::GenericFailure,
            format!("[{}] {}", self.code.as_str(), self.message),
        )
    }
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for EngineError {}

impl From<EngineError> for napi::Error {
    fn from(value: EngineError) -> Self {
        value.to_napi_error()
    }
}
