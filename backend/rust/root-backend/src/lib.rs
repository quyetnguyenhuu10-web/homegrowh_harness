//! Bounded, standalone Rust Root domain core.
//!
//! This crate includes HTTP/SSE, SQLite, Native Session transport, and
//! portable persistence components. The production Send lifecycle is not
//! fully wired. Only trusted Root adapters may advance its transitions
//! after validating external receipts.
//! In particular, a model response is not Native closure evidence.
// HHError is the canonical nested six-field value; returning it intact is a
// deliberate boundary choice instead of hiding its context behind a slim
// module-specific error or reifying causes as strings.
#![allow(clippy::result_large_err)]

pub mod assets;
pub mod catalog;
pub mod coordinator;
pub mod error;
pub mod event_store;
mod external_tool;
pub mod history;
mod display_history;
pub mod http;
pub mod identity;
pub mod journal;
pub mod native_bridge;
pub mod native_cbor;
pub mod native_event_pipeline;
pub mod native_ipc;
pub mod native_registration;
pub mod native_runtime;
pub mod native_session;
pub mod protocol;
pub mod recovery;
pub mod request_lifecycle;
pub mod resident_pool;
pub mod send;
pub mod session_control;
pub mod sha256;
pub mod sse;
pub mod staging;
pub mod static_config;
pub mod store_routes;
pub mod terminal_inbox;
pub mod tool_broker;
pub mod tool_policy;
pub mod tool_port;
pub mod transport;

pub use error::{HHError, JsonNumber, JsonValue};
pub use identity::{ConversationId, SendId};
pub use send::{Admission, NativeEof, RootCore, SendStatus, TerminalMarker, ToolReceiptCache};
