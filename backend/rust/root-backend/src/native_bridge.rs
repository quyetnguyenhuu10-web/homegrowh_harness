//! Root-owned Native Session Message Hub endpoint.
//!
//! Implements the same transport path as the original JS HubServer:
//! two real Message Hub CLI child processes, private endpoint, one registered
//! EventPort address, and opaque CBOR payloads to Session's CommandPort.
//! This module does NOT claim that a Native Session exists, is closed, or that
//! any dispatcher/checkpoint/Send seal has completed. Native lifecycle is a
//! separate owner with separate structured evidence.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use crate::error::{HHError, JsonValue};
use crate::native_ipc::{
    CommandFields, FrameKind, HubOperation, NativeHubProcess, DEFAULT_READY_TIMEOUT,
    MAX_FRAME_BYTES,
};

const HUB_ACK_TIMEOUT_MS: u64 = 30_000;
const MAX_RECEIPT_CACHE: usize = 1024;
const RECEIVE_PADDING_MS: u64 = 2_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HubTransportLayout {
    /// `executable -- message_hub_server|message_hub_client ...`
    Multicall,
    /// `message_hub_server.exe` and `message_hub_client.exe` siblings.
    SiblingExecutables,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HubReceive {
    Data(Vec<u8>),
    Receipt {
        message_id: String,
        status: HubDeliveryStatus,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HubDeliveryStatus {
    Accepted,
    Delivered,
    Failed,
    Unconfirmed,
}

impl HubDeliveryStatus {
    fn parse(value: &str) -> Result<Self, HHError> {
        match value {
            "accepted" => Ok(Self::Accepted),
            "delivered" => Ok(Self::Delivered),
            "failed" => Ok(Self::Failed),
            "unconfirmed" => Ok(Self::Unconfirmed),
            _ => Err(fault(
                "hub_receipt",
                "protocol_error",
                "Unknown Message Hub receipt status",
            )),
        }
    }
}

struct Receipts {
    order: VecDeque<String>,
    state: HashMap<String, HubDeliveryStatus>,
}
impl Receipts {
    fn new() -> Self {
        Self {
            order: VecDeque::new(),
            state: HashMap::new(),
        }
    }
    fn record(&mut self, id: String, status: HubDeliveryStatus) {
        if self.state.insert(id.clone(), status).is_none() {
            self.order.push_back(id);
            if self.order.len() > MAX_RECEIPT_CACHE {
                if let Some(old) = self.order.pop_front() {
                    self.state.remove(&old);
                }
            }
        }
    }
}

/// An isolated IPC namespace owned by this Rust Root instance.
///
/// This is *transport ownership*, not a Native Session lifetime receipt.
/// Transport stop/EOF MUST NOT call RootCore::confirm_native_session_closed.
pub struct NativeHubEndpoint {
    server: NativeHubProcess,
    client: NativeHubProcess,
    name: String,
    endpoint: String,
    commands: String,
    events: String,
    events_handle: String,
    receives: AsyncMutex<()>,
    receipts: Mutex<Receipts>,
    stopped: AtomicBool,
}

impl NativeHubEndpoint {
    /// Opens the real Message Hub server/client CLI processes using an isolated
    /// UUID endpoint, then registers this Root's EventPort consumer.
    pub async fn open(executable: &Path, layout: HubTransportLayout) -> Result<Self, HHError> {
        if !executable.is_absolute() || !executable.is_file() {
            return Err(fault(
                "open_native_hub",
                "validation_error",
                "Native executable must be an existing absolute file",
            ));
        }
        let name = format!("hh-session-runtime-{}", Uuid::new_v4());
        let endpoint = if cfg!(windows) {
            format!(r"\\.\pipe\{name}")
        } else {
            format!("/tmp/{name}.sock")
        };
        let (server_file, client_file, server_args, client_args) = match layout {
            HubTransportLayout::Multicall => (
                executable.to_path_buf(),
                executable.to_path_buf(),
                vec![
                    OsString::from("--"),
                    OsString::from("message_hub_server"),
                    OsString::from(&endpoint),
                    OsString::from("3"),
                    OsString::from("1024"),
                    OsString::from("1024"),
                    OsString::from(HUB_ACK_TIMEOUT_MS.to_string()),
                ],
                vec![
                    OsString::from("--"),
                    OsString::from("message_hub_client"),
                    OsString::from(&endpoint),
                ],
            ),
            HubTransportLayout::SiblingExecutables => {
                let parent = executable.parent().ok_or_else(|| {
                    fault(
                        "open_native_hub",
                        "validation_error",
                        "Native executable has no parent directory",
                    )
                })?;
                let suffix = if cfg!(windows) { ".exe" } else { "" };
                (
                    parent.join(format!("message_hub_server{suffix}")),
                    parent.join(format!("message_hub_client{suffix}")),
                    vec![
                        OsString::from(&endpoint),
                        OsString::from("3"),
                        OsString::from("1024"),
                        OsString::from("1024"),
                        OsString::from(HUB_ACK_TIMEOUT_MS.to_string()),
                    ],
                    vec![OsString::from(&endpoint)],
                )
            }
        };
        let server =
            NativeHubProcess::spawn_ready(&server_file, &server_args, DEFAULT_READY_TIMEOUT)
                .await?;
        let client =
            match NativeHubProcess::spawn_ready(&client_file, &client_args, DEFAULT_READY_TIMEOUT)
                .await
            {
                Ok(client) => client,
                Err(error) => {
                    server.stop();
                    return Err(error);
                }
            };
        let identity = name
            .strip_prefix("hh-session-runtime-")
            .ok_or_else(|| fault("open_native_hub", "state_error", "Invalid owned IPC name"))?;
        let events = format!("session.{identity}.events");
        let commands = format!("session.{identity}.commands");
        let registered = match client
            .command(
                HubOperation::RegisterAddress,
                CommandFields {
                    address: events.clone(),
                    ..CommandFields::default()
                },
            )
            .await
        {
            Ok(value) => value,
            Err(error) => {
                client.stop();
                server.stop();
                return Err(error);
            }
        };
        if registered.handle.is_empty() {
            client.stop();
            server.stop();
            return Err(fault(
                "open_native_hub",
                "protocol_error",
                "Message Hub returned no EventPort handle",
            ));
        }
        Ok(Self {
            server,
            client,
            name,
            endpoint,
            commands,
            events,
            events_handle: registered.handle,
            receives: AsyncMutex::new(()),
            receipts: Mutex::new(Receipts::new()),
            stopped: AtomicBool::new(false),
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }
    pub fn command_address(&self) -> &str {
        &self.commands
    }
    pub fn event_address(&self) -> &str {
        &self.events
    }

    /// Send one already-validated Native command CBOR frame. This returns
    /// Message Hub's *send receipt ID*, not a Native command result or ACK.
    pub async fn send_cbor(&self, bytes: &[u8]) -> Result<String, HHError> {
        self.send_payload(bytes, false).await
    }

    /// Empty application payload is the original Native runtime shutdown
    /// sentinel, not a Session command and not proof of process exit.
    pub(crate) async fn send_shutdown(&self) -> Result<String, HHError> {
        self.send_payload(&[], true).await
    }

    pub(crate) fn delivery_status(&self, id: &str) -> Option<HubDeliveryStatus> {
        self.receipts.lock().ok()?.state.get(id).copied()
    }

    async fn send_payload(&self, bytes: &[u8], shutdown: bool) -> Result<String, HHError> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(fault(
                "hub_send",
                "closed",
                "Native Hub transport is stopped",
            ));
        }
        if (!shutdown && bytes.is_empty()) || bytes.len() > MAX_FRAME_BYTES {
            return Err(fault(
                "hub_send",
                "validation_error",
                "Session command CBOR must be nonempty and at most 16 MiB",
            ));
        }
        let reply = self
            .client
            .command(
                HubOperation::Send,
                CommandFields {
                    address: self.commands.clone(),
                    reply_address: self.events.clone(),
                    payload: bytes.to_vec(),
                    ..CommandFields::default()
                },
            )
            .await?;
        if reply.kind != FrameKind::Result || reply.message_id.is_empty() {
            return Err(fault(
                "hub_send",
                "protocol_error",
                "Invalid Message Hub send response",
            ));
        }
        Ok(reply.message_id)
    }

    /// Reads ONE typed transport event without upgrading it to Native closure
    /// authority. A timed-out receive yields a typed timeout error; a caller
    /// may retry without asserting that the Session has ended.
    pub async fn receive(&self, timeout: Duration) -> Result<HubReceive, HHError> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(fault(
                "hub_receive",
                "closed",
                "Native Hub transport is stopped",
            ));
        }
        let millis = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
        if millis == 0 || millis > i64::MAX as u64 - RECEIVE_PADDING_MS {
            return Err(fault(
                "hub_receive",
                "validation_error",
                "Invalid bounded receive timeout",
            ));
        }
        let _guard = self.receives.lock().await;
        let command = self.client.command(
            HubOperation::Receive,
            CommandFields {
                handle: self.events_handle.clone(),
                timeout_ms: Some(millis as i64),
                ..CommandFields::default()
            },
        );
        let response = match tokio::time::timeout(
            timeout + Duration::from_millis(RECEIVE_PADDING_MS),
            command,
        )
        .await
        {
            Ok(reply) => reply?,
            Err(_) => {
                // An abandoned Receive command can reply later under the same
                // request ID; stop rather than risk silently reassigning it.
                self.stop();
                return Err(fault(
                    "hub_receive",
                    "timeout",
                    "Message Hub receive exceeded deadline",
                ));
            }
        };
        match response.kind {
            FrameKind::Data => {
                if response.payload.is_empty() {
                    return Err(fault(
                        "hub_receive",
                        "protocol_error",
                        "Empty Native EventPort payload",
                    ));
                }
                Ok(HubReceive::Data(response.payload))
            }
            FrameKind::Receipt => {
                if response.message_id.is_empty() {
                    return Err(fault(
                        "hub_receive",
                        "protocol_error",
                        "Missing delivery receipt ID",
                    ));
                }
                let status = HubDeliveryStatus::parse(&response.status)?;
                let mut receipts = self.receipts.lock().map_err(|_| {
                    fault("hub_receive", "state_error", "Receipt cache lock poisoned")
                })?;
                receipts.record(response.message_id.clone(), status);
                Ok(HubReceive::Receipt {
                    message_id: response.message_id,
                    status,
                })
            }
            _ => Err(fault(
                "hub_receive",
                "protocol_error",
                "Unexpected Native EventPort frame kind",
            )),
        }
    }

    /// Return only application CBOR bytes, while retaining Message Hub
    /// delivery receipts as diagnostics. Rejected deliveries fail closed.
    pub async fn receive_application(&self, timeout: Duration) -> Result<Vec<u8>, HHError> {
        loop {
            match self.receive(timeout).await? {
                HubReceive::Data(bytes) => return Ok(bytes),
                HubReceive::Receipt {
                    message_id,
                    status: HubDeliveryStatus::Failed | HubDeliveryStatus::Unconfirmed,
                } => {
                    let mut error = fault(
                        "hub_delivery",
                        "dependency_error",
                        "Native command delivery is unconfirmed",
                    );
                    error.data.push(JsonValue::String(message_id));
                    return Err(error);
                }
                HubReceive::Receipt { .. } => {}
            }
        }
    }

    /// Explicitly closes only these Root-owned CLI child transports. A
    /// shutdown ACK, a Client EOF, or a clean server process exit is *not*
    /// conclusive Native Session close/dispatcher flush proof.
    pub fn stop(&self) {
        if !self.stopped.swap(true, Ordering::AcqRel) {
            self.client.stop();
            self.server.stop();
        }
    }
}
impl Drop for NativeHubEndpoint {
    fn drop(&mut self) {
        self.stop();
    }
}

fn fault(operation: &str, kind: &str, message: &str) -> HHError {
    HHError::new("native_hub_bridge", operation, kind, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retain_exact_receipt_identifiers_and_cap_memory() {
        let mut cache = Receipts::new();
        for i in 0..MAX_RECEIPT_CACHE + 10 {
            cache.record(format!("{i}"), HubDeliveryStatus::Accepted);
        }
        assert_eq!(cache.state.len(), MAX_RECEIPT_CACHE);
        assert!(!cache.state.contains_key("0"));
        cache.record(MAX_RECEIPT_CACHE.to_string(), HubDeliveryStatus::Delivered);
        assert_eq!(
            cache.state[&MAX_RECEIPT_CACHE.to_string()],
            HubDeliveryStatus::Delivered
        );
    }

    #[test]
    fn status_vocabulary_is_closed() {
        assert_eq!(
            HubDeliveryStatus::parse("delivered").unwrap(),
            HubDeliveryStatus::Delivered
        );
        assert_eq!(
            HubDeliveryStatus::parse("unconfirmed").unwrap(),
            HubDeliveryStatus::Unconfirmed
        );
        assert!(HubDeliveryStatus::parse("send_finished").is_err());
    }

    /// Opt-in direct smoke against source-built C++ Message Hub. Only isolated
    /// UUID child processes owned by this test are launched/cleaned up. This
    /// validates real Hub transport, never Native Session close or Send seal.
    #[tokio::test]
    async fn real_cpp_message_hub_child_roundtrip_when_explicit_exe_provided() {
        let Some(executable) = std::env::var_os("HH_G4_NATIVE_EXE") else {
            return;
        };
        let executable = Path::new(&executable);
        let hub = tokio::time::timeout(
            Duration::from_secs(25),
            NativeHubEndpoint::open(executable, HubTransportLayout::Multicall),
        )
        .await
        .expect("real C++ Hub startup exceeded 25s")
        .expect("real C++ Hub must open server/client children");
        let payload = vec![0x83, 0x01, 0x02, 0x03]; // CBOR [1, 2, 3]
        let receipt = hub
            .client
            .command(
                HubOperation::Send,
                CommandFields {
                    address: hub.events.clone(),
                    reply_address: hub.events.clone(),
                    payload: payload.clone(),
                    ..CommandFields::default()
                },
            )
            .await
            .expect("C++ Hub send");
        assert!(!receipt.message_id.is_empty());
        let mut observed = false;
        for _ in 0..8 {
            match hub
                .receive(Duration::from_secs(3))
                .await
                .expect("C++ Hub receive")
            {
                HubReceive::Data(message) => {
                    assert_eq!(message, payload);
                    observed = true;
                    break;
                }
                HubReceive::Receipt { .. } => {}
            }
        }
        assert!(
            observed,
            "C++ Message Hub did not deliver original CBOR bytes"
        );
        hub.stop();
    }
}
