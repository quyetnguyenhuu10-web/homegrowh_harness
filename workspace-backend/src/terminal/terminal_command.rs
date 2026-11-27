//! Chat's native terminal command owner. The connector is solely the external
//! Hub transport; command validation, wire encoding, correlation and cleanup live here.
use crate::backend::terminal_reply_assembler::{
    CborValue, ChatTerminalReplyAssembler, encode_cbor, fault,
};
use crate::dependencies::{
    desktop_session_terminal_inbox::valid_conversation_id, error_contract::HhError,
    message_hub_channel::HubClient, message_hub_wire::FrameKind,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::Duration;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct TerminalCommandInput {
    pub conversation_id: String,
    pub repository_path: String,
    pub conversation_directory: String,
    pub executable: String,
    pub runtime_path: String,
    pub network: String,
    pub host_loopback: bool,
    pub delta_endpoint: String,
    pub delta_address: String,
    pub plan: Value,
    pub timeout: Duration,
}
#[derive(Debug)]
pub struct TerminalHubMessage {
    pub kind: String,
    pub address: String,
    pub message_id: String,
    pub status: String,
    pub payload: Vec<u8>,
}

#[allow(async_fn_in_trait)]
pub trait TerminalCommandHub {
    async fn register(&mut self, address: &str) -> Result<String, HhError>;
    async fn send(
        &mut self,
        address: &str,
        payload: &[u8],
        reply_address: &str,
    ) -> Result<String, HhError>;
    /// Must be an awaited external receive. Dropping it must be cancellation safe;
    /// close_join must terminate and join any underlying in-flight receive.
    async fn receive(&mut self, handle: &str) -> Result<TerminalHubMessage, HhError>;
    async fn close_join(&mut self) -> Result<(), HhError>;
}
#[allow(async_fn_in_trait)]
pub trait TerminalCommandConnector {
    type Hub: TerminalCommandHub;
    async fn connect(&self, endpoint: &str, executable: &str) -> Result<Self::Hub, HhError>;
}
/// Connect directly to an existing Native peer. The executable argument belongs
/// to the legacy CLI connector; this owner neither starts nor probes a daemon.
#[derive(Debug, Default, Clone, Copy)]
pub struct DirectTerminalConnector;
impl TerminalCommandConnector for DirectTerminalConnector {
    type Hub = HubClient;
    async fn connect(&self, endpoint: &str, _executable: &str) -> Result<HubClient, HhError> {
        HubClient::connect(endpoint).await
    }
}
impl TerminalCommandHub for HubClient {
    async fn register(&mut self, address: &str) -> Result<String, HhError> {
        HubClient::register(self, address).await
    }
    async fn send(
        &mut self,
        address: &str,
        payload: &[u8],
        reply_address: &str,
    ) -> Result<String, HhError> {
        HubClient::send(self, address, payload, Some(reply_address)).await
    }
    async fn receive(&mut self, handle: &str) -> Result<TerminalHubMessage, HhError> {
        let frame = HubClient::receive(self, handle).await?;
        let kind = match frame.kind {
            FrameKind::Data => "data",
            FrameKind::Receipt => "receipt",
            _ => return Err(fault("Unexpected native terminal Hub message")),
        };
        Ok(TerminalHubMessage {
            kind: kind.into(),
            address: frame.address,
            message_id: frame.message_id,
            status: frame.status,
            payload: frame.payload,
        })
    }
    async fn close_join(&mut self) -> Result<(), HhError> {
        HubClient::close_join(self).await
    }
}
pub fn validate_terminal_command(input: &TerminalCommandInput) -> Result<(), HhError> {
    let valid_plan =
        input
            .plan
            .as_object()
            .is_some_and(|p| match p.get("operation").and_then(Value::as_str) {
                Some("terminal_shutdown") => p.len() == 1,
                Some("terminal_command") => {
                    p.get("action").and_then(Value::as_str) == Some("finish_early")
                        && p.get("terminalId")
                            .and_then(Value::as_str)
                            .and_then(|s| s.strip_prefix("term-"))
                            .is_some_and(|s| {
                                !s.is_empty()
                                    && s.bytes().all(|b| {
                                        b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
                                    })
                            })
                        && p.get("message")
                            .is_none_or(|v| v.as_str().is_some_and(|s| s.len() <= 16384))
                        && p.keys().all(|k| {
                            matches!(
                                k.as_str(),
                                "operation" | "action" | "terminalId" | "message"
                            )
                        })
                }
                _ => false,
            });
    if !valid_conversation_id(&input.conversation_id)
        || !valid_plan
        || !matches!(input.network.as_str(), "none" | "internet_client")
        || input.delta_endpoint.is_empty()
        || input.delta_address.is_empty()
    {
        return Err(fault("Invalid Chat-owned native terminal control"));
    }
    Ok(())
}
pub fn terminal_endpoint(conversation_id: &str, windows: bool) -> String {
    if windows {
        format!(r"\\.\pipe\hh-terminal-v2-{conversation_id}")
    } else {
        format!("/tmp/hh-terminal-v2-{conversation_id}.sock")
    }
}
/// Same byte-level scope as Native: SHA-256(endpoint + NUL + address).
/// Route generations get independent residents; no existing daemon is rebound.
pub fn terminal_endpoint_for_route(conversation_id: &str, windows: bool, delta_endpoint: &str, delta_address: &str) -> String {
    if delta_endpoint.is_empty() && delta_address.is_empty() {
        return terminal_endpoint(conversation_id, windows);
    }
    let mut hash = Sha256::new();
    hash.update(delta_endpoint.as_bytes());
    hash.update([0]);
    hash.update(delta_address.as_bytes());
    let scoped = format!("{conversation_id}-g-{:x}", hash.finalize());
    terminal_endpoint(&scoped, windows)
}
fn request_wire(
    input: &TerminalCommandInput,
    address: &str,
    request_id: &str,
) -> Result<Vec<u8>, HhError> {
    let v = json!({
        "version":1,"owner_id":input.conversation_id,"conversation_id":input.conversation_id,
        "workspace":input.repository_path,"runtime_path":input.runtime_path,
        "conversation_db_path":input.conversation_directory,"terminal_delta_endpoint":input.delta_endpoint,
        "terminal_delta_address":input.delta_address,"timeout_ms":u32::MAX,"network":input.network,
        "host_loopback":input.host_loopback,"plan":input.plan,"reply_address":address,"request_id":request_id
    });
    encode_cbor(&CborValue::from_json(v)?)
}
async fn receive_reply<H: TerminalCommandHub>(
    hub: &mut H,
    handle: &str,
    request_id: &str,
    reply_address: &str,
    sent_message_id: &str,
) -> Result<Option<CborValue>, HhError> {
    let mut assembler = ChatTerminalReplyAssembler::new(request_id);
    loop {
        let msg = hub.receive(handle).await?;
        if msg.address != reply_address || msg.message_id.is_empty() {
            let mut error = fault("Uncorrelated native terminal Hub message");
            error.data.push(json!({"address":msg.address,"message_id":msg.message_id,"expected_address":reply_address}));
            return Err(error);
        }
        match msg.kind.as_str() {
            "receipt" => {
                if msg.message_id != sent_message_id {
                    let mut error = fault("Uncorrelated native terminal Hub receipt");
                    error.data.push(json!({"message_id":msg.message_id,"expected_message_id":sent_message_id,"address":msg.address,"status":msg.status}));
                    return Err(error);
                }
                if !matches!(msg.status.as_str(), "accepted" | "delivered") {
                    let mut error = fault("Native terminal delivery failed");
                    error.data.push(json!({"status":msg.status}));
                    return Err(error);
                }
                continue;
            }
            "data" => {}
            _ => return Err(fault("Unexpected native terminal Hub message")),
        }
        let Some(reply) = assembler.accept(&msg.payload)? else {
            continue;
        };
        if reply.get("request_id").and_then(CborValue::text) != Some(request_id) {
            return Err(fault("Uncorrelated native terminal reply"));
        }
        match reply.get("ok").and_then(CborValue::boolean) {
            Some(true) => return Ok(reply.get("value").cloned()),
            Some(false) => {
                let invalid = || fault("Invalid native terminal error");
                let raw = reply.get("error").cloned().ok_or_else(invalid)?;
                let value = raw.into_json().map_err(|cause| {
                    HhError::with_causes(
                        "chat_workspace",
                        "terminal_command",
                        "protocol_error",
                        "Invalid native terminal error",
                        vec![],
                        vec![cause],
                    )
                })?;
                let error = HhError::from_wire(value).map_err(|_| invalid())?;
                return Err(error);
            }
            None => return Err(fault("Uncorrelated native terminal reply")),
        }
    }
}
#[derive(Debug, Clone)]
pub struct TerminalCommandReply {
    pub request_id: String,
    pub value: Option<CborValue>,
}
pub async fn run_chat_terminal_command<C: TerminalCommandConnector>(
    input: &TerminalCommandInput,
    connector: &C,
) -> Result<TerminalCommandReply, HhError> {
    validate_terminal_command(input)?;
    let endpoint = terminal_endpoint_for_route(&input.conversation_id, cfg!(windows), &input.delta_endpoint, &input.delta_address);
    let mut hub = connector.connect(&endpoint, &input.executable).await?;
    let result = async {
        let address = format!("chat.terminal.reply.{}", Uuid::new_v4());
        let request_id = Uuid::new_v4().to_string();
        let handle = hub.register(&address).await?;
        let wire = request_wire(input, &address, &request_id)?;
        // A Hub receipt is transport acceptance only. Never return it as result.
        let sent_message_id = hub
            .send(
                &format!("terminal.{}.commands", input.conversation_id),
                &wire,
                &address,
            )
            .await?;
        if sent_message_id.is_empty() {
            return Err(fault("Missing native terminal Hub message identity"));
        }
        let value = tokio::time::timeout(
            input.timeout,
            receive_reply(&mut hub, &handle, &request_id, &address, &sent_message_id),
        )
        .await
        .map_err(|_| {
            let mut error = fault("Native terminal acknowledgement timed out");
            error.data.push(json!({"endpoint":endpoint}));
            error
        })??;
        Ok(TerminalCommandReply { request_id, value })
    }
    .await;
    let cleanup = hub.close_join().await;
    match (result, cleanup) {
        (Ok(value), Ok(())) => Ok(value),
        (Err(error), Ok(())) | (Ok(_), Err(error)) => Err(error),
        (Err(error), Err(cleanup)) => Err(HhError::aggregate(
            "chat_workspace",
            "terminal_command",
            "Terminal command and Hub cleanup failed",
            vec![],
            vec![error, cleanup],
        )),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::terminal_reply_assembler::decode_cbor;
    use std::sync::{Arc, Mutex};
    #[derive(Default)]
    struct Trace {
        wire: Option<CborValue>,
        closed: bool,
        receives: usize,
        connects: usize,
        fail: Option<HhError>,
        wrong_receipt_id: bool,
        wrong_address: bool,
    }
    struct Connector(Arc<Mutex<Trace>>);
    struct Hub(Arc<Mutex<Trace>>);
    impl TerminalCommandConnector for Connector {
        type Hub = Hub;
        async fn connect(&self, endpoint: &str, _: &str) -> Result<Hub, HhError> {
            assert_eq!(endpoint, terminal_endpoint_for_route("c_1", cfg!(windows), "ep", "addr"));
            self.0.lock().unwrap().connects += 1;
            Ok(Hub(self.0.clone()))
        }
    }
    impl TerminalCommandHub for Hub {
        async fn register(&mut self, address: &str) -> Result<String, HhError> {
            assert!(address.starts_with("chat.terminal.reply."));
            Ok("h".into())
        }
        async fn send(
            &mut self,
            address: &str,
            payload: &[u8],
            reply: &str,
        ) -> Result<String, HhError> {
            assert_eq!(address, "terminal.c_1.commands");
            let wire = decode_cbor(payload)?;
            assert_eq!(
                wire.get("reply_address").and_then(CborValue::text),
                Some(reply)
            );
            self.0.lock().unwrap().wire = Some(wire);
            Ok("transport-message-id".into())
        }
        async fn receive(&mut self, _: &str) -> Result<TerminalHubMessage, HhError> {
            let mut t = self.0.lock().unwrap();
            t.receives += 1;
            let address = t
                .wire
                .as_ref()
                .unwrap()
                .get("reply_address")
                .unwrap()
                .text()
                .unwrap()
                .to_owned();
            let address = if t.wrong_address {
                "other-address".into()
            } else {
                address
            };
            if t.receives == 1 {
                return Ok(TerminalHubMessage {
                    kind: "receipt".into(),
                    address,
                    message_id: if t.wrong_receipt_id {
                        "other-message-id".into()
                    } else {
                        "transport-message-id".into()
                    },
                    status: "accepted".into(),
                    payload: vec![],
                });
            }
            let id = t.wire.as_ref().unwrap().get("request_id").unwrap().clone();
            let v = if let Some(e) = &t.fail {
                CborValue::map([
                    ("request_id", id),
                    ("ok", CborValue::Bool(false)),
                    (
                        "error",
                        CborValue::from_json(serde_json::to_value(e).unwrap())?,
                    ),
                ])
            } else {
                CborValue::map([
                    ("request_id", id),
                    ("ok", CborValue::Bool(true)),
                    (
                        "value",
                        CborValue::map([("stopped", CborValue::Bool(true))]),
                    ),
                ])
            };
            Ok(TerminalHubMessage {
                kind: "data".into(),
                address,
                message_id: "native-reply-message-id".into(),
                status: String::new(),
                payload: encode_cbor(&v)?,
            })
        }
        async fn close_join(&mut self) -> Result<(), HhError> {
            self.0.lock().unwrap().closed = true;
            Ok(())
        }
    }
    fn input() -> TerminalCommandInput {
        TerminalCommandInput {
            conversation_id: "c_1".into(),
            repository_path: "repo".into(),
            conversation_directory: "chat/c_1".into(),
            executable: "native".into(),
            runtime_path: "runtime".into(),
            network: "none".into(),
            host_loopback: false,
            delta_endpoint: "ep".into(),
            delta_address: "addr".into(),
            plan: json!({"operation":"terminal_shutdown"}),
            timeout: Duration::from_secs(2),
        }
    }
    #[tokio::test]
    async fn exact_wire_receipt_not_reply_and_native_error() {
        let trace = Arc::new(Mutex::new(Trace::default()));
        let connector = Connector(trace.clone());
        let reply = run_chat_terminal_command(&input(), &connector)
            .await
            .unwrap();
        assert_eq!(
            reply
                .value
                .unwrap()
                .get("stopped")
                .and_then(CborValue::boolean),
            Some(true)
        );
        {
            let t = trace.lock().unwrap();
            assert!(t.closed);
            assert_eq!(t.receives, 2);
            let w = t.wire.as_ref().unwrap();
            assert_eq!(w.get("owner_id").and_then(CborValue::text), Some("c_1"));
            assert_eq!(
                w.get("timeout_ms").and_then(CborValue::unsigned),
                Some(u32::MAX.into())
            );
        }
        let native = HhError::with_causes(
            "native",
            "stop",
            "system_error",
            "failed",
            vec![json!({"code":5})],
            vec![HhError::new("os", "close", "system_error", "denied")],
        );
        *trace.lock().unwrap() = Trace {
            fail: Some(native.clone()),
            ..Trace::default()
        };
        assert_eq!(
            run_chat_terminal_command(&input(), &connector)
                .await
                .unwrap_err(),
            native
        );
        assert!(trace.lock().unwrap().closed);
    }
    #[tokio::test]
    async fn wrong_receipt_id_or_address_rejected_before_reply() {
        for (wrong_receipt_id, wrong_address, expected) in [
            (true, false, "Uncorrelated native terminal Hub receipt"),
            (false, true, "Uncorrelated native terminal Hub message"),
        ] {
            let trace = Arc::new(Mutex::new(Trace {
                wrong_receipt_id,
                wrong_address,
                ..Trace::default()
            }));
            let connector = Connector(trace.clone());
            let error = run_chat_terminal_command(&input(), &connector)
                .await
                .unwrap_err();
            assert_eq!(error.message, expected);
            let t = trace.lock().unwrap();
            assert!(t.closed);
            assert_eq!(t.receives, 1);
        }
    }
    #[test]
    fn route_generation_scope_is_stable_and_unambiguous() {
        let route = terminal_endpoint_for_route("c_1", true, "ep", "addr");
        assert_eq!(route, terminal_endpoint_for_route("c_1", true, "ep", "addr"));
        assert!(route.starts_with(r"\\.\pipe\hh-terminal-v2-c_1-g-"));
        for (owner, ep, address) in [("c_2", "ep", "addr"), ("c_1", "ep2", "addr"), ("c_1", "ep", "addr2"), ("c_1", "epa", "ddr")] {
            assert_ne!(route, terminal_endpoint_for_route(owner, true, ep, address));
        }
        assert_eq!(terminal_endpoint_for_route("c_1", true, "", ""), terminal_endpoint("c_1", true));
    }
    #[tokio::test]
    async fn invalid_plan_never_connects() {
        let trace = Arc::new(Mutex::new(Trace::default()));
        let connector = Connector(trace.clone());
        let mut input = input();
        input.plan = json!({"operation":"terminal_shutdown","extra":true});
        assert!(run_chat_terminal_command(&input, &connector).await.is_err());
        assert_eq!(trace.lock().unwrap().connects, 0);
    }
}
