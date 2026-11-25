//! Chat-local presentation pump. Only actual presentation/persistence acceptance
//! advances application ACK. Same-conversation work is serialized.
use crate::backend::{
    presentation::PresentationOwner,
    terminal_delta_worker::{DeltaKind, MAX_SAFE_CURSOR, TerminalDeltaBatch},
};
use crate::dependencies::{
    desktop_session_terminal_inbox::{ProducerBarrier, TerminalDeltaInbox},
    error_contract::{HhError, WireHhError},
    tool_lifecycle::NativeCommand,
    tool_presentation_dispatcher::{TerminalBatch, TerminalFrame, TerminalFrameKind},
};
use futures_util::{StreamExt, stream::FuturesUnordered};
use std::{
    collections::{BTreeSet, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio_util::sync::CancellationToken;

fn fault(message: &str) -> WireHhError {
    HhError::new(
        "chat_workspace",
        "terminal_delta",
        "protocol_error",
        message,
    )
    .into()
}
pub trait TerminalPresentation: Send + Sync {
    /// True requires successful display AND actual Root history acceptance for
    /// every original frame. Transport receipt cannot satisfy this contract.
    fn present(
        &self,
        conversation_id: &str,
        batch: &TerminalDeltaBatch,
    ) -> impl std::future::Future<Output = Result<bool, WireHhError>> + Send;
    fn report(&self, error: &WireHhError);
}
/// Physical adapter: the existing Chat PresentationOwner projects the original
/// frames and requires actual Root persistence receipts before returning true.
/// Preserve WireHhError verbatim, including UTF-16 and nested diagnostics.
pub struct PresentationTerminalAdapter {
    owner: Arc<PresentationOwner>,
    report_error: Arc<dyn Fn(&WireHhError) + Send + Sync>,
}
impl PresentationTerminalAdapter {
    pub fn new(
        owner: Arc<PresentationOwner>,
        report_error: impl Fn(&WireHhError) + Send + Sync + 'static,
    ) -> Self {
        Self {
            owner,
            report_error: Arc::new(report_error),
        }
    }
}
fn presentation_batch(batch: &TerminalDeltaBatch) -> TerminalBatch {
    TerminalBatch {
        stream_id: batch.stream_id.as_str().into(),
        after: batch.after,
        through: batch.through,
        frames: batch
            .frames
            .iter()
            .map(|frame| TerminalFrame {
                native: NativeCommand {
                    conversation_id: frame.conversation_id.as_str().into(),
                    terminal_id: frame.terminal_id.as_str().into(),
                },
                kind: match frame.kind {
                    DeltaKind::Output => TerminalFrameKind::Output,
                    DeltaKind::Completed => TerminalFrameKind::Completed,
                },
                bytes_base64: frame.bytes_base64.clone(),
                started_at_ms: frame.started_at_ms,
                finished_at_ms: frame.finished_at_ms,
            })
            .collect(),
    }
}
impl TerminalPresentation for PresentationTerminalAdapter {
    async fn present(
        &self,
        conversation_id: &str,
        batch: &TerminalDeltaBatch,
    ) -> Result<bool, WireHhError> {
        self.owner
            .terminal(&conversation_id.into(), &presentation_batch(batch))
            .await
    }
    fn report(&self, error: &WireHhError) {
        (self.report_error)(error);
    }
}
#[derive(Default)]
struct LaneState {
    acknowledged: u64,
    failure: Option<WireHhError>,
}
pub struct TerminalDeltaPump<P> {
    inbox: TerminalDeltaInbox,
    presentation: P,
    lanes: Mutex<HashMap<String, LaneState>>,
    started: AtomicBool,
    finished: AtomicBool,
    stop: CancellationToken,
}
impl<P: TerminalPresentation> TerminalDeltaPump<P> {
    pub fn new(inbox: TerminalDeltaInbox, presentation: P) -> Self {
        Self {
            inbox,
            presentation,
            lanes: Mutex::new(HashMap::new()),
            started: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            stop: CancellationToken::new(),
        }
    }
    fn lane_status(&self, id: &str) -> Result<u64, WireHhError> {
        let lanes = self
            .lanes
            .lock()
            .map_err(|_| fault("Terminal presentation state poisoned"))?;
        match lanes.get(id) {
            Some(lane) => match &lane.failure {
                Some(e) => Err(e.clone()),
                None => Ok(lane.acknowledged),
            },
            None => Ok(0),
        }
    }
    async fn deliver(&self, id: &str) -> Result<(), WireHhError> {
        let previous = self.lane_status(id)?;
        let batch = self.inbox.read_batch(id)?;
        if batch.stream_id != self.inbox.stream_id
            || batch.after != previous
            || batch.through > MAX_SAFE_CURSOR
            || batch.through.checked_sub(batch.after) != Some(batch.frames.len() as u64)
        {
            return Err(fault("Invalid native terminal inbox cursor batch"));
        }
        if batch.frames.is_empty() {
            return Ok(());
        }
        if batch.frames.iter().any(|f| f.conversation_id != id) {
            return Err(fault("Mixed terminal conversation identities"));
        }
        if !self.presentation.present(id, &batch).await? {
            return Err(fault(
                "Chat presentation did not accept native terminal frames",
            ));
        }
        self.inbox.ack(id, batch.through)?;
        self.lanes
            .lock()
            .map_err(|_| fault("Terminal presentation state poisoned"))?
            .entry(id.into())
            .or_default()
            .acknowledged = batch.through;
        self.inbox.signal_consumer();
        Ok(())
    }
    fn poison(&self, id: &str, error: WireHhError) -> Result<(), WireHhError> {
        let mut lanes = self
            .lanes
            .lock()
            .map_err(|_| fault("Terminal presentation state poisoned"))?;
        let lane = lanes.entry(id.into()).or_default();
        if lane.failure.is_none() {
            lane.failure = Some(error.clone());
            drop(lanes);
            self.presentation.report(&error);
            self.inbox.block_lane(id)?;
        }
        Ok(())
    }
    /// Run once in the owner task. Join before closing the inbox.
    pub async fn run(&self) -> Result<(), WireHhError> {
        self.run_with_ready(None).await
    }
    pub async fn run_with_ready(
        &self,
        ready: Option<tokio::sync::oneshot::Sender<()>>,
    ) -> Result<(), WireHhError> {
        if self.started.swap(true, Ordering::AcqRel) {
            return Err(fault("Terminal delta pump already started"));
        }
        let result = self.run_inner(ready).await;
        self.finished.store(true, Ordering::Release);
        self.inbox.signal_consumer();
        result
    }
    async fn run_inner(
        &self,
        ready: Option<tokio::sync::oneshot::Sender<()>>,
    ) -> Result<(), WireHhError> {
        let mut changed = self.inbox.subscribe();
        if let Some(ready) = ready {
            let _ = ready.send(());
        }
        let mut active = BTreeSet::new();
        let mut pending = BTreeSet::new();
        let mut tasks = FuturesUnordered::new();
        let mut stopping = false;
        let concurrency = self.inbox.worker_count()?;
        let mut last_scheduled = String::new();
        loop {
            // Only committed ingress or marker events enter the dirty set.
            pending.extend(self.inbox.take_ready()?);
            let mut available: Vec<_> = pending.difference(&active).cloned().collect();
            // Round robin across conversation IDs, so a continuously dirty
            // lane cannot monopolize the bounded number of active batches.
            let pivot = available.partition_point(|id| id <= &last_scheduled);
            available.rotate_left(pivot);
            for id in available {
                if active.len() >= concurrency {
                    break;
                }
                pending.remove(&id);
                if self.lane_status(&id).is_err() {
                    continue;
                }
                last_scheduled = id.clone();
                active.insert(id.clone());
                tasks.push(async move {
                    let result = self.deliver(&id).await;
                    (id, result)
                });
            }
            if stopping && tasks.is_empty() && pending.is_empty() {
                break;
            }
            tokio::select! {
                outcome=tasks.next(),if !tasks.is_empty()=>{
                    if let Some((id,result))=outcome{
                        active.remove(&id);
                        if let Err(error)=result{self.poison(&id,error)?;}
                    }
                }
                result=changed.changed(),if !stopping=>{
                    if result.is_err(){return Err(fault("Terminal inbox notification channel closed"));}
                }
                _=self.stop.cancelled(),if !stopping=>{stopping=true;}
            }
        }
        let mut errors = Vec::new();
        if let Some(error) = self.inbox.failure()? {
            errors.push(error.into());
        }
        // A currently empty local queue cannot establish producer termination.
        for (id, proof) in self.inbox.observed()? {
            let cursor = match self.lane_status(&id) {
                Ok(cursor) => cursor,
                Err(e) => {
                    errors.push(e);
                    continue;
                }
            };
            match proof {
                Some(p) if cursor == p.final_cursor => match self.inbox.drain_status(&p) {
                    Ok(true) => {}
                    Ok(false) => {
                        errors.push(fault("Terminal producer frontier is not acknowledged"))
                    }
                    Err(e) => errors.push(e.into()),
                },
                _ => errors.push(missing_producer_proof(&id).into()),
            }
        }
        match errors.len() {
            0 => Ok(()),
            1 => Err(errors.remove(0)),
            _ => {
                let mut error: WireHhError = HhError::new(
                    "chat_workspace",
                    "terminal_delta",
                    "aggregate_error",
                    "Terminal delta pump close failed",
                )
                .into();
                error.causes = errors;
                Err(error)
            }
        }
    }
    /// Call after owner stops producer admission. Owner must join run().
    pub fn request_stop(&self) {
        self.stop.cancel();
    }
    /// Future protocol: await the matching ordered producer marker and actual
    /// presentation ACK. Current Native v1 does not supply this proof.
    pub async fn drain(&self, proof: &ProducerBarrier) -> Result<(), WireHhError> {
        let mut changed = self.inbox.subscribe();
        loop {
            let presented = self.lane_status(&proof.conversation_id)?;
            if self.inbox.drain_status(proof)? && presented == proof.final_cursor {
                return Ok(());
            }
            if self.finished.load(Ordering::Acquire) || self.stop.is_cancelled() {
                return Err(fault("Terminal inbox is closed"));
            }
            tokio::select! {
                _=self.stop.cancelled()=>return Err(fault("Terminal inbox is closed")),
                result=changed.changed()=>if result.is_err(){return Err(fault("Terminal inbox notification channel closed"));},
            }
        }
    }
    pub fn drain_without_proof(&self, id: &str) -> Result<(), WireHhError> {
        Err(missing_producer_proof(id).into())
    }
}
pub fn missing_producer_proof(id: &str) -> HhError {
    let mut e = HhError::new(
        "chat_workspace",
        "terminal_delta",
        "protocol_error",
        "Native terminal shutdown lacks authoritative producer drain evidence",
    );
    e.data.push(serde_json::json!({"conversationId":id}));
    e
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::{
        presentation::{PresentationHooks, PresentationRoot},
        root_endpoint_client::ByteStream,
    };
    use crate::dependencies::desktop_session_terminal_inbox::InboxLimits;
    use crate::dependencies::json_wire::{WireText, WireValue as W};
    use futures_util::future::BoxFuture;
    use std::sync::Arc;
    use tokio::sync::Notify;
    // A controlled external Root port, exercising the actual presentation owner
    // and adapter; no production persistence claim is made by this fixture.
    struct RootPort {
        output: Mutex<Vec<W>>,
        response: Mutex<Result<W, WireHhError>>,
    }
    impl PresentationRoot for RootPort {
        fn events(
            &self,
            _: Option<String>,
            _: CancellationToken,
        ) -> BoxFuture<'_, Result<ByteStream, WireHhError>> {
            Box::pin(async { Err(fault("fixture has no event stream")) })
        }
        fn terminal_history(
            &self,
            _: W,
            _: CancellationToken,
        ) -> BoxFuture<'_, Result<W, WireHhError>> {
            Box::pin(async { Err(fault("unexpected fixture history request")) })
        }
        fn terminal_output(
            &self,
            input: W,
            _: CancellationToken,
        ) -> BoxFuture<'_, Result<W, WireHhError>> {
            Box::pin(async move {
                self.output.lock().unwrap().push(input);
                self.response.lock().unwrap().clone()
            })
        }
    }
    struct Hooks;
    impl PresentationHooks for Hooks {
        fn emit(&self, _: &str, _: W) -> Result<(), WireHhError> {
            Ok(())
        }
    }
    #[tokio::test]
    async fn actual_presentation_adapter_requires_root_receipt_and_preserves_wire_error() {
        let root = Arc::new(RootPort {
            output: Mutex::new(vec![]),
            response: Mutex::new(Ok(W::Null)),
        });
        let owner = PresentationOwner::new(
            root.clone(),
            Arc::new(Hooks),
            &W::parse_js(include_str!("../../assets/tool_status.json")).unwrap(),
            &W::parse_js(include_str!("../../assets/token.json")).unwrap(),
        )
        .unwrap();
        let (i, _) = fixture();
        push(&i, "conv");
        let batch = i.read_batch("conv").unwrap();
        let adapter = PresentationTerminalAdapter::new(owner, |_| {});
        let invalid = adapter.present("conv", &batch).await.unwrap_err();
        assert_eq!(
            invalid.message.as_str(),
            Some("Invalid Root terminal persistence receipt")
        );
        assert_eq!(i.peek("conv").unwrap().len(), 1);
        let mut original: WireHhError =
            HhError::new("root", "persist", "system_error", "failed").into();
        original
            .data
            .push(W::String(WireText::from_utf16(vec![0xd800])));
        original
            .causes
            .push(HhError::new("db", "write", "system_error", "denied").into());
        *root.response.lock().unwrap() = Err(original.clone());
        assert_eq!(adapter.present("conv", &batch).await.unwrap_err(), original);
        let outputs = root.output.lock().unwrap();
        assert_eq!(outputs.len(), 2);
        assert_eq!(outputs[0], outputs[1]);
        let frame = outputs[0].get("frame").unwrap();
        assert_eq!(frame.get("terminal_id").and_then(W::as_str), Some("term-a"));
        assert_eq!(frame.get("bytes_base64").and_then(W::as_str), Some("YQ=="));
        assert_eq!(frame.get("completed").and_then(W::as_bool), Some(false));
        assert_eq!(
            frame.get("stream_id").and_then(W::as_str),
            Some(i.stream_id.as_str())
        );
    }
    struct Present {
        entered: Notify,
        permit: Notify,
        reported: Mutex<Vec<WireHhError>>,
    }
    impl TerminalPresentation for Arc<Present> {
        async fn present(&self, id: &str, batch: &TerminalDeltaBatch) -> Result<bool, WireHhError> {
            if id == "bad" {
                return Err(
                    HhError::new("native", "persist", "state_error", "bad persistence").into(),
                );
            }
            if id == "wait" {
                self.entered.notify_one();
                self.permit.notified().await;
            }
            Ok(!batch.frames.is_empty())
        }
        fn report(&self, e: &WireHhError) {
            self.reported.lock().unwrap().push(e.clone());
        }
    }
    fn fixture() -> (TerminalDeltaInbox, Arc<Present>) {
        let i = TerminalDeltaInbox::new("peer".into(), None, None, InboxLimits::default()).unwrap();
        i.start_registered().unwrap();
        (
            i,
            Arc::new(Present {
                entered: Notify::new(),
                permit: Notify::new(),
                reported: Mutex::new(vec![]),
            }),
        )
    }
    fn push(i: &TerminalDeltaInbox, id: &str) {
        i.ingest(1,&serde_json::to_vec(&serde_json::json!({"conversationId":id,"terminalId":"term-a","kind":"output","bytesBase64":"YQ=="})).unwrap()).unwrap();
    }
    // Controlled future-protocol fixtures, NOT real Native evidence.
    fn proof(i: &TerminalDeltaInbox, id: &str, n: u64) -> ProducerBarrier {
        ProducerBarrier {
            conversation_id: id.into(),
            stream_id: i.stream_id.clone(),
            generation: 1,
            barrier_id: format!("b-{id}"),
            request_id: format!("r-{id}"),
            final_cursor: n,
        }
    }
    #[tokio::test]
    async fn drain_requires_both_marker_and_persistence_and_ack() {
        let (i, p) = fixture();
        let pump = TerminalDeltaPump::new(i.clone(), p.clone());
        let a = proof(&i, "wait", 1);
        let b = proof(&i, "other", 1);
        let zero = proof(&i, "zero", 0);
        let work = async {
            push(&i, "wait");
            p.entered.notified().await;
            assert_eq!(i.peek("wait").unwrap().len(), 1);
            assert!(pump.drain_without_proof("wait").is_err());
            push(&i, "other");
            i.record_producer_barrier(b.clone()).unwrap();
            pump.drain(&b).await.unwrap();
            assert_eq!(i.peek("wait").unwrap().len(), 1);
            i.record_producer_barrier(a.clone()).unwrap();
            assert!(!i.drain_status(&a).unwrap());
            p.permit.notify_one();
            pump.drain(&a).await.unwrap();
            i.record_producer_barrier(zero.clone()).unwrap();
            pump.drain(&zero).await.unwrap();
            pump.request_stop();
        };
        let (result, _) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            tokio::join!(pump.run(), work)
        })
        .await
        .unwrap();
        result.unwrap();
        assert!(i.peek("wait").unwrap().is_empty());
    }
    #[tokio::test]
    async fn failure_poison_and_missing_barrier_not_success() {
        let (i, p) = fixture();
        let pump = TerminalDeltaPump::new(i.clone(), p.clone());
        let b = proof(&i, "bad", 1);
        let good = proof(&i, "good", 1);
        let work = async {
            push(&i, "bad");
            i.record_producer_barrier(b.clone()).unwrap();
            push(&i, "good");
            i.record_producer_barrier(good.clone()).unwrap();
            assert_eq!(
                pump.drain(&b).await.unwrap_err().message.as_str(),
                Some("bad persistence")
            );
            pump.drain(&good).await.unwrap();
            assert_eq!(i.peek("bad").unwrap().len(), 1);
            push(&i, "missing");
            assert!(pump.drain_without_proof("missing").is_err());
            pump.request_stop();
        };
        let (result, _) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            tokio::join!(pump.run(), work)
        })
        .await
        .unwrap();
        assert!(result.is_err());
        assert_eq!(p.reported.lock().unwrap().len(), 1);
        assert!(i.peek("missing").unwrap().is_empty());
    }
    #[tokio::test]
    async fn bounded_batches_rearm_without_new_ingress() {
        let (i, p) = fixture();
        let pump = TerminalDeltaPump::new(i.clone(), p);
        let n = crate::backend::terminal_delta_worker::MAX_BATCH_FRAMES * 3 + 1;
        for _ in 0..n {
            push(&i, "conv");
        }
        let proof = proof(&i, "conv", n as u64);
        i.record_producer_barrier(proof.clone()).unwrap();
        let work = async {
            pump.drain(&proof).await.unwrap();
            pump.request_stop();
        };
        let (result, _) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            tokio::join!(pump.run(), work)
        })
        .await
        .unwrap();
        result.unwrap();
        assert!(i.peek("conv").unwrap().is_empty());
        assert_eq!(pump.lane_status("conv").unwrap(), n as u64);
    }
}
