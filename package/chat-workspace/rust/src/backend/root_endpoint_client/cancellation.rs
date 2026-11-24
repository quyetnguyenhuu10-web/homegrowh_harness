//! A caller-owned, one-shot cancellation signal. Tokio owns wake-up state;
//! the reason is published once before that same token is cancelled.
use crate::dependencies::error_contract::{ErrorContext, HhError, WireHhError};
use serde_json::Value;
use std::sync::{Arc, OnceLock};
use tokio_util::sync::CancellationToken;

enum Reason {
    Default,
    Structured(WireHhError),
    Json(Value),
}

#[derive(Clone, Default)]
pub struct RequestCancellation {
    token: CancellationToken,
    reason: Arc<OnceLock<Reason>>,
}

impl RequestCancellation {
    pub fn new() -> Self {
        Self::default()
    }

    fn publish(&self, reason: Reason) {
        // First writer owns the cause. Publishing precedes the wake, even
        // when several cloned owners race to cancel the same operation.
        let _ = self.reason.set(reason);
        self.token.cancel();
    }

    pub fn cancel(&self) {
        self.publish(Reason::Default);
    }

    pub fn cancel_with_error(&self, reason: impl Into<WireHhError>) {
        self.publish(Reason::Structured(reason.into()));
    }

    pub fn cancel_with_json(&self, reason: Value) {
        self.publish(Reason::Json(reason));
    }

    pub fn signal(&self) -> RequestSignal {
        RequestSignal::from(self)
    }
}

/// Read-only operation signal. A legacy Tokio token may be supplied directly
/// for reasonless cancellation; it never acquires a second reason owner.
#[derive(Clone)]
pub struct RequestSignal {
    pub(super) token: CancellationToken,
    reason: Option<Arc<OnceLock<Reason>>>,
}

impl From<&CancellationToken> for RequestSignal {
    fn from(token: &CancellationToken) -> Self {
        Self {
            token: token.clone(),
            reason: None,
        }
    }
}
impl From<&RequestCancellation> for RequestSignal {
    fn from(owner: &RequestCancellation) -> Self {
        Self {
            token: owner.token.clone(),
            reason: Some(owner.reason.clone()),
        }
    }
}
impl From<&RequestSignal> for RequestSignal {
    fn from(signal: &RequestSignal) -> Self {
        signal.clone()
    }
}

impl RequestSignal {
    fn reason(&self) -> Option<&Reason> {
        self.reason.as_ref()?.get()
    }

    pub(super) fn error(&self, operation: &str) -> WireHhError {
        match self.reason() {
            Some(Reason::Structured(error)) => error.clone(),
            Some(Reason::Json(value)) => {
                // Reuse the single Chat-local error owner. It preserves a
                // valid six-field error and normalizes native JSON facts;
                // an explicit resource limit error is never a success.
                HhError::normalize_json(value, ErrorContext::new("chat", operation))
                    .unwrap_or_else(|limit| limit)
                    .into()
            }
            _ => HhError::new("chat", operation, "exception", "Request cancelled").into(),
        }
    }

    pub(super) fn null_reason(&self) -> bool {
        matches!(self.reason(), Some(Reason::Json(Value::Null)))
    }
}
