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

#[path = "configuration/assets.rs"]
pub mod assets;
#[path = "storage/catalog.rs"]
pub mod catalog;
#[path = "session/coordinator.rs"]
pub mod coordinator;
pub mod error;
#[path = "storage/event_store.rs"]
pub mod event_store;
#[path = "tools/external_tool.rs"]
mod external_tool;
#[path = "storage/history.rs"]
pub mod history;
#[path = "storage/display_history.rs"]
mod display_history;
#[path = "transport/http.rs"]
pub mod http;
pub mod identity;
#[path = "storage/journal.rs"]
pub mod journal;
#[path = "native/native_bridge.rs"]
pub mod native_bridge;
#[path = "native/native_cbor.rs"]
pub mod native_cbor;
#[path = "native/native_event_pipeline.rs"]
pub mod native_event_pipeline;
#[path = "native/native_ipc.rs"]
pub mod native_ipc;
#[path = "native/native_registration.rs"]
pub mod native_registration;
#[path = "native/native_runtime.rs"]
pub mod native_runtime;
#[path = "session/native_session.rs"]
pub mod native_session;
#[path = "configuration/protocol.rs"]
pub mod protocol;
#[path = "storage/recovery.rs"]
pub mod recovery;
#[path = "session/request_lifecycle.rs"]
pub mod request_lifecycle;
#[path = "session/resident_pool.rs"]
pub mod resident_pool;
#[path = "session/send.rs"]
pub mod send;
#[path = "session/session_control.rs"]
pub mod session_control;
pub mod sha256;
#[path = "transport/sse.rs"]
pub mod sse;
#[path = "storage/staging.rs"]
pub mod staging;
#[path = "configuration/static_config.rs"]
pub mod static_config;
#[path = "transport/store_routes.rs"]
pub mod store_routes;
#[path = "tools/terminal_inbox.rs"]
pub mod terminal_inbox;
#[path = "tools/tool_broker.rs"]
pub mod tool_broker;
#[path = "tools/tool_policy.rs"]
pub mod tool_policy;
#[path = "tools/tool_port.rs"]
pub mod tool_port;
#[path = "transport/transport.rs"]
pub mod transport;

pub use error::{HHError, JsonNumber, JsonValue};
pub use identity::{ConversationId, SendId};
pub use send::{Admission, NativeEof, RootCore, SendStatus, TerminalMarker, ToolReceiptCache};
