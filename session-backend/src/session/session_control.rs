//! Per-Send control ingress. Command submission, Native acknowledgement,
//! pause boundary and user-input inclusion are distinct evidence.
use crate::{
    native_session::{uint64_value, NativeEvent, SessionCommand},
    HHError,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
};
use tokio::sync::{mpsc, oneshot, watch};

pub(crate) fn fault(message: &str) -> HHError {
    HHError::root("session_control", "state_error", message)
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PauseState {
    Running,
    Pausing,
    Paused,
    Resuming,
}
#[derive(Clone)]
pub(crate) enum Action {
    Cancel,
    Pause,
    Resume,
    Enqueue { input_id: String, content: String },
}
pub(crate) struct ControlRequest {
    pub action: Action,
    pub reply: oneshot::Sender<Result<Value, HHError>>,
}
#[derive(Clone)]
pub struct InputLedger(Arc<Mutex<HashMap<String, String>>>);
impl InputLedger {
    pub(crate) fn text(&self, id: &str) -> Result<Option<String>, HHError> {
        Ok(self
            .0
            .lock()
            .map_err(|_| fault("Input ledger poisoned"))?
            .get(id)
            .cloned())
    }
    fn record(&self, id: &str, content: &str) -> Result<(), HHError> {
        let mut entries = self.0.lock().map_err(|_| fault("Input ledger poisoned"))?;
        if let Some(prior) = entries.get(id) {
            if prior != content {
                return Err(fault("Input ID already used with different text"));
            }
            return Ok(());
        }
        if entries.len() >= 1024
            || entries
                .values()
                .map(String::len)
                .sum::<usize>()
                .saturating_add(content.len())
                > 8 * 1024 * 1024
        {
            return Err(fault("Intervention ledger capacity exceeded"));
        }
        entries.insert(id.to_owned(), content.to_owned());
        Ok(())
    }
}
#[derive(Clone)]
pub struct NativeControlHandle {
    tx: mpsc::Sender<ControlRequest>,
    cancel_requested: Arc<AtomicBool>,
    cancel_receipt: watch::Receiver<Option<(u64, Result<u64, HHError>)>>,
    pause: watch::Receiver<PauseState>,
    ledger: InputLedger,
}
impl NativeControlHandle {
    async fn request(&self, action: Action) -> Result<Value, HHError> {
        if self.cancel_requested.load(Ordering::Acquire) {
            return Err(fault("Native cancellation requested"));
        }
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(ControlRequest { action, reply: tx })
            .await
            .map_err(|_| fault("Native control lease ended"))?;
        rx.await.map_err(|_| fault("Native control lease ended"))?
    }
    /// A submission receipt is NOT Native cancellation completion.
    pub async fn submit(&self) -> Result<u64, HHError> {
        if self.tx.is_closed() {
            return Err(fault("Native control lease ended"));
        }
        self.cancel_requested.store(true, Ordering::Release);
        let mut receipt = self.cancel_receipt.clone();
        let result = receipt.wait_for(|value| value.is_some()).await
            .map_err(|_| fault("Native control lease ended"))?.clone();
        result.ok_or_else(|| fault("Missing cancellation submission receipt"))?.1
    }
    pub(crate) fn failed_cancel_submission(&self) -> Option<(u64, HHError)> {
        self.cancel_receipt.borrow().as_ref().and_then(|(id, result)| result.as_ref().err().map(|e| (*id, e.clone())))
    }
    pub async fn pause(&self) -> Result<(), HHError> {
        self.request(Action::Pause).await.map(|_| ())
    }
    pub async fn resume(&self) -> Result<(), HHError> {
        self.request(Action::Resume).await.map(|_| ())
    }
    pub async fn enqueue(&self, input_id: &str, content: &str) -> Result<Value, HHError> {
        if input_id.is_empty()
            || input_id.len() > 256
            || input_id.contains('\0')
            || content.trim().is_empty()
            || content.len() > 65536
            || content.contains('\0')
        {
            return Err(fault("Invalid intervention identity or text"));
        }
        self.request(Action::Enqueue {
            input_id: input_id.into(),
            content: content.into(),
        })
        .await
    }
    pub fn pause_state(&self) -> PauseState {
        *self.pause.borrow()
    }
    pub fn pause_updates(&self) -> watch::Receiver<PauseState> {
        self.pause.clone()
    }
    pub fn input_ledger(&self) -> InputLedger {
        self.ledger.clone()
    }
}
struct Pending {
    action: Action,
    reply: oneshot::Sender<Result<Value, HHError>>,
}
pub(crate) struct ControlLane {
    pub rx: mpsc::Receiver<ControlRequest>,
    cancel_requested: Arc<AtomicBool>,
    job_cancel: Option<Arc<AtomicBool>>,
    cancel_receipt: watch::Sender<Option<(u64, Result<u64, HHError>)>>,
    pending: HashMap<u64, Pending>,
    pause: watch::Sender<PauseState>,
    pause_id: Option<u64>,
    resume_id: Option<u64>,
    loop_id: Option<String>,
    ledger: InputLedger,
}
impl ControlLane {
    pub fn pause_state(&self) -> PauseState {
        *self.pause.borrow()
    }
    pub fn new() -> (Self, NativeControlHandle) {
        let (tx, rx) = mpsc::channel(8);
        let cancel_requested = Arc::new(AtomicBool::new(false));
        let (cancel_receipt, cancel_view) = watch::channel(None);
        let (pause, view) = watch::channel(PauseState::Running);
        let ledger = InputLedger(Arc::new(Mutex::new(HashMap::new())));
        (
            Self {
                rx,
                cancel_requested: cancel_requested.clone(),
                job_cancel: None,
                cancel_receipt,
                pending: HashMap::new(),
                pause,
                pause_id: None,
                resume_id: None,
                loop_id: None,
                ledger: ledger.clone(),
            },
            NativeControlHandle {
                tx,
                cancel_requested,
                cancel_receipt: cancel_view,
                pause: view,
                ledger,
            },
        )
    }
    pub fn bind_cancel_intent(&mut self, flag: Arc<AtomicBool>) {
        self.job_cancel = Some(flag);
    }
    pub fn cancel_requested(&self) -> bool {
        self.cancel_requested.load(Ordering::Acquire)
            || self.job_cancel.as_ref().is_some_and(|flag| flag.load(Ordering::Acquire))
    }
    pub fn acknowledge_cancel(&self, id: u64, result: Result<u64, HHError>) {
        self.cancel_receipt.send_replace(Some((id, result)));
    }
    pub fn prepare(&mut self, id: u64, action: &Action) -> Result<SessionCommand, HHError> {
        if self.cancel_requested() && !matches!(action, Action::Cancel) {
            return Err(fault("Native cancellation requested"));
        }
        if self.pending.len() >= 128 && !matches!(action, Action::Cancel) {
            return Err(fault("Too many unresolved controls"));
        }
        match action {
            Action::Cancel => Ok(SessionCommand::CancelSession { command_id: id }),
            Action::Pause if *self.pause.borrow() == PauseState::Running => {
                self.pause_id = Some(id);
                self.pause.send_replace(PauseState::Pausing);
                Ok(SessionCommand::PauseSession { command_id: id })
            }
            Action::Resume if *self.pause.borrow() == PauseState::Paused => {
                self.resume_id = Some(id);
                self.pause.send_replace(PauseState::Resuming);
                Ok(SessionCommand::ResumeSession { command_id: id })
            }
            Action::Enqueue { input_id, content } => {
                self.ledger.record(input_id, content)?;
                Ok(SessionCommand::EnqueueUserMessage {
                    command_id: id,
                    input_id: input_id.clone(),
                    content: content.clone(),
                })
            }
            _ => Err(fault("Native pause state does not permit this control")),
        }
    }
    pub fn pending(&mut self, id: u64, request: ControlRequest) {
        self.pending.insert(
            id,
            Pending {
                action: request.action,
                reply: request.reply,
            },
        );
    }
    pub fn observe(&mut self, event: &NativeEvent) -> Result<(), HHError> {
        if event.source == "sessions_v2" {
            if event.event_type == "request_start" {
                if let Some(id) = event.data["loop_id"].as_str() {
                    if self.loop_id.as_ref().is_some_and(|old| old != id) {
                        return Err(fault("Native Session loop identity changed"));
                    }
                    self.loop_id = Some(id.into());
                }
            }
            if matches!(
                event.event_type.as_str(),
                "session_paused" | "session_resumed"
            ) {
                let paused = event.event_type == "session_paused";
                let expected = if paused {
                    self.pause_id
                } else {
                    self.resume_id
                };
                let state = if paused {
                    PauseState::Pausing
                } else {
                    PauseState::Resuming
                };
                if expected.is_none()
                    || self.pause_id.is_none()
                    || uint64_value(&event.data["command_id"]) != expected
                    || uint64_value(&event.data["pause_id"]) != self.pause_id
                    || self.loop_id.is_none()
                    || event.data["loop_id"].as_str() != self.loop_id.as_deref()
                    || *self.pause.borrow() != state
                {
                    return Err(fault("Invalid Native pause boundary proof"));
                }
                self.pause.send_replace(if paused {
                    PauseState::Paused
                } else {
                    PauseState::Running
                });
            }
        }
        if !matches!(event.kind.as_str(), "command_finished" | "command_failed") {
            return Ok(());
        }
        let Some(id) = event.command_id else {
            return Ok(());
        };
        let Some(p) = self.pending.remove(&id) else {
            return Ok(());
        };
        let result = if event.kind == "command_failed" {
            Err(event
                .error
                .clone()
                .unwrap_or_else(|| fault("Missing Native control error")))
        } else {
            let value = event.result.as_ref().unwrap_or(&Value::Null);
            match p.action {
                Action::Pause | Action::Resume if value["changed"] == true => Ok(json!(true)),
                Action::Enqueue { input_id, .. }
                    if value["input_id"] == input_id
                        && matches!(value["status"].as_str(), Some("queued" | "duplicate"))
                        && uint64_value(&value["queue_depth"]).is_some_and(|n| n <= 128) =>
                {
                    Ok(value.clone())
                }
                _ => Err(fault("Invalid Native control command receipt")),
            }
        };
        let _ = p.reply.send(result);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_submission_failure_keeps_native_command_identity() {
        let (lane, handle) = ControlLane::new();
        let mut waiting = Box::pin(handle.submit());
        tokio::select! {
            biased;
            _ = &mut waiting => panic!("Missing delivery receipt"),
            _ = std::future::ready(()) => {}
        }
        let error = HHError::root("send_command", "system_error", "Native submission failure");
        lane.acknowledge_cancel(41, Err(error.clone()));
        assert_eq!(waiting.await.unwrap_err(), error);
        assert_eq!(handle.failed_cancel_submission(), Some((41, error)));
        assert!(lane.cancel_requested());
    }

    #[tokio::test]
    async fn cancel_bypasses_full_queue_and_pending_capacity() {
        let (mut lane, handle) = ControlLane::new();
        for id in 1..=128 {
            let (reply, _rx) = oneshot::channel();
            lane.pending(id, ControlRequest { action: Action::Pause, reply });
        }
        for _ in 0..8 {
            let (reply, _rx) = oneshot::channel();
            assert!(handle.tx.try_send(ControlRequest { action: Action::Pause, reply }).is_ok());
        }
        let mut cancel = Box::pin(handle.submit());
        tokio::select! {
            biased;
            _ = &mut cancel => panic!("Submission must await the Native delivery receipt"),
            _ = std::future::ready(()) => {}
        }
        assert!(lane.cancel_requested());
        assert_eq!(lane.rx.len(), 8);
        assert!(lane.prepare(129, &Action::Pause).is_err());
        assert!(matches!(lane.prepare(129, &Action::Cancel).unwrap(), SessionCommand::CancelSession { command_id: 129 }));
        lane.acknowledge_cancel(129, Ok(129));
        assert_eq!(cancel.await.unwrap(), 129);
        assert_eq!(handle.submit().await.unwrap(), 129);
        assert!(handle.enqueue("late", "do work").await.is_err());
        drop(lane);
        assert!(handle.submit().await.is_err());
    }

    #[tokio::test]
    async fn cancelled_waiter_does_not_clear_intent_and_closure_fails_waiters() {
        let (mut lane, handle) = ControlLane::new();
        let flag = Arc::new(AtomicBool::new(false));
        lane.bind_cancel_intent(flag.clone());
        flag.store(true, Ordering::Release);
        assert!(lane.cancel_requested());
        let mut cancel = Box::pin(handle.submit());
        tokio::select! {
            biased;
            _ = &mut cancel => panic!("Missing delivery receipt"),
            _ = std::future::ready(()) => {}
        }
        drop(cancel);
        flag.store(false, Ordering::Release);
        assert!(lane.cancel_requested());
        let mut second = Box::pin(handle.submit());
        tokio::select! {
            biased;
            _ = &mut second => panic!("Missing delivery receipt"),
            _ = std::future::ready(()) => {}
        }
        drop(lane);
        assert!(second.await.is_err());
    }
}
