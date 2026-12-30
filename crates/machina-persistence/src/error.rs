//! Sanitized persistence errors. Raw SQL, paths, message bodies and secrets
//! never appear in error values or formatted diagnostics.

use rusqlite::ffi::ErrorCode;
use std::{error::Error, fmt};

/// High-level reason opening or initializing a database failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InitFailureReason {
    InvalidPath,
    PermissionDenied,
    CorruptDatabase,
    Io,
}

impl fmt::Display for InitFailureReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let label = match self {
            Self::InvalidPath => "invalid path",
            Self::PermissionDenied => "permission denied",
            Self::CorruptDatabase => "corrupt database",
            Self::Io => "i/o failure",
        };
        f.write_str(label)
    }
}

/// Errors returned by [`crate::SessionJournalStore`] and recovery helpers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PersistenceError {
    DiskFull,
    ReadOnly,
    Busy,
    Corruption {
        stage: &'static str,
    },
    InitializationFailed {
        reason: InitFailureReason,
    },
    UnsupportedSchemaVersion {
        found: u32,
        supported: u32,
    },
    MigrationFailed {
        from: u32,
        to: u32,
        code: Option<i32>,
    },
    StorageIo {
        operation: &'static str,
        code: Option<i32>,
    },
    WriterConflict,
    StaleGeneration,
    StaleAttempt,
    HostBindingConflict,
    ProfileBindingConflict,
    ScopeMismatch,
    ExpiredApproval,
    DuplicateSubmission,
    DuplicateEvent {
        expected: u32,
        got: u32,
    },
    OutOfOrderEvent {
        expected: u32,
        got: u32,
    },
    DuplicateDecision,
    InvalidRecord {
        reason: &'static str,
    },
}

impl fmt::Display for PersistenceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DiskFull => f.write_str("journal storage is full"),
            Self::ReadOnly => f.write_str("journal storage is read-only"),
            Self::Busy => f.write_str("journal storage is busy"),
            Self::Corruption { stage } => write!(f, "journal corruption detected at {stage}"),
            Self::InitializationFailed { reason } => {
                write!(f, "journal initialization failed: {reason}")
            }
            Self::UnsupportedSchemaVersion { found, supported } => {
                write!(
                    f,
                    "unsupported journal schema version {found} (supported up to {supported})"
                )
            }
            Self::MigrationFailed { from, to, code } => match code {
                Some(code) => write!(f, "journal migration {from}->{to} failed (code {code})"),
                None => write!(f, "journal migration {from}->{to} failed"),
            },
            Self::StorageIo { operation, code } => match code {
                Some(code) => write!(f, "journal storage error during {operation} (code {code})"),
                None => write!(f, "journal storage error during {operation}"),
            },
            Self::WriterConflict => f.write_str("conversation already has an active writer"),
            Self::StaleGeneration => f.write_str("writer generation is stale"),
            Self::StaleAttempt => f.write_str("attempt identifier has already been used"),
            Self::HostBindingConflict => f.write_str("execution host conflicts with store binding"),
            Self::ProfileBindingConflict => {
                f.write_str("profile handle conflicts with an existing binding")
            }
            Self::ScopeMismatch => f.write_str("record scope does not match active writer lease"),
            Self::ExpiredApproval => f.write_str("pending request is expired or unmatched"),
            Self::DuplicateSubmission => f.write_str("submission identifier already exists"),
            Self::DuplicateEvent { expected, got } => {
                write!(f, "duplicate event sequence {got} (expected {expected})")
            }
            Self::OutOfOrderEvent { expected, got } => {
                write!(f, "out-of-order event sequence {got} (expected {expected})")
            }
            Self::DuplicateDecision => f.write_str("request already has a decision or resolution"),
            Self::InvalidRecord { reason } => write!(f, "invalid journal record: {reason}"),
        }
    }
}

impl Error for PersistenceError {}

pub(crate) fn sqlite_extended_code(err: &rusqlite::Error) -> Option<i32> {
    err.sqlite_error().map(|inner| inner.extended_code.get())
}

pub(crate) fn classify_sqlite_error(
    operation: &'static str,
    err: &rusqlite::Error,
) -> PersistenceError {
    if let Some(sqlite_err) = err.sqlite_error() {
        let code = sqlite_err.code;
        if code == ErrorCode::DiskFull {
            return PersistenceError::DiskFull;
        }
        if code == ErrorCode::ReadOnly {
            return PersistenceError::ReadOnly;
        }
        if code == ErrorCode::DatabaseBusy || code == ErrorCode::DatabaseLocked {
            return PersistenceError::Busy;
        }
        if code == ErrorCode::DatabaseCorrupt || code == ErrorCode::NotADatabase {
            return PersistenceError::Corruption { stage: operation };
        }
        return PersistenceError::StorageIo {
            operation,
            code: Some(sqlite_err.extended_code.get()),
        };
    }
    PersistenceError::StorageIo {
        operation,
        code: None,
    }
}

pub(crate) fn classify_open_error(err: &rusqlite::Error) -> PersistenceError {
    if let Some(sqlite_err) = err.sqlite_error() {
        let code = sqlite_err.code;
        if code == ErrorCode::DiskFull {
            return PersistenceError::DiskFull;
        }
        if code == ErrorCode::ReadOnly {
            return PersistenceError::ReadOnly;
        }
        if code == ErrorCode::DatabaseBusy || code == ErrorCode::DatabaseLocked {
            return PersistenceError::Busy;
        }
        if code == ErrorCode::DatabaseCorrupt || code == ErrorCode::NotADatabase {
            return PersistenceError::InitializationFailed {
                reason: InitFailureReason::CorruptDatabase,
            };
        }
        if code == ErrorCode::PermissionDenied {
            return PersistenceError::InitializationFailed {
                reason: InitFailureReason::PermissionDenied,
            };
        }
        if code == ErrorCode::CannotOpen {
            return PersistenceError::InitializationFailed {
                reason: InitFailureReason::InvalidPath,
            };
        }
    }
    PersistenceError::InitializationFailed {
        reason: InitFailureReason::Io,
    }
}
