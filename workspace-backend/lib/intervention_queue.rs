//! Ordered, non-durable composer drafts. Native inclusion and normal Send
//! admission are separate proofs supplied by the caller, never inferred here.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
};
use indexmap::IndexMap;
use std::collections::HashMap;

type R<T> = Result<T, WireHhError>;
const MAX_ID_BYTES: usize = 256;
const MAX_TEXT_BYTES: usize = 65536;
const MAX_DRAFTS: usize = 128;
fn st(s: impl Into<WireText>) -> W {
    W::String(s.into())
}
fn tx(s: &WireText) -> W {
    W::String(s.clone())
}
fn obj<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn number(n: usize) -> W {
    serde_json::json!(n).into()
}
fn failure(op: &str, kind: &str, message: &str, data: Vec<W>) -> WireHhError {
    let mut e: WireHhError = HhError::new("chat_workspace", op, kind, message).into();
    e.data = data;
    e
}
fn error(op: &str, kind: &str, message: &str) -> WireHhError {
    failure(op, kind, message, vec![])
}
fn utf8_bytes(s: &WireText) -> usize {
    // JS for...of counts an unpaired UTF-16 unit as a three-byte codepoint.
    // Keep the original WireText, rather than replacing that unit in the draft.
    char::decode_utf16(s.utf16().iter().copied())
        .map(|c| c.map_or(3, |c| c.len_utf8()))
        .sum()
}
fn is_nul(s: &WireText) -> bool {
    s.utf16().contains(&0)
}
fn is_js_space(c: char) -> bool {
    matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
fn blank(s: &WireText) -> bool {
    char::decode_utf16(s.utf16().iter().copied()).all(|c| c.is_ok_and(is_js_space))
}
fn valid_confirmation_id(s: &WireText) -> bool {
    let units = s.utf16();
    !units.is_empty()
        && units.len() <= MAX_ID_BYTES
        && utf8_bytes(s) <= MAX_ID_BYTES
        && char::decode_utf16(units.iter().copied())
            .all(|c| c.is_ok_and(|c| !matches!(c,'\u{0000}'..='\u{001f}'|'\u{007f}'..='\u{009f}')))
}
fn text_field<'a>(input: &'a W, key: &str) -> Option<&'a WireText> {
    match input.get(key) {
        Some(W::String(v)) => Some(v),
        _ => None,
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Status {
    Queued,
    Submitting,
}
impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Submitting => "submitting",
        }
    }
}
#[derive(Clone)]
struct Entry {
    id: WireText,
    text: WireText,
    send_id: WireText,
    status: Status,
    attempted_native: bool,
    manually_submitted: bool,
    automatic_from: Option<WireText>,
    // None = never confirmed; Some(None) = legacy no-ID confirmation.
    confirmation_identity: Option<Option<WireText>>,
}
impl Entry {
    fn draft(&self, owner: &WireText) -> W {
        obj([
            ("type", st("intervention")),
            ("id", tx(&self.id)),
            ("conversationId", tx(owner)),
            ("text", tx(&self.text)),
            ("status", st(self.status.as_str())),
        ])
    }
}
pub struct ConfirmDraft {
    pub draft: W,
    pub already_submitting: bool,
}
impl ConfirmDraft {
    pub fn to_wire(&self) -> W {
        obj([
            ("draft", self.draft.clone()),
            ("alreadySubmitting", W::Bool(self.already_submitting)),
        ])
    }
}
type Publish = Box<dyn FnMut(&WireText, Vec<W>) -> R<()> + Send>;
pub struct InterventionQueue {
    queues: HashMap<WireText, IndexMap<WireText, Entry>>,
    committed: HashMap<WireText, HashMap<WireText, WireText>>,
    publish: Publish,
}
impl InterventionQueue {
    pub fn new(publish: impl FnMut(&WireText, Vec<W>) -> R<()> + Send + 'static) -> Self {
        Self {
            queues: HashMap::new(),
            committed: HashMap::new(),
            publish: Box::new(publish),
        }
    }
    pub fn list(&self, owner: &WireText) -> Vec<W> {
        self.queues
            .get(owner)
            .into_iter()
            .flat_map(|q| q.values())
            .map(|e| e.draft(owner))
            .collect()
    }
    fn broadcast(&mut self, owner: &WireText) -> R<()> {
        let snapshot = self.list(owner);
        (self.publish)(owner, snapshot)
    }
    fn missing(owner: &WireText, draft_id: &WireText) -> WireHhError {
        failure(
            "confirm_draft",
            "state_error",
            "Draft is no longer queued",
            vec![obj([
                ("conversationId", tx(owner)),
                ("draftId", tx(draft_id)),
            ])],
        )
    }
    fn find(&self, owner: &WireText, draft_id: &WireText) -> R<&Entry> {
        self.queues
            .get(owner)
            .and_then(|q| q.get(draft_id))
            .ok_or_else(|| Self::missing(owner, draft_id))
    }
    fn find_mut(&mut self, owner: &WireText, draft_id: &WireText) -> R<&mut Entry> {
        self.queues
            .get_mut(owner)
            .and_then(|q| q.get_mut(draft_id))
            .ok_or_else(|| Self::missing(owner, draft_id))
    }
    pub fn add(&mut self, input: &W, owner: &WireText, send_id: &WireText) -> R<W> {
        let id = text_field(input, "id")
            .filter(|v| !v.utf16().is_empty())
            .ok_or_else(|| {
                failure(
                    "queue_draft",
                    "validation_error",
                    "Draft ID must be a nonempty string",
                    vec![obj([("field", st("id")), ("reason", st("required"))])],
                )
            })?;
        let id_bytes = utf8_bytes(id);
        if id_bytes > MAX_ID_BYTES || is_nul(id) {
            return Err(failure(
                "queue_draft",
                "validation_error",
                "Draft ID must be at most 256 UTF-8 bytes and contain no NUL",
                vec![obj([
                    ("field", st("id")),
                    (
                        "reason",
                        st(if id_bytes > MAX_ID_BYTES {
                            "too_large"
                        } else {
                            "nul_character"
                        }),
                    ),
                    ("actualBytes", number(id_bytes)),
                    ("maxBytes", number(MAX_ID_BYTES)),
                ])],
            ));
        }
        let text = text_field(input, "text")
            .filter(|v| !blank(v))
            .ok_or_else(|| {
                failure(
                    "queue_draft",
                    "validation_error",
                    "Draft text must be nonempty",
                    vec![obj([("field", st("text")), ("reason", st("required"))])],
                )
            })?;
        let text_bytes = utf8_bytes(text);
        if text_bytes > MAX_TEXT_BYTES {
            return Err(failure(
                "queue_draft",
                "validation_error",
                "Draft text exceeds the 65536-byte UTF-8 limit; shorten it before queuing",
                vec![obj([
                    ("field", st("text")),
                    ("reason", st("too_large")),
                    ("actualBytes", number(text_bytes)),
                    ("maxBytes", number(MAX_TEXT_BYTES)),
                ])],
            ));
        }
        if is_nul(text) {
            return Err(failure(
                "queue_draft",
                "validation_error",
                "Draft text must not contain NUL characters",
                vec![obj([
                    ("field", st("text")),
                    ("reason", st("nul_character")),
                ])],
            ));
        }
        if ["items", "images", "type"]
            .iter()
            .any(|key| input.get(key).is_some())
        {
            return Err(error(
                "queue_draft",
                "validation_error",
                "Intervention accepts identity and text only",
            ));
        }
        let queue = self.queues.entry(owner.clone()).or_default();
        if let Some(existing) = queue.get(id) {
            if &existing.send_id != send_id || &existing.text != text {
                return Err(error(
                    "queue_draft",
                    "validation_error",
                    "Draft ID is already assigned to different content",
                ));
            }
            return Ok(existing.draft(owner));
        }
        if self
            .committed
            .get(owner)
            .is_some_and(|ids| ids.contains_key(id))
        {
            return Err(error(
                "queue_draft",
                "validation_error",
                "Draft ID has already been committed",
            ));
        }
        if queue.len() >= MAX_DRAFTS {
            return Err(error(
                "queue_draft",
                "capacity_error",
                "Draft queue is full",
            ));
        }
        let entry = Entry {
            id: id.clone(),
            text: text.clone(),
            send_id: send_id.clone(),
            status: Status::Queued,
            attempted_native: false,
            manually_submitted: false,
            automatic_from: None,
            confirmation_identity: None,
        };
        let draft = entry.draft(owner);
        queue.insert(id.clone(), entry);
        self.broadcast(owner)?;
        Ok(draft)
    }
    pub fn remove(&mut self, owner: &WireText, draft_id: &WireText, send_id: &WireText) -> R<bool> {
        let entry = self.find(owner, draft_id)?;
        if &entry.send_id != send_id || entry.status != Status::Queued {
            return Err(error(
                "remove_draft",
                "state_error",
                "A submitted draft cannot be removed",
            ));
        }
        self.queues
            .get_mut(owner)
            .expect("found queue")
            .shift_remove(draft_id);
        self.broadcast(owner)?;
        Ok(true)
    }
    pub fn edit(
        &mut self,
        owner: &WireText,
        draft_id: &WireText,
        text: &WireText,
        send_id: &WireText,
    ) -> R<W> {
        let entry = self
            .queues
            .get_mut(owner)
            .and_then(|q| q.get_mut(draft_id))
            .filter(|e| &e.send_id == send_id && e.status == Status::Queued)
            .ok_or_else(|| {
                failure(
                    "edit_draft",
                    "state_error",
                    "Draft is no longer editable",
                    vec![obj([
                        ("conversationId", tx(owner)),
                        ("draftId", tx(draft_id)),
                    ])],
                )
            })?;
        if blank(text) || utf8_bytes(text) > MAX_TEXT_BYTES || is_nul(text) {
            return Err(error(
                "edit_draft",
                "validation_error",
                "Draft text must be nonempty and at most 65536 bytes",
            ));
        }
        let changed = &entry.text != text;
        if changed {
            entry.text = text.clone();
        }
        let draft = entry.draft(owner);
        if changed {
            self.broadcast(owner)?;
        }
        Ok(draft)
    }
    pub fn begin_confirm(
        &mut self,
        owner: &WireText,
        draft_id: &WireText,
        send_id: &WireText,
        request_id: Option<&WireText>,
    ) -> R<ConfirmDraft> {
        if request_id.is_some_and(|v| !valid_confirmation_id(v)) {
            return Err(error(
                "confirm_draft",
                "validation_error",
                "Confirmation request ID is invalid",
            ));
        }
        let entry = self.find_mut(owner, draft_id)?;
        if &entry.send_id != send_id {
            return Err(error(
                "confirm_draft",
                "state_error",
                "Draft belongs to another Send",
            ));
        }
        if entry.automatic_from.is_some() {
            return Err(error(
                "confirm_draft",
                "state_error",
                "Draft is being sent as a new user turn",
            ));
        }
        let identity = request_id.cloned();
        if entry
            .confirmation_identity
            .as_ref()
            .is_some_and(|v| v != &identity)
        {
            return Err(error(
                "confirm_draft",
                "identity_mismatch",
                "Draft confirmation already belongs to another request",
            ));
        }
        entry.confirmation_identity = Some(identity);
        entry.manually_submitted = true;
        let already_submitting = entry.status == Status::Submitting;
        if !already_submitting {
            entry.attempted_native = true;
            entry.status = Status::Submitting;
        }
        let draft = entry.draft(owner);
        if !already_submitting {
            self.broadcast(owner)?;
        }
        Ok(ConfirmDraft {
            draft,
            already_submitting,
        })
    }
    /// Call only for a definitive Native command rejection. Uncertain receipt
    /// or transport errors leave the confirmation pending for actual proof.
    pub fn confirm_failed(
        &mut self,
        owner: &WireText,
        draft_id: &WireText,
        send_id: &WireText,
    ) -> R<()> {
        let Some(e) = self
            .queues
            .get_mut(owner)
            .and_then(|q| q.get_mut(draft_id))
            .filter(|e| &e.send_id == send_id && e.status == Status::Submitting)
        else {
            return Ok(());
        };
        e.attempted_native = false;
        e.status = Status::Queued;
        self.broadcast(owner)
    }
    pub fn for_proof(
        &self,
        owner: &WireText,
        draft_id: &WireText,
        send_id: &WireText,
    ) -> R<Option<W>> {
        if self.committed.get(owner).and_then(|q| q.get(draft_id)) == Some(send_id) {
            return Ok(None);
        }
        let entry = self.find(owner, draft_id)?;
        if &entry.send_id != send_id || !entry.attempted_native {
            return Err(failure(
                "native_intervention",
                "protocol_error",
                "Uncorrelated native inclusion proof",
                vec![obj([
                    ("conversationId", tx(owner)),
                    ("sendId", tx(send_id)),
                    ("draftId", tx(draft_id)),
                ])],
            ));
        }
        let mut draft = entry.draft(owner);
        if let (Some(Some(id)), W::Object(fields)) = (&entry.confirmation_identity, &mut draft) {
            fields.insert("confirmRequestId".into(), tx(id));
        }
        Ok(Some(draft))
    }
    pub fn accepted(&mut self, owner: &WireText, draft_id: &WireText, send_id: &WireText) -> R<()> {
        let e = self.find(owner, draft_id)?;
        if &e.send_id != send_id || !e.attempted_native {
            return Err(error(
                "native_intervention",
                "protocol_error",
                "Inclusion proof changed owner",
            ));
        }
        // Publish the prospective removal before committing it. If publishing
        // fails, the same Native inclusion proof remains replayable.
        let snapshot = self.list(owner).into_iter().filter(|d| text_field(d, "id") != Some(draft_id)).collect();
        (self.publish)(owner, snapshot)?;
        self.committed
            .entry(owner.clone())
            .or_default()
            .insert(draft_id.clone(), send_id.clone());
        self.queues
            .get_mut(owner)
            .expect("found queue")
            .shift_remove(draft_id);
        Ok(())
    }
    pub fn bind_unsent(&mut self, owner: &WireText, send_id: &WireText) {
        if let Some(queue) = self.queues.get_mut(owner) {
            for e in queue.values_mut() {
                if !e.manually_submitted && e.status == Status::Queued {
                    e.send_id = send_id.clone();
                }
            }
        }
    }
    /// Called only after actual Send terminal/release handoff. A reserved
    /// normal Send is not an intervention and cannot acquire inclusion proof.
    pub fn prepare_next_send(
        &mut self,
        owner: &WireText,
        finished_send_id: &WireText,
    ) -> R<Option<W>> {
        let Some(queue) = self.queues.get_mut(owner) else {
            return Ok(None);
        };
        queue.retain(|_, e| {
            &e.send_id != finished_send_id
                || (!e.manually_submitted && e.status != Status::Submitting)
        });
        if let Some(proofs) = self.committed.get_mut(owner) {
            proofs.retain(|_, send| send != finished_send_id);
            if proofs.is_empty() {
                self.committed.remove(owner);
            }
        }
        let next = queue
            .values()
            .find(|e| !e.manually_submitted && e.status == Status::Queued)
            .map(|e| e.id.clone());
        let Some(id) = next else {
            if queue.is_empty() {
                self.queues.remove(owner);
            }
            self.broadcast(owner)?;
            return Ok(None);
        };
        let entry = queue.get_mut(&id).expect("selected draft");
        entry.automatic_from = Some(finished_send_id.clone());
        entry.status = Status::Submitting;
        let draft = entry.draft(owner);
        for entry in queue.values_mut() {
            if !entry.manually_submitted {
                entry.send_id = id.clone();
            }
        }
        if let Err(cause) = self.broadcast(owner) {
            // Failed publication means no normal Send was admitted. Roll back
            // only this reservation and rebinding, matching the source owner.
            let queue = self.queues.get_mut(owner).expect("reserved queue");
            let entry = queue.get_mut(&id).expect("reserved entry");
            entry.automatic_from = None;
            entry.status = Status::Queued;
            for entry in queue.values_mut() {
                if !entry.manually_submitted && entry.send_id == id {
                    entry.send_id = finished_send_id.clone();
                }
            }
            return Err(cause);
        }
        Ok(Some(draft))
    }
    pub fn finish_next_send(&mut self, owner: &WireText, draft_id: &WireText) -> R<()> {
        let Some(queue) = self.queues.get_mut(owner) else {
            return Ok(());
        };
        if !queue
            .get(draft_id)
            .is_some_and(|e| e.automatic_from.is_some())
        {
            return Ok(());
        }
        queue.shift_remove(draft_id);
        self.broadcast(owner)
    }
    pub fn fail_next_send(&mut self, owner: &WireText, draft_id: &WireText) -> R<()> {
        let Some(queue) = self.queues.get_mut(owner) else {
            return Ok(());
        };
        let Some(entry) = queue.get_mut(draft_id) else {
            return Ok(());
        };
        let Some(previous) = entry.automatic_from.take() else {
            return Ok(());
        };
        entry.status = Status::Queued;
        for item in queue.values_mut() {
            if !item.manually_submitted && &item.send_id == draft_id {
                item.send_id = previous.clone();
            }
        }
        self.broadcast(owner)
    }
    pub fn clear(&mut self, owner: &WireText) -> R<()> {
        if !self.queues.contains_key(owner) && !self.committed.contains_key(owner) {
            return Ok(());
        }
        self.queues.remove(owner);
        self.committed.remove(owner);
        self.broadcast(owner)
    }
    /// Only after the cancelled Send's authoritative terminal receipt: no
    /// remaining draft can be included by that Native Session. Do not turn
    /// an unconfirmed input into a new Send or delete another Send's drafts.
    pub fn discard_finished_send(&mut self, owner: &WireText, send: &WireText) -> R<()> {
        let mut changed = false;
        if let Some(queue) = self.queues.get_mut(owner) {
            let before = queue.len();
            queue.retain(|_, entry| &entry.send_id != send);
            changed = before != queue.len();
            if queue.is_empty() { self.queues.remove(owner); }
        }
        if let Some(proofs) = self.committed.get_mut(owner) {
            proofs.retain(|_, identity| identity != send);
            if proofs.is_empty() { self.committed.remove(owner); }
        }
        if changed { self.broadcast(owner)?; }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    };
    fn input(id: impl Into<WireText>, text: impl Into<WireText>) -> W {
        obj([
            ("id", st(id)),
            ("text", st(text)),
            ("conversationId", st("ignored-input-owner")),
        ])
    }
    #[test]
    fn cancelled_send_discards_only_its_unincluded_drafts_and_broadcasts() {
        let log = Arc::new(Mutex::new(vec![]));
        let copy = log.clone();
        let mut q = InterventionQueue::new(move |owner, rows| {
            copy.lock().unwrap().push((owner.clone(), rows));
            Ok(())
        });
        let owner = WireText::from("chat");
        let send = WireText::from("s");
        let other = WireText::from("other");
        q.add(&input("queued", "one"), &owner, &send).unwrap();
        q.add(&input("submitting", "two"), &owner, &send).unwrap();
        q.begin_confirm(&owner, &"submitting".into(), &send, None).unwrap();
        q.add(&input("other-queued", "keep"), &other, &send).unwrap();
        q.discard_finished_send(&owner, &send).unwrap();
        assert!(q.list(&owner).is_empty());
        assert_eq!(q.list(&other).len(), 1);
        assert_eq!(log.lock().unwrap().last(), Some(&(owner.clone(), vec![])));
        let count = log.lock().unwrap().len();
        q.discard_finished_send(&owner, &send).unwrap();
        assert_eq!(log.lock().unwrap().len(), count);
    }
    #[test]
    fn identity_and_explicit_proof_are_required() {
        let log = Arc::new(Mutex::new(vec![]));
        let copy = log.clone();
        let mut q = InterventionQueue::new(move |_, rows| {
            copy.lock().unwrap().push(rows);
            Ok(())
        });
        let (owner, id, send, request): (_, _, _, _) = (
            "chat".into(),
            "draft".into(),
            "send".into(),
            "request".into(),
        );
        let draft = q.add(&input("draft", "hi"), &owner, &send).unwrap();
        assert_eq!(draft.get("conversationId"), Some(&st("chat")));
        assert_eq!(q.add(&input("draft", "hi"), &owner, &send).unwrap(), draft);
        assert_eq!(log.lock().unwrap().len(), 1);
        assert!(q.for_proof(&owner, &id, &send).is_err());
        assert!(
            !q.begin_confirm(&owner, &id, &send, Some(&request))
                .unwrap()
                .already_submitting
        );
        assert!(
            q.begin_confirm(&owner, &id, &send, Some(&request))
                .unwrap()
                .already_submitting
        );
        assert!(q.begin_confirm(&owner, &id, &send, None).is_err());
        assert!(q.remove(&owner, &id, &send).is_err());
        assert_eq!(q.list(&owner).len(), 1);
        assert_eq!(
            q.for_proof(&owner, &id, &send)
                .unwrap()
                .unwrap()
                .get("confirmRequestId"),
            Some(&st("request"))
        );
        q.confirm_failed(&owner, &id, &send).unwrap();
        assert!(q.for_proof(&owner, &id, &send).is_err());
        assert!(q.begin_confirm(&owner, &id, &send, None).is_err());
        assert!(
            !q.begin_confirm(&owner, &id, &send, Some(&request))
                .unwrap()
                .already_submitting
        );
        assert!(q.for_proof(&owner, &id, &"wrong-send".into()).is_err());
        q.accepted(&owner, &id, &send).unwrap();
        assert!(q.for_proof(&owner, &id, &send).unwrap().is_none());
        assert!(q.add(&input("draft", "hi"), &owner, &send).is_err());
        assert!(q.list(&owner).is_empty());
    }
    #[test]
    fn exact_utf8_and_confirmation_caps() {
        let mut q = InterventionQueue::new(|_, _| Ok(()));
        let owner = "chat".into();
        let send = "send".into();
        let id: WireText = "😀".repeat(64).into();
        assert_eq!(utf8_bytes(&id), 256);
        q.add(&input(id.clone(), "é".repeat(32768)), &owner, &send)
            .unwrap();
        let too_long = q
            .add(&input("😀".repeat(65), "x"), &owner, &send)
            .unwrap_err();
        assert_eq!(too_long.data[0].get("actualBytes"), Some(&number(260)));
        assert!(
            q.add(&input("other", "é".repeat(32769)), &owner, &send)
                .is_err()
        );
        assert!(
            q.add(&input("other", "\u{feff}\u{00a0}"), &owner, &send)
                .is_err()
        );
        assert!(q.add(&input("other", "a\0"), &owner, &send).is_err());
        let surrogate = WireText::from_utf16(vec![0xd800]);
        assert_eq!(utf8_bytes(&surrogate), 3);
        q.add(&input("unpaired", surrogate.clone()), &owner, &send)
            .unwrap();
        assert!(
            q.begin_confirm(&owner, &id, &send, Some(&surrogate))
                .is_err()
        );
        assert!(
            q.begin_confirm(&owner, &id, &send, Some(&"x\u{0085}".into()))
                .is_err()
        );
        assert!(
            q.begin_confirm(&owner, &id, &send, Some(&"😀".repeat(65).into()))
                .is_err()
        );
        assert!(
            q.begin_confirm(&owner, &id, &send, Some(&"😀".repeat(64).into()))
                .is_ok()
        );
    }
    #[test]
    fn exact_capacity_owner_and_input_fields() {
        let mut q = InterventionQueue::new(|_, _| Ok(()));
        let owner = "a".into();
        let send = "s".into();
        let bad = obj([("id", st("x")), ("text", st("hi")), ("images", W::Null)]);
        assert!(q.add(&bad, &owner, &send).is_err());
        for i in 0..128 {
            q.add(&input(i.to_string(), "x"), &owner, &send).unwrap();
        }
        assert_eq!(
            q.add(&input("128", "x"), &owner, &send).unwrap_err().kind,
            "capacity_error"
        );
        assert!(q.add(&input("127", "x"), &owner, &send).is_ok());
        assert!(q.add(&input("128", "x"), &"b".into(), &send).is_ok());
        assert_eq!(q.list(&owner).len(), 128);
    }
    #[test]
    fn next_send_fifo_and_publication_failure_restore_binding() {
        let fail = Arc::new(AtomicBool::new(false));
        let flag = fail.clone();
        let mut q = InterventionQueue::new(move |_, _| {
            if flag.swap(false, Ordering::SeqCst) {
                Err(error("fixture", "test_error", "publish rejected"))
            } else {
                Ok(())
            }
        });
        let owner = "chat".into();
        let old = "old".into();
        let first = "first".into();
        let second = "second".into();
        q.add(&input("manual", "m"), &owner, &old).unwrap();
        q.begin_confirm(&owner, &"manual".into(), &old, None)
            .unwrap();
        q.add(&input("first", "one"), &owner, &old).unwrap();
        q.add(&input("second", "two"), &owner, &old).unwrap();
        fail.store(true, Ordering::SeqCst);
        assert!(q.prepare_next_send(&owner, &old).is_err());
        assert_eq!(q.list(&owner).len(), 2);
        assert!(q.edit(&owner, &second, &"changed".into(), &old).is_ok());
        let reserved = q.prepare_next_send(&owner, &old).unwrap().unwrap();
        assert_eq!(reserved.get("id"), Some(&st("first")));
        assert!(q.for_proof(&owner, &first, &first).is_err());
        assert!(q.begin_confirm(&owner, &first, &first, None).is_err());
        assert!(q.edit(&owner, &second, &"updated".into(), &first).is_ok());
        q.fail_next_send(&owner, &first).unwrap();
        assert!(q.edit(&owner, &second, &"again".into(), &old).is_ok());
        q.prepare_next_send(&owner, &old).unwrap();
        q.finish_next_send(&owner, &first).unwrap();
        assert_eq!(q.list(&owner).len(), 1);
        assert_eq!(
            q.prepare_next_send(&owner, &first)
                .unwrap()
                .unwrap()
                .get("id"),
            Some(&st("second"))
        );
        q.finish_next_send(&owner, &second).unwrap();
        assert!(q.list(&owner).is_empty());
    }
}
