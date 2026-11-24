//! Root-owned correlation for trusted external Extension results.
//! The authenticated Chat owner performs Host operations and consent.
use crate::{HHError, native_session::is_hh_error};
use serde_json::{json, Value};
use std::{collections::{HashMap, VecDeque}, sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}}};
use tokio::sync::oneshot;
use uuid::Uuid;

fn fault(kind: &str, message: &str) -> HHError { HHError::root("external_tool", kind, message) }
const MAX_PENDING: usize = 1024;
const MAX_RECEIPTS: usize = 2048;
#[derive(Default)]
struct State {
    pending: HashMap<String, Entry>,
    receipts: HashMap<String, String>,
    order: VecDeque<String>,
}
struct Entry {
    identity: Value,
    cancelled: Arc<AtomicBool>,
    reply: oneshot::Sender<Value>,
}
#[derive(Clone, Default)]
pub(crate) struct ExternalToolRoutes(Arc<Mutex<State>>);
pub(crate) struct PendingExternal {
    routes: ExternalToolRoutes,
    id: String,
    pub frame: Value,
    pub reply: oneshot::Receiver<Value>,
}
impl Drop for PendingExternal {
    fn drop(&mut self) {
        if let Ok(mut state) = self.routes.0.lock() {
            state.pending.remove(&self.id);
        }
    }
}
impl ExternalToolRoutes {
    pub fn open(&self, mut identity: Value, name: &str, arguments: &Value, cancelled: Arc<AtomicBool>) -> Result<PendingExternal, HHError> {
        let mut state = self.0.lock().map_err(|_| fault("state_error", "External tool state poisoned"))?;
        if cancelled.load(Ordering::Acquire) {
            return Err(fault("cancelled", "Send cancelled"));
        }
        if state.pending.len() >= MAX_PENDING {
            return Err(fault("unavailable", "External tool pending capacity exhausted"));
        }
        let id = Uuid::new_v4().to_string();
        identity["requestId"] = json!(id);
        let mut frame = identity.clone();
        frame["kind"] = json!("external_tool_request");
        frame["toolName"] = json!(name);
        frame["arguments"] = arguments.clone();
        let (tx, reply) = oneshot::channel();
        state.pending.insert(id.clone(), Entry { identity, cancelled, reply: tx });
        Ok(PendingExternal { routes: self.clone(), id, frame, reply })
    }
    pub fn complete(&self, mut input: Value) -> Result<Value, HHError> {
        let id = input["requestId"].as_str().ok_or_else(|| fault("validation_error", "Missing requestId"))?.to_owned();
        let digest = crate::sha256::hex_sha256(&serde_json::to_vec(&input).map_err(|_| fault("validation_error","Invalid result encoding"))?);
        let result = input.as_object_mut().and_then(|m| m.remove("result")).ok_or_else(|| fault("validation_error", "Missing result"))?;
        if !result.as_object().is_some_and(|m| m.len() == 2 && m.contains_key("value") && m.contains_key("error"))
            || !(result["error"].is_null() || (result["value"].is_null() && is_hh_error(&result["error"]))) {
            return Err(fault("validation_error", "Expected external result value/error packet"));
        }
        let mut state = self.0.lock().map_err(|_| fault("state_error", "External tool state poisoned"))?;
        if let Some(old) = state.receipts.get(&id) {
            return if old == &digest { Ok(json!({"accepted":true})) } else { Err(fault("validation_error", "Changed or cross-owner external tool result replay")) };
        }
        let entry = state.pending.get(&id).ok_or_else(|| fault("validation_error", "Unknown or expired external tool request"))?;
        if entry.identity != input || entry.cancelled.load(Ordering::Acquire) {
            return Err(fault("validation_error", "External tool correlation mismatch or cancelled Send"));
        }
        let entry = state.pending.remove(&id).expect("validated entry");
        entry.reply.send(result).map_err(|_| fault("cancelled", "External tool owner ended"))?;
        state.receipts.insert(id.clone(), digest);
        state.order.push_back(id);
        if state.order.len() > MAX_RECEIPTS {
            if let Some(expired) = state.order.pop_front() { state.receipts.remove(&expired); }
        }
        Ok(json!({"accepted":true}))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn identity() -> Value {
        json!({"conversationId":"c","sendId":"s","turnId":"1","toolIndex":"0","toolCallId":"p/child/2","parentToolCallId":"p","childId":"original"})
    }
    #[test]
    fn receipt_is_correlated_exactly_and_never_replayed_to_native() {
        let routes = ExternalToolRoutes::default();
        let mut pending = routes.open(identity(),"ExtensionList",&json!({}),Arc::new(AtomicBool::new(false))).unwrap();
        let mut result = identity();
        result["requestId"] = pending.frame["requestId"].clone();
        result["result"] = json!({"value":["fixture"],"error":null});
        let mut bad = result.clone();
        bad["childId"] = json!("other");
        assert!(routes.complete(bad).is_err());
        assert!(routes.complete(result.clone()).is_ok());
        assert_eq!(pending.reply.try_recv().unwrap(),result["result"]);
        assert!(routes.complete(result.clone()).is_ok());
        result["result"]["value"] = json!(["changed"]);
        assert!(routes.complete(result).is_err());
    }
    #[test]
    fn cancelled_and_dropped_pending_do_not_accept_late_grants() {
        let routes = ExternalToolRoutes::default();
        let cancelled = Arc::new(AtomicBool::new(false));
        let pending = routes.open(identity(),"ExtensionList",&json!({}),cancelled.clone()).unwrap();
        let mut result = identity();
        result["requestId"] = pending.frame["requestId"].clone();
        result["result"] = json!({"value":[],"error":null});
        cancelled.store(true,Ordering::Release);
        assert!(routes.complete(result.clone()).is_err());
        drop(pending);
        assert!(routes.complete(result).is_err());
    }
}
