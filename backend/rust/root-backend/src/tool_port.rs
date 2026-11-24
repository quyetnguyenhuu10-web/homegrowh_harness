//! Root-owned private ToolPort for a single Send. It routes Native's JSON
//! packets to the trusted Chat executor; it never executes or authorizes tools.
use crate::{
    native_ipc::{CommandFields, FrameKind, HubOperation, NativeHubProcess, DEFAULT_READY_TIMEOUT},
    HHError,
};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    path::Path,
    time::Duration,
};
use uuid::Uuid;

const ADDRESS: &str = "tool.execution";
const MAX_REQUEST_IDS: usize = 65536;
const MAX_PENDING: usize = 1024;

fn fault(message: &str) -> HHError {
    HHError::root("tool_port", "protocol_error", message)
}
fn decimal(v: &Value, zero: bool) -> Option<u64> {
    let s = v.as_str()?;
    if s.is_empty() || (s.len() > 1 && s.starts_with('0')) || !s.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    s.parse::<u64>().ok().filter(|n| zero || *n > 0)
}
fn valid(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty() && s.encode_utf16().count() <= 256 && !s.chars().any(|c| c.is_ascii_control())
    })
}
fn error_shape(v: &Value, depth: usize) -> bool {
    depth <= 64
        && v.as_object().is_some_and(|m| m.len() == 6)
        && ["source", "operation", "type", "message"]
            .iter()
            .all(|k| v[*k].is_string())
        && v["data"].is_array()
        && v["causes"]
            .as_array()
            .is_some_and(|a| a.iter().all(|c| error_shape(c, depth + 1)))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolOperation {
    Finish,
    Execute {
        turn_id: u64,
        tool_index: u64,
        tool_call_id: String,
    },
}

#[derive(Clone)]
pub struct ToolRequest {
    pub id: String,
    pub operation: ToolOperation,
    pub packet: Value,
}

impl ToolRequest {
    pub fn parse(packet: Value, native_pid: u32) -> Result<Self, HHError> {
        let id = packet["id"]
            .as_str()
            .ok_or_else(|| fault("Missing Native tool reply ID"))?;
        let suffix = id
            .strip_prefix("tool.reply.")
            .ok_or_else(|| fault("Invalid Native tool reply ID"))?;
        let (pid, seq) = suffix
            .split_once('.')
            .ok_or_else(|| fault("Invalid Native tool reply ID"))?;
        if packet["version"] != 1
            || !valid(&packet["id"])
            || pid != native_pid.to_string()
            || decimal(&Value::String(seq.to_owned()), false).is_none()
        {
            return Err(fault(
                "Native tool packet has invalid version or owner identity",
            ));
        }
        let operation = match packet["operation"].as_str() {
            Some("finish") => ToolOperation::Finish,
            Some("execute") => {
                let call = &packet["call"];
                if !valid(&call["id"])
                    || !valid(&call["function"]["name"])
                    || !call["function"]["arguments"].is_string()
                    || !matches!(
                        packet["lane"].as_str(),
                        Some("ordinary" | "batch" | "isolated")
                    )
                {
                    return Err(fault("Invalid Native tool call"));
                }
                ToolOperation::Execute {
                    turn_id: decimal(&packet["turn_id"], false)
                        .ok_or_else(|| fault("Invalid Native tool turn ID"))?,
                    tool_index: decimal(&packet["tool_index"], true)
                        .ok_or_else(|| fault("Invalid Native tool index"))?,
                    tool_call_id: call["id"].as_str().unwrap().to_owned(),
                }
            }
            _ => return Err(fault("Unsupported Native tool operation")),
        };
        Ok(Self {
            id: id.to_owned(),
            operation,
            packet,
        })
    }
    pub(crate) fn validate_reply(&self, reply: &Value) -> Result<(), HHError> {
        if reply["version"] != 1
            || reply["id"] != self.id
            || reply.get("value").is_none()
            || reply.get("error").is_none()
            || !reply["events"].as_array().is_some_and(|a| {
                a.iter().all(|e| {
                    valid(&e["source"])
                        && valid(&e["type"])
                        && e["type"] != "tool_result"
                        && e["level"].as_u64().is_some_and(|l| l <= 5)
                        && e.get("data").is_some()
                        && e["references"].as_array().is_some_and(|refs| {
                            refs.iter()
                                .all(|r| r["type"].is_string() && r["value"].is_string())
                        })
                })
            })
        {
            return Err(fault("Invalid executor acknowledgment envelope"));
        }
        if !reply["error"].is_null() {
            if reply["operation"] != "failed"
                || !reply["value"].is_null()
                || !error_shape(&reply["error"], 0)
            {
                return Err(fault("Invalid executor failure acknowledgment"));
            }
            return Ok(());
        }
        match &self.operation {
            ToolOperation::Finish if reply["operation"] == "finished" => Ok(()),
            ToolOperation::Execute { tool_call_id, .. } if reply["operation"] == "executed" => {
                let value = &reply["value"];
                if value["tool_call"] != self.packet["call"]
                    || value["result_message"]["role"] != "tool"
                    || value["result_message"]["tool_call_id"] != *tool_call_id
                    || value["result_message"].get("content").is_none()
                {
                    return Err(fault(
                        "Executor changed original Native tool call or result identity",
                    ));
                }
                Ok(())
            }
            _ => Err(fault(
                "Executor acknowledgment does not match Native operation",
            )),
        }
    }

    pub(crate) fn validate_progress(&self, events: &Value) -> Result<(), HHError> {
        if !matches!(self.operation, ToolOperation::Execute { .. })
            || !events
                .as_array()
                .is_some_and(|a| a.len() <= 1024 && a.iter().all(valid_event))
        {
            return Err(fault("Invalid original Native tool progress"));
        }
        Ok(())
    }
}

fn valid_event(e: &Value) -> bool {
    valid(&e["source"])
        && valid(&e["type"])
        && e["type"] != "tool_result"
        && e["level"].as_u64().is_some_and(|l| l <= 5)
        && e.get("data").is_some()
        && e["references"].as_array().is_some_and(|refs| {
            refs.iter()
                .all(|r| r["type"].is_string() && r["value"].is_string())
        })
}

/// Transport instance only; the actual Chat lease and authorization live
/// outside this type. Dropping it closes only these owned children.
pub struct ToolPort {
    server: NativeHubProcess,
    client: NativeHubProcess,
    endpoint: String,
    inbox: String,
    seen: HashSet<String>,
    pending: HashMap<String, ToolRequest>,
    stopped: bool,
}

impl ToolPort {
    pub async fn open(executable: &Path) -> Result<Self, HHError> {
        if !executable.is_absolute() || !executable.is_file() {
            return Err(fault("Invalid Native executable path"));
        }
        let endpoint = format!(r"\\.\pipe\hh-session-tool-{}", Uuid::new_v4());
        let args: Vec<OsString> = [
            "--",
            "message_hub_server",
            &endpoint,
            "3",
            "1024",
            "1024",
            "30000",
        ]
        .iter()
        .map(OsString::from)
        .collect();
        let server =
            NativeHubProcess::spawn_ready(executable, &args, DEFAULT_READY_TIMEOUT).await?;
        let args: Vec<OsString> = ["--", "message_hub_client", &endpoint]
            .iter()
            .map(OsString::from)
            .collect();
        let client =
            NativeHubProcess::spawn_ready(executable, &args, DEFAULT_READY_TIMEOUT).await?;
        let registration = client
            .command(
                HubOperation::RegisterAddress,
                CommandFields {
                    address: ADDRESS.into(),
                    ..Default::default()
                },
            )
            .await?;
        if registration.kind != FrameKind::Result || registration.handle.is_empty() {
            return Err(fault("ToolPort registration did not return an inbox"));
        }
        Ok(Self {
            server,
            client,
            endpoint,
            inbox: registration.handle,
            seen: HashSet::new(),
            pending: HashMap::new(),
            stopped: false,
        })
    }
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }
    pub fn address(&self) -> &'static str {
        ADDRESS
    }
    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    pub async fn receive(
        &mut self,
        native_pid: u32,
        timeout: Duration,
    ) -> Result<ToolRequest, HHError> {
        let ms = i64::try_from(timeout.as_millis())
            .ok()
            .filter(|n| *n > 0 && *n <= 60000)
            .ok_or_else(|| fault("Invalid ToolPort receive timeout"))?;
        if self.stopped
            || native_pid == 0
            || self.pending.len() >= MAX_PENDING
            || self.seen.len() >= MAX_REQUEST_IDS
        {
            return Err(fault("ToolPort unavailable or request capacity exhausted"));
        }
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(HHError::root(
                    "tool_port",
                    "timeout",
                    "ToolPort receive timed out",
                ));
            }
            let reply = tokio::time::timeout(
                remaining + Duration::from_secs(2),
                self.client.command(
                    HubOperation::Receive,
                    CommandFields {
                        handle: self.inbox.clone(),
                        timeout_ms: Some(ms.min(remaining.as_millis().max(1) as i64)),
                        ..Default::default()
                    },
                ),
            )
            .await;
            let frame = match reply {
                Ok(r) => r?,
                Err(_) => {
                    self.stop();
                    return Err(fault("ToolPort receive command outcome is uncertain"));
                }
            };
            if frame.kind == FrameKind::Receipt {
                if matches!(frame.status.as_str(), "failed" | "unconfirmed") {
                    self.stop();
                    return Err(fault("Native ToolPort delivery failed or is unconfirmed"));
                }
                continue;
            }
            if frame.kind != FrameKind::Data {
                return Err(fault("Unexpected ToolPort frame"));
            }
            let value = serde_json::from_slice(&frame.payload)
                .map_err(|_| fault("Invalid Native ToolPort JSON"))?;
            let request = ToolRequest::parse(value, native_pid)?;
            if !frame.reply_address.is_empty() && frame.reply_address != request.id {
                return Err(fault(
                    "ToolPort reply address disagrees with packet identity",
                ));
            }
            if !self.seen.insert(request.id.clone()) {
                return Err(fault("Repeated Native ToolPort request ID"));
            }
            self.pending.insert(request.id.clone(), request.clone());
            return Ok(request);
        }
    }
    /// Accept only a packet supplied by the authenticated executor owner.
    /// A successful return is a Hub send ID, not executor lease or Send seal.
    pub async fn reply(&mut self, request_id: &str, reply: &Value) -> Result<String, HHError> {
        if self.stopped {
            return Err(fault("ToolPort is stopped"));
        }
        self.pending
            .get(request_id)
            .ok_or_else(|| fault("No pending Native tool request"))?
            .validate_reply(reply)?;
        self.send_packet(request_id, reply, true).await
    }

    /// Nonterminal original events remain tied to the pending Native call.
    pub async fn progress(&mut self, request_id: &str, events: &Value) -> Result<String, HHError> {
        if self.stopped {
            return Err(fault("ToolPort is stopped"));
        }
        self.pending
            .get(request_id)
            .ok_or_else(|| fault("No pending Native tool request"))?
            .validate_progress(events)?;
        let packet = serde_json::json!({"version":1,"id":request_id,"operation":"event",
            "events":events,"value":null,"error":null});
        self.send_packet(request_id, &packet, false).await
    }

    async fn send_packet(
        &mut self,
        request_id: &str,
        reply: &Value,
        final_packet: bool,
    ) -> Result<String, HHError> {
        let payload =
            serde_json::to_vec(reply).map_err(|_| fault("Cannot encode executor reply"))?;
        let result = tokio::time::timeout(
            Duration::from_secs(32),
            self.client.command(
                HubOperation::Send,
                CommandFields {
                    address: request_id.into(),
                    payload,
                    ..Default::default()
                },
            ),
        )
        .await;
        let result = match result {
            Ok(result) => result,
            Err(_) => {
                self.stop();
                return Err(fault("Native ToolPort send outcome is uncertain"));
            }
        };
        match result {
            Ok(frame) if frame.kind == FrameKind::Result && !frame.message_id.is_empty() => {
                if final_packet {
                    self.pending.remove(request_id);
                }
                Ok(frame.message_id)
            }
            Ok(_) => {
                self.stop();
                Err(fault("Invalid ToolPort send receipt"))
            }
            Err(error) => {
                self.stop();
                Err(error)
            }
        }
    }
    pub fn stop(&mut self) {
        if !self.stopped {
            self.stopped = true;
            self.pending.clear();
            self.client.stop();
            self.server.stop();
        }
    }
}

impl Drop for ToolPort {
    fn drop(&mut self) {
        self.stop();
    }
}
