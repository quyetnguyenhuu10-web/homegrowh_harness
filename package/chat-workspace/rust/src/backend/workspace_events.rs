//! The actual Chat renderer/event boundary, shared by Chat-local owners.
use crate::dependencies::{error_contract::WireHhError, json_wire::WireValue};

/// The implementation belongs to the physical Chat endpoint. Callbacks must
/// not synchronously reenter owner operations.
pub trait WorkspaceEvents: Send + Sync {
    fn emit(&self, name: &str, payload: WireValue) -> Result<(), WireHhError>;
}
