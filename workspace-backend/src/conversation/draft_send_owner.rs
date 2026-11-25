//! Chat-local intervention/next-Send orchestration. An HTTP admission ACK
//! never substitutes for the ordered Native input_included event.
use super::{
    presentation::SendIdentity, root_endpoint_client::RootEndpointClient,
    send_coordinator::SendCoordinator, workspace_events::WorkspaceEvents,
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    intervention_queue::{ConfirmDraft, InterventionQueue},
    json_wire::{WireText, WireValue as W},
};
use std::{collections::HashMap, sync::{Arc, Mutex}};
use tokio_util::sync::CancellationToken;
type R<T> = Result<T, WireHhError>;
fn obj<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn tx(s: &WireText) -> W {
    W::String(s.clone())
}
fn fault(op: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, "validation_error", msg).into()
}
fn field<'a>(v: &'a W, k: &str, op: &str) -> R<&'a WireText> {
    v.get(k)
        .and_then(W::as_text)
        .ok_or_else(|| fault(op, &format!("Invalid {k}")))
}
fn definitive_input_error(e: &WireHhError) -> bool {
    (e.source == "root"
        && e.operation == "session_input"
        && matches!(e.kind.as_str(), Some("validation_error" | "not_found")))
        || (e.source == "sessions_v2"
            && e.operation == "enqueue_user_message"
            && matches!(
                e.kind.as_str(),
                Some("validation_error" | "state_error" | "capacity_error")
            ))
}
pub struct DraftSendOwner {
    queue: Mutex<InterventionQueue>,
    // Queue removal and confirmed notification have separate acknowledgments.
    // Only failed confirmations are retained, fenced by their full proof.
    pending_confirmations: Mutex<HashMap<(SendIdentity, WireText), (W, W)>>,
    events: Arc<dyn WorkspaceEvents>,
    root: Arc<RootEndpointClient>,
}
impl DraftSendOwner {
    pub fn new(root: Arc<RootEndpointClient>, events: Arc<dyn WorkspaceEvents>) -> Arc<Self> {
        let publisher = events.clone();
        Arc::new(Self {
            queue: Mutex::new(InterventionQueue::new(move |id, items| {
                publisher.emit(
                    "draft_queue",
                    obj([("conversationId", tx(id)), ("drafts", W::Array(items))]),
                )
            })),
            events,
            root,
            pending_confirmations: Mutex::new(HashMap::new()),
        })
    }
    pub fn bind_unsent(&self, id: &SendIdentity) -> R<()> {
        self.queue
            .lock()
            .unwrap()
            .bind_unsent(&id.conversation_id, &id.send_id);
        Ok(())
    }
    pub fn clear(&self, conversation: &WireText) -> R<()> {
        let mut queue = self.queue.lock().unwrap();
        self.pending_confirmations.lock().unwrap().retain(|(id, _), _| &id.conversation_id != conversation);
        queue.clear(conversation)
    }
    pub fn discard_finished_send(&self, id: &SendIdentity) -> R<()> {
        self.queue.lock().unwrap().discard_finished_send(&id.conversation_id, &id.send_id)
    }
    /// Execute the original agent intervention path through the owned queue.
    /// A real native enqueue ACK is required; an ambiguous POST is never replayed.
    pub(crate) async fn agent_delivery(
        &self,
        coordinator: &SendCoordinator,
        source: &SendIdentity,
        target: &WireText,
        input_id: &str,
        body: &str,
    ) -> R<Option<&'static str>> {
        let draft_id = WireText::from(input_id);
        let input = obj([
            ("conversationId", tx(target)),
            ("id", tx(&draft_id)),
            ("text", st(body)),
        ]);
        let admission = coordinator.with_agent_target(source, target, |id, terminal| {
            let mut queue = self.queue.lock().unwrap();
            queue.add(&input, target, &id.send_id)?;
            let confirm = if terminal {
                None
            } else {
                Some(queue.begin_confirm(target, &draft_id, &id.send_id, None)?)
            };
            Ok((id.clone(), confirm))
        })?;
        let Some((id, confirm)) = admission else {
            return Ok(None);
        };
        let Some(confirm) = confirm else {
            return Ok(Some("next_send"));
        };
        if confirm.already_submitting {
            return Err(fault(
                "SendMessage",
                "Agent input already awaits a native receipt",
            ));
        }
        self.submit(id, draft_id, None, confirm).await?;
        Ok(Some("intervention"))
    }
    pub fn input_included(&self, coordinator: &SendCoordinator, frame: &W) -> R<()> {
        let op = "native_intervention";
        let id = SendIdentity::new(
            field(frame, "conversationId", op)?.clone(),
            field(frame, "sendId", op)?.clone(),
        )?;
        if !coordinator.owns_send(&id) {
            return Ok(());
        }
        let input = field(frame, "inputId", op)?;
        let turn = field(frame, "turnId", op)?;
        if frame.get("kind").and_then(W::as_str) != Some("input_included")
            || !turn.as_str().is_some_and(|s| {
                !s.is_empty() && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit())
            })
        {
            return Err(fault(op, "Invalid native inclusion proof"));
        }
        self.deliver_inclusion(&id, frame, input, turn)
    }
    fn deliver_inclusion(&self, id: &SendIdentity, frame: &W, input: &WireText, turn: &WireText) -> R<()> {
        let op = "native_intervention";
        let mut queue = self.queue.lock().unwrap();
        let mut pending = self.pending_confirmations.lock().unwrap();
        let key = (id.clone(), input.clone());
        if let Some((proof, payload)) = pending.get(&key) {
            if proof != frame { return Err(fault(op, "Native inclusion proof changed")); }
            self.events.emit("draft_confirmed", payload.clone())?;
            pending.remove(&key);
            return Ok(());
        }
        let Some(draft) = queue.for_proof(&id.conversation_id, input, &id.send_id)? else {
            return Ok(());
        };
        // Ordered SSE cannot advance past an unacknowledged confirmation.
        // Bound the exceptional delivery journal even if called out of order.
        if !pending.is_empty() { return Err(fault(op, "An earlier Native inclusion awaits delivery")); }
        let mut payload = obj([
            ("conversationId", tx(&id.conversation_id)),
            (
                "draft",
                obj([
                    ("id", tx(input)),
                    ("text", tx(field(&draft, "text", op)?)),
                    ("conversationId", tx(&id.conversation_id)),
                ]),
            ),
        ]);
        if let Some(request) = draft.get("confirmRequestId") {
            if let W::Object(m) = &mut payload {
                m.insert(
                    "inclusion".into(),
                    obj([
                        ("confirmRequestId", request.clone()),
                        ("sendId", tx(&id.send_id)),
                        ("nativeTurnId", tx(turn)),
                    ]),
                );
            }
        }
        // A failed queue notification has not committed removal. After it
        // succeeds, retry only the confirmation, never the queue mutation.
        queue.accepted(&id.conversation_id, input, &id.send_id)?;
        pending.insert(key.clone(), (frame.clone(), payload.clone()));
        self.events.emit("draft_confirmed", payload)?;
        pending.remove(&key);
        Ok(())
    }
    pub async fn handle(self: &Arc<Self>, coordinator: &SendCoordinator, request: &W) -> R<W> {
        let method = request
            .get("method")
            .and_then(W::as_str)
            .ok_or_else(|| fault("draft_queue", "Missing method"))?;
        let input = if method == "queue_draft" {
            request
                .get("input")
                .ok_or_else(|| fault(method, "Missing draft input"))?
        } else {
            request
        };
        let conversation = field(input, "conversationId", method)?.clone();
        if method == "draft_queue_list" {
            return Ok(W::Array(self.queue.lock().unwrap().list(&conversation)));
        }
        if method == "confirm_draft" {
            let draft_id = field(request, "draftId", method)?.clone();
            let request_id = request
                .get("requestId")
                .map(|_| field(request, "requestId", method))
                .transpose()?
                .cloned();
            let (id, confirmation) = coordinator.with_draft_send(&conversation, method, |id| {
                let confirmation = self.queue.lock().unwrap().begin_confirm(
                    &conversation,
                    &draft_id,
                    &id.send_id,
                    request_id.as_ref(),
                )?;
                Ok((id.clone(), confirmation))
            })?;
            // Once submission is reserved, own the one HTTP request until its
            // result arrives, even if the renderer caller disconnects.
            let this = self.clone();
            return tokio::spawn(async move {
                this.submit(id, draft_id, request_id, confirmation).await
            })
            .await
            .map_err(|e| {
                WireHhError::from(HhError::from_std_error(
                    "chat_workspace",
                    "confirm_draft",
                    &e,
                ))
            })?;
        }
        coordinator.with_draft_send(&conversation, method, |id| {
            let mut queue = self.queue.lock().unwrap();
            match method {
                "queue_draft" => queue.add(input, &conversation, &id.send_id),
                "remove_draft" => Ok(obj([(
                    "removed",
                    W::Bool(queue.remove(
                        &conversation,
                        field(request, "draftId", method)?,
                        &id.send_id,
                    )?),
                )])),
                "edit_draft" => queue.edit(
                    &conversation,
                    field(request, "draftId", method)?,
                    field(request, "text", method)?,
                    &id.send_id,
                ),
                _ => Err(fault(method, "Unsupported draft method")),
            }
        })
    }
    async fn submit(
        &self,
        id: SendIdentity,
        draft_id: WireText,
        request_id: Option<WireText>,
        confirmation: ConfirmDraft,
    ) -> R<W> {
        if !confirmation.already_submitting {
            let payload = obj([
                ("conversationId", tx(&id.conversation_id)),
                ("sendId", tx(&id.send_id)),
                ("inputId", tx(&draft_id)),
                (
                    "text",
                    tx(field(&confirmation.draft, "text", "confirm_draft")?),
                ),
            ]);
            let ack = self
                .root
                .enqueue_input(payload, &CancellationToken::new())
                .await;
            let ack = match ack {
                Ok(ack) => ack,
                Err(mut e) => {
                    if definitive_input_error(&e) {
                        if let Err(c) = self.queue.lock().unwrap().confirm_failed(
                            &id.conversation_id,
                            &draft_id,
                            &id.send_id,
                        ) {
                            e.causes.push(c);
                        }
                    }
                    return Err(e);
                }
            };
            let valid = ack.get("input_id").and_then(W::as_text) == Some(&draft_id)
                && matches!(
                    ack.get("status").and_then(W::as_str),
                    Some("queued" | "duplicate")
                )
                && ack
                    .get("queue_depth")
                    .and_then(W::as_number)
                    .and_then(|n| n.safe_u64())
                    .is_some_and(|n| n <= 128);
            if !valid {
                return Err(HhError::new(
                    "chat_workspace",
                    "confirm_draft",
                    "protocol_error",
                    "Native Session did not confirm the original agent input",
                )
                .into());
            }
        }
        let mut result = obj([("accepted", W::Bool(true)), ("draftId", tx(&draft_id))]);
        if let (Some(request_id), W::Object(m)) = (request_id, &mut result) {
            m.insert("confirmRequestId".into(), W::String(request_id));
        }
        Ok(result)
    }
    /// Only called after a successful durable Send receipt and Native release.
    /// The automatic request is an ordinary Send, not a fake inclusion event.
    pub async fn next_send(
        &self,
        coordinator: &Arc<SendCoordinator>,
        finished: &SendIdentity,
        items: W,
    ) -> R<()> {
        let draft = self
            .queue
            .lock()
            .unwrap()
            .prepare_next_send(&finished.conversation_id, &finished.send_id)?;
        let Some(draft) = draft else {
            return Ok(());
        };
        let draft_id = field(&draft, "id", "next_send")?.clone();
        let identity = match SendIdentity::new(finished.conversation_id.clone(), draft_id.clone()) {
            Ok(id) => id,
            Err(mut e) => {
                if let Err(c) = self
                    .queue
                    .lock()
                    .unwrap()
                    .fail_next_send(&finished.conversation_id, &draft_id)
                {
                    e.causes.push(c);
                }
                return Err(e);
            }
        };
        let request = obj([
            ("method", st("send")),
            (
                "input",
                obj([
                    ("type", st("send")),
                    ("id", tx(&draft_id)),
                    ("text", tx(field(&draft, "text", "next_send")?)),
                    ("conversationId", tx(&finished.conversation_id)),
                    ("items", items),
                ]),
            ),
        ]);
        match coordinator.send(request).await {
            Ok(v) if v.get("accepted").and_then(W::as_bool) == Some(true) => self
                .queue
                .lock()
                .unwrap()
                .finish_next_send(&finished.conversation_id, &draft_id),
            Ok(_) => self
                .queue
                .lock()
                .unwrap()
                .fail_next_send(&finished.conversation_id, &draft_id),
            Err(mut e) => {
                // Uncertain admission or failed release: don't permit a
                // second ordinary Send with the same draft's side effects.
                if !coordinator.has_admitted_or_finished(&identity) {
                    if let Err(c) = self
                        .queue
                        .lock()
                        .unwrap()
                        .fail_next_send(&finished.conversation_id, &draft_id)
                    {
                        e.causes.push(c);
                    }
                }
                Err(e)
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct Events {
        fail: Mutex<Option<&'static str>>,
        delivered: Mutex<Vec<String>>,
    }
    impl WorkspaceEvents for Events {
        fn emit(&self, name: &str, _: W) -> R<()> {
            let mut fail = self.fail.lock().unwrap();
            if *fail == Some(name) {
                fail.take();
                return Err(fault("fixture", "injected notification failure"));
            }
            self.delivered.lock().unwrap().push(name.to_owned());
            Ok(())
        }
    }
    #[test]
    fn inclusion_replays_failed_notifications_without_duplicate_removal() {
        let events = Arc::new(Events::default());
        let owner = DraftSendOwner::new(Arc::new(RootEndpointClient::new("http://127.0.0.1:1", None).unwrap()), events.clone());
        let id = SendIdentity::new("c", "s").unwrap();
        let input = WireText::from("draft");
        let turn = WireText::from("1");
        let frame = W::parse_js(r#"{"kind":"input_included","conversationId":"c","sendId":"s","inputId":"draft","turnId":"1"}"#).unwrap();
        {
            let mut q = owner.queue.lock().unwrap();
            q.add(&obj([("id",tx(&input)),("text",st("hello")),("conversationId",st("c"))]), &id.conversation_id, &id.send_id).unwrap();
            q.begin_confirm(&id.conversation_id,&input,&id.send_id,None).unwrap();
        }
        events.delivered.lock().unwrap().clear();
        *events.fail.lock().unwrap() = Some("draft_queue");
        assert!(owner.deliver_inclusion(&id,&frame,&input,&turn).is_err());
        assert_eq!(owner.queue.lock().unwrap().list(&id.conversation_id).len(),1);
        *events.fail.lock().unwrap() = Some("draft_confirmed");
        assert!(owner.deliver_inclusion(&id,&frame,&input,&turn).is_err());
        assert!(owner.queue.lock().unwrap().list(&id.conversation_id).is_empty());
        assert_eq!(owner.pending_confirmations.lock().unwrap().len(),1);
        owner.deliver_inclusion(&id,&frame,&input,&turn).unwrap();
        owner.deliver_inclusion(&id,&frame,&input,&turn).unwrap();
        assert!(owner.pending_confirmations.lock().unwrap().is_empty());
        assert_eq!(*events.delivered.lock().unwrap(),vec!["draft_queue","draft_confirmed"]);
    }
    #[test]
    fn only_documented_definitive_input_errors_reopen_confirmation() {
        let e = |source, op, kind| WireHhError::from(HhError::new(source, op, kind, "fixture"));
        assert!(definitive_input_error(&e(
            "root",
            "session_input",
            "not_found"
        )));
        assert!(definitive_input_error(&e(
            "sessions_v2",
            "enqueue_user_message",
            "capacity_error"
        )));
        assert!(!definitive_input_error(&e(
            "root",
            "session_input",
            "timeout"
        )));
        assert!(!definitive_input_error(&e("root", "send", "not_found")));
        assert!(!definitive_input_error(&e(
            "chat_workspace",
            "session_input",
            "validation_error"
        )));
    }
}
