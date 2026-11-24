//! Per-Send Native -> Root SSE -> authenticated Chat executor -> Native bridge.
//! One actor owns the private Hub and all pending/replay state. This is not
//! an executor: Chat prepares its resident lease before admitting Send.
use crate::{
    tool_port::{ToolOperation, ToolPort, ToolRequest},
    ConversationId, HHError, SendId,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

const MAX_CALLS: usize = 65536;
const MAX_PROGRESS_BYTES: usize = 32 * 1024 * 1024;
const MAX_RECEIPTS: usize = 2048;

fn fault(message: &str) -> HHError {
    HHError::root("tool_broker", "validation_error", message)
}
fn closed() -> HHError {
    HHError::root(
        "tool_broker",
        "cancelled",
        "Tool bridge ended before acknowledgment",
    )
}

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub struct SendOwner {
    pub conversation: ConversationId,
    pub send: SendId,
}

impl SendOwner {
    fn parse(v: &Value) -> Result<Self, HHError> {
        Ok(Self {
            conversation: ConversationId::parse(
                v["conversationId"]
                    .as_str()
                    .ok_or_else(|| fault("Missing conversationId"))?,
            )?,
            send: SendId::parse(
                v["sendId"]
                    .as_str()
                    .ok_or_else(|| fault("Missing sendId"))?,
            )?,
        })
    }
    fn matches(&self, v: &Value) -> bool {
        v["conversationId"].as_str() == Some(self.conversation.as_str())
            && v["sendId"].as_str() == Some(self.send.as_str())
    }
}

/// Root-lifetime receipts survive removal of the local Send route. Only the
/// actor that forwarded a validated final packet may create a receipt.
#[derive(Default)]
struct ResultLedger {
    receipts: HashMap<String, (SendOwner, String)>,
    order: VecDeque<String>,
}

impl ResultLedger {
    fn check(&self, owner: &SendOwner, id: &str, digest: &str) -> Result<bool, HHError> {
        match self.receipts.get(id) {
            None => Ok(false),
            Some((prior, hash)) if prior == owner && hash == digest => Ok(true),
            Some(_) => Err(fault("Changed or cross-owner tool result replay")),
        }
    }
    fn record(&mut self, owner: &SendOwner, id: &str, digest: String) -> Result<(), HHError> {
        if self.check(owner, id, &digest)? {
            return Ok(());
        }
        self.receipts.insert(id.to_owned(), (owner.clone(), digest));
        self.order.push_back(id.to_owned());
        if self.order.len() > MAX_RECEIPTS {
            if let Some(expired) = self.order.pop_front() {
                self.receipts.remove(&expired);
            }
        }
        Ok(())
    }
}
type SharedLedger = Arc<Mutex<ResultLedger>>;
fn result_identity(input: &Value) -> Result<(&str, String), HHError> {
    let id = input["requestId"]
        .as_str()
        .ok_or_else(|| fault("Missing HTTP tool request ID"))?;
    let bytes = serde_json::to_vec(input).map_err(|_| fault("Cannot encode tool result"))?;
    Ok((id, crate::sha256::hex_sha256(&bytes)))
}
fn recorded(ledger: &SharedLedger, owner: &SendOwner, input: &Value) -> Result<bool, HHError> {
    let (id, digest) = result_identity(input)?;
    ledger
        .lock()
        .map_err(|_| fault("Tool result ledger poisoned"))?
        .check(owner, id, &digest)
}

struct Pending {
    request: ToolRequest,
    rpc_id: String,
    args: Value,
    operation: &'static str,
    progress: Vec<Value>,
    progress_bytes: usize,
}

impl Pending {
    fn new(owner: &SendOwner, request: ToolRequest) -> Self {
        let mut args = json!({"conversationId":owner.conversation.as_str(),"sendId":owner.send.as_str(),"packet":request.packet});
        let operation = match &request.operation {
            ToolOperation::Finish => "executor.tool_finish",
            ToolOperation::Execute {
                turn_id,
                tool_index,
                tool_call_id,
            } => {
                args["turnId"] = json!(turn_id.to_string());
                args["toolIndex"] = json!(tool_index.to_string());
                args["toolCallId"] = json!(tool_call_id);
                "executor.tool_dispatch"
            }
        };
        Self {
            request,
            rpc_id: Uuid::new_v4().to_string(),
            args,
            operation,
            progress: Vec::new(),
            progress_bytes: 0,
        }
    }
    fn frame(&self) -> Value {
        json!({"kind":"tool_request","requestId":self.rpc_id,"operation":self.operation,
            "conversationId":self.args["conversationId"],"sendId":self.args["sendId"],"args":self.args})
    }
    fn matches_coordinates(&self, input: &Value) -> bool {
        [
            "conversationId",
            "sendId",
            "turnId",
            "toolIndex",
            "toolCallId",
        ]
        .iter()
        .all(|k| input.get(*k) == self.args.get(*k))
    }
    fn progress_suffix(&self, input: &Value) -> Result<Vec<Value>, HHError> {
        if !self.matches_coordinates(input) || input["requestId"] != self.request.id {
            return Err(fault("Progress has no matching pending Native call"));
        }
        self.request.validate_progress(&input["events"])?;
        let offset = input["offset"]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .filter(|v| *v <= self.progress.len())
            .ok_or_else(|| fault("Progress skipped a Native event offset"))?;
        let events = input["events"].as_array().unwrap();
        let overlap = events.len().min(self.progress.len() - offset);
        if events[..overlap] != self.progress[offset..offset + overlap] {
            return Err(fault("Progress retry changed original accepted events"));
        }
        Ok(events[overlap..].to_vec())
    }
    fn final_suffix(&self, input: &Value) -> Result<Value, HHError> {
        if !self.matches_coordinates(input)
            || input["requestId"] != self.rpc_id
            || input["operation"] != self.operation
        {
            return Err(fault(
                "Executor result route does not match pending Native call",
            ));
        }
        let mut packet = input["packet"].clone();
        self.request.validate_reply(&packet)?;
        let events = packet["events"].as_array().unwrap();
        if !events.starts_with(&self.progress) {
            return Err(fault(
                "Executor final packet changed previously forwarded progress",
            ));
        }
        packet["events"] = json!(&events[self.progress.len()..]);
        Ok(packet)
    }
}

enum Command {
    Result(Value, oneshot::Sender<Result<(), HHError>>),
    Progress(Value, oneshot::Sender<Result<(), HHError>>),
    Stop(oneshot::Sender<()>),
}

/// Cloneable HTTP-side route. The composing Root must authenticate callers
/// before invoking these methods. An HTTP disconnect does not cancel an
/// already admitted actor operation or cause the tool to run again.
#[derive(Clone)]
pub struct ToolBrokerHandle {
    owner: SendOwner,
    tx: mpsc::Sender<Command>,
    ledger: SharedLedger,
}

impl ToolBrokerHandle {
    pub fn owner(&self) -> &SendOwner {
        &self.owner
    }
    pub async fn result(&self, input: Value) -> Result<(), HHError> {
        if !self.owner.matches(&input) {
            return Err(fault("Tool result belongs to another Send"));
        }
        if recorded(&self.ledger, &self.owner, &input)? {
            return Ok(());
        }
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Command::Result(input, tx))
            .await
            .map_err(|_| closed())?;
        rx.await.map_err(|_| closed())?
    }
    pub async fn progress(&self, input: Value) -> Result<(), HHError> {
        if !self.owner.matches(&input) {
            return Err(fault("Tool progress belongs to another Send"));
        }
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Command::Progress(input, tx))
            .await
            .map_err(|_| closed())?;
        rx.await.map_err(|_| closed())?
    }
    /// Stops the Root-local bridge, not the Chat-owned executor lease.
    /// Caller must independently establish Native cancellation/closure before
    /// releasing an executor lease; this method alone is not that evidence.
    pub async fn stop(&self) -> Result<(), HHError> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Command::Stop(tx))
            .await
            .map_err(|_| closed())?;
        rx.await.map_err(|_| closed())
    }
}

pub struct ToolBroker {
    owner: SendOwner,
    port: ToolPort,
    rx: mpsc::Receiver<Command>,
    pending: HashMap<String, Pending>,
    rpc: HashMap<String, String>,
    calls: HashSet<String>,
    slots: HashSet<(u64, u64)>,
    ledger: SharedLedger,
    progress_bytes: usize,
}

impl ToolBroker {
    /// Open only for an already admitted Send whose Chat executor is prepared.
    /// This operation allocates a local private route, not a Chat lease.
    pub async fn open(
        owner: SendOwner,
        executable: &Path,
    ) -> Result<(Self, ToolBrokerHandle), HHError> {
        Self::open_with_ledger(
            owner,
            executable,
            Arc::new(Mutex::new(ResultLedger::default())),
        )
        .await
    }
    async fn open_with_ledger(
        owner: SendOwner,
        executable: &Path,
        ledger: SharedLedger,
    ) -> Result<(Self, ToolBrokerHandle), HHError> {
        let port = ToolPort::open(executable).await?;
        let (tx, rx) = mpsc::channel(16);
        let handle = ToolBrokerHandle {
            owner: owner.clone(),
            tx,
            ledger: Arc::clone(&ledger),
        };
        Ok((
            Self {
                owner,
                port,
                rx,
                pending: HashMap::new(),
                rpc: HashMap::new(),
                calls: HashSet::new(),
                slots: HashSet::new(),
                ledger,
                progress_bytes: 0,
            },
            handle,
        ))
    }
    pub fn endpoint(&self) -> &str {
        self.port.endpoint()
    }
    fn accept(
        &mut self,
        request: ToolRequest,
        emit: &mut impl FnMut(&Value) -> Result<(), HHError>,
    ) -> Result<(), HHError> {
        if let ToolOperation::Execute {
            turn_id,
            tool_index,
            tool_call_id,
        } = &request.operation
        {
            if self.calls.len() >= MAX_CALLS
                || self.calls.contains(tool_call_id)
                || self.slots.contains(&(*turn_id, *tool_index))
            {
                return Err(fault(
                    "Native tool call or slot was already issued for this Send",
                ));
            }
            self.calls.insert(tool_call_id.clone());
            self.slots.insert((*turn_id, *tool_index));
        }
        let p = Pending::new(&self.owner, request);
        let frame = p.frame();
        self.rpc.insert(p.rpc_id.clone(), p.request.id.clone());
        self.pending.insert(p.request.id.clone(), p);
        emit(&frame)
    }
    async fn progress(&mut self, input: &Value) -> Result<(), HHError> {
        let id = input["requestId"]
            .as_str()
            .ok_or_else(|| fault("Missing Native progress ID"))?;
        let pending = self
            .pending
            .get_mut(id)
            .ok_or_else(|| fault("Stale Native progress"))?;
        let suffix = pending.progress_suffix(input)?;
        if suffix.is_empty() {
            return Ok(());
        }
        let bytes = serde_json::to_vec(&suffix)
            .map_err(|_| fault("Cannot size progress"))?
            .len();
        if self.progress_bytes.saturating_add(bytes) > MAX_PROGRESS_BYTES {
            return Err(fault("Native tool progress capacity exceeded"));
        }
        self.port.progress(id, &json!(suffix)).await?;
        self.progress_bytes += bytes;
        pending.progress_bytes += bytes;
        pending.progress.extend(suffix);
        Ok(())
    }
    async fn result(&mut self, input: &Value) -> Result<(), HHError> {
        let (rpc_id, digest) = result_identity(input)?;
        if self
            .ledger
            .lock()
            .map_err(|_| fault("Tool result ledger poisoned"))?
            .check(&self.owner, rpc_id, &digest)?
        {
            return Ok(());
        }
        let id = self
            .rpc
            .get(rpc_id)
            .ok_or_else(|| fault("Unknown or stale HTTP tool request ID"))?
            .clone();
        let p = self
            .pending
            .get(&id)
            .ok_or_else(|| fault("Missing pending Native tool call"))?;
        let packet = p.final_suffix(input)?;
        self.port.reply(&id, &packet).await?;
        let p = self.pending.remove(&id).expect("single actor pending");
        self.progress_bytes -= p.progress_bytes;
        self.rpc.remove(rpc_id);
        self.ledger
            .lock()
            .map_err(|_| fault("Tool result ledger poisoned"))?
            .record(&self.owner, rpc_id, digest)?;
        Ok(())
    }
    /// Drive concurrently with the Native command owner. The short bounded
    /// receive is never abandoned by selecting away an in-flight IPC command.
    /// Native tool replies and progress are serialized in this one lane.
    pub async fn run(
        mut self,
        native_pid: u32,
        mut emit: impl FnMut(&Value) -> Result<(), HHError>,
    ) -> Result<(), HHError> {
        loop {
            for _ in 0..32 {
                match self.rx.try_recv() {
                    Ok(Command::Result(input, tx)) => {
                        let result = self.result(&input).await;
                        let _ = tx.send(result);
                    }
                    Ok(Command::Progress(input, tx)) => {
                        let result = self.progress(&input).await;
                        let _ = tx.send(result);
                    }
                    Ok(Command::Stop(tx)) => {
                        self.port.stop();
                        self.rx.close();
                        let _ = tx.send(());
                        return Ok(());
                    }
                    Err(mpsc::error::TryRecvError::Disconnected) => {
                        self.port.stop();
                        return Err(closed());
                    }
                    Err(mpsc::error::TryRecvError::Empty) => break,
                }
            }
            match self
                .port
                .receive(native_pid, Duration::from_millis(100))
                .await
            {
                Ok(request) => self.accept(request, &mut emit)?,
                Err(e) if e.r#type == "timeout" => {}
                Err(e) => return Err(e),
            }
        }
    }
}

#[derive(Default)]
struct RouteState {
    closing: bool,
    routes: HashMap<SendOwner, ToolBrokerHandle>,
}

/// Root-level routing for authenticated /v1/tool/{result,progress}. Chat owns
/// the resident executor and its lease; this registry owns only Root's local
/// bridge per admitted Send. It does not invent a second executor authority.
#[derive(Default)]
pub struct ToolBrokerRoutes {
    state: Mutex<RouteState>,
    ledger: SharedLedger,
}

impl ToolBrokerRoutes {
    pub fn new() -> Self {
        Self::default()
    }
    pub async fn open(
        &self,
        owner: SendOwner,
        executable: &Path,
    ) -> Result<(ToolBroker, ToolBrokerHandle), HHError> {
        {
            let state = self
                .state
                .lock()
                .map_err(|_| fault("Tool route registry poisoned"))?;
            if state.closing || state.routes.contains_key(&owner) {
                return Err(fault("Tool route already active or Root fenced"));
            }
        }
        // Do not hold a mutex across process startup. A competing startup or
        // shutdown can win the final admission; the losing private port drops.
        let (broker, handle) =
            ToolBroker::open_with_ledger(owner.clone(), executable, Arc::clone(&self.ledger))
                .await?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| fault("Tool route registry poisoned"))?;
        if state.closing || state.routes.contains_key(&owner) {
            return Err(fault("Tool route already active or Root fenced"));
        }
        state.routes.insert(owner, handle.clone());
        Ok((broker, handle))
    }
    fn lookup(&self, owner: &SendOwner) -> Result<ToolBrokerHandle, HHError> {
        self.state
            .lock()
            .map_err(|_| fault("Tool route registry poisoned"))?
            .routes
            .get(owner)
            .cloned()
            .ok_or_else(|| fault("No active Root tool route for this Send"))
    }
    pub async fn execute(&self, route: crate::http::Route, input: Value) -> Result<Value, HHError> {
        let owner = SendOwner::parse(&input)?;
        match route {
            crate::http::Route::ToolResult => {
                if !recorded(&self.ledger, &owner, &input)? {
                    self.lookup(&owner)?.result(input).await?;
                }
            }
            crate::http::Route::ToolProgress => self.lookup(&owner)?.progress(input).await?,
            _ => return Err(fault("Route is not a tool acknowledgment")),
        }
        Ok(json!(true))
    }
    /// Fence new routes, but allow existing admitted tools to finish while
    /// Native closure/cancellation drains. No new Chat lease is acquired here.
    pub fn fence(&self) -> Result<(), HHError> {
        self.state
            .lock()
            .map_err(|_| fault("Tool route registry poisoned"))?
            .closing = true;
        Ok(())
    }
    /// Remove only the exact stopped actor. The caller must join its task,
    /// and separately prove Native closure before any external lease release.
    pub fn retire(&self, handle: &ToolBrokerHandle) -> Result<(), HHError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| fault("Tool route registry poisoned"))?;
        let current = state
            .routes
            .get(handle.owner())
            .ok_or_else(|| fault("Tool route already retired"))?;
        if !current.tx.same_channel(&handle.tx) || !current.tx.is_closed() {
            return Err(fault("Cannot retire active or different tool route"));
        }
        state.routes.remove(handle.owner());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pending() -> Pending {
        let owner = SendOwner {
            conversation: ConversationId::parse("a").unwrap(),
            send: SendId::parse("s").unwrap(),
        };
        let request = ToolRequest::parse(json!({"id":"tool.reply.9.1","version":1,"operation":"execute","lane":"ordinary",
            "turn_id":"18446744073709551615","tool_index":"0","call":{"id":"call","function":{"name":"read","arguments":"{}"}}}),9).unwrap();
        Pending::new(&owner, request)
    }
    #[test]
    fn routes_and_progress_prefix_are_fenced() {
        let mut p = pending();
        let event =
            json!({"source":"fixture","type":"progress","level":2,"references":[],"data":{"x":1}});
        let mut progress = json!({"requestId":p.request.id,"conversationId":"a","sendId":"s","turnId":"18446744073709551615","toolIndex":"0","toolCallId":"call","offset":0,"events":[event]});
        p.progress = p.progress_suffix(&progress).unwrap();
        assert!(p.progress_suffix(&progress).unwrap().is_empty());
        progress["offset"] = json!(2);
        assert!(p.progress_suffix(&progress).is_err());
        progress["offset"] = json!(0);
        progress["events"][0]["data"]["x"] = json!(2);
        assert!(p.progress_suffix(&progress).is_err());
        let mut result = json!({"requestId":p.rpc_id,"conversationId":"a","sendId":"s","turnId":"18446744073709551615","toolIndex":"0","toolCallId":"call","operation":"executor.tool_dispatch",
            "packet":{"version":1,"id":p.request.id,"operation":"executed","events":[event],"error":null,
            "value":{"tool_call":p.request.packet["call"],"result_message":{"role":"tool","tool_call_id":"call","content":"ok"}}}});
        assert_eq!(p.final_suffix(&result).unwrap()["events"], json!([]));
        result["toolIndex"] = json!("1");
        assert!(p.final_suffix(&result).is_err());
    }
}
