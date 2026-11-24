use futures_util::{FutureExt, future::BoxFuture};
use hh_chat_backend::{
    backend::conversation_views::{ConversationViewPorts, ConversationViews, ViewResult},
    backend::history_stream::Range,
    dependencies::{
        error_contract::{HhError, WireHhError},
        json_wire::{WireText, WireValue as W},
    },
};
use serde_json::json;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
use tokio::sync::{mpsc, oneshot};

fn w(value: serde_json::Value) -> W {
    value.into()
}
fn request(method: &str, view: &str, conversation: &str) -> W {
    w(json!({"method":method,"viewId":view,"conversationId":conversation}))
}
fn page(view: &str, direction: &str, id: u64) -> W {
    w(
        json!({"method":"page","viewId":view,"conversationId":"c","page":{"direction":direction,"requestId":id}}),
    )
}
fn receipt(send: &str, position: &str) -> W {
    w(json!({"conversationId":"c","sendId":send,"throughPosition":position}))
}
fn row_event(row: W, initial: bool) -> W {
    let mut value = match w(json!({"conversationId":"c","initial":initial})) {
        W::Object(o) => o,
        _ => unreachable!(),
    };
    value.insert("row".into(), row);
    W::Object(value)
}
fn dur() -> W {
    w(
        json!({"id":"duration","type":"session_duration","sendId":"s","durationMs":42,"finalized":false}),
    )
}
fn snapshot(rows: Vec<W>) -> W {
    let count = rows.len() as u64;
    range_snapshot(rows, 1, count, false, false)
}
fn range_snapshot(rows: Vec<W>, first: u64, snapshot: u64, older: bool, newer: bool) -> W {
    let count = rows.len() as u64;
    let rows = rows.into_iter().map(|row| W::Object([("row".into(),row)].into_iter().collect())).collect();
    let bounds = w(json!({"snapshotPosition":snapshot.to_string(),
        "firstPosition":(count>0).then(||first.to_string()),
        "lastPosition":(count>0).then(||(first+count-1).to_string()),
        "hasOlder":older,"hasNewer":newer}));
    W::Object([("rows".into(), W::Array(rows)),("bounds".into(),bounds)].into_iter().collect())
}
fn field<'a>(v: &'a W, key: &str) -> &'a W {
    v.get(key).unwrap()
}
fn items(v: &W) -> &[W] {
    v.as_array().unwrap()
}

type Gate = oneshot::Receiver<ViewResult>;
struct Mock {
    history: Mutex<VecDeque<Gate>>,
    navigation: Mutex<VecDeque<Gate>>,
    states: Mutex<W>,
    local: Mutex<Vec<W>>,
    calls: mpsc::UnboundedSender<String>,
    ranges: Mutex<Vec<Range>>,
    notifications: mpsc::UnboundedSender<W>,
}
#[derive(Clone)]
struct Ports(Arc<Mock>);
impl Ports {
    fn history_gate(&self) -> oneshot::Sender<ViewResult> {
        let (tx, rx) = oneshot::channel();
        self.0.history.lock().unwrap().push_back(rx);
        tx
    }
    fn navigation_gate(&self) -> oneshot::Sender<ViewResult> {
        let (tx, rx) = oneshot::channel();
        self.0.navigation.lock().unwrap().push_back(rx);
        tx
    }
    fn call(&self, name: &str) {
        self.0.calls.send(name.to_owned()).unwrap();
    }
}
impl ConversationViewPorts for Ports {
    fn read_history(&self, _: WireText, range: Range) -> BoxFuture<'_, ViewResult> {
        self.0.ranges.lock().unwrap().push(range);
        let receiver = self
            .0
            .history
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected history read");
        self.call("history");
        async move { receiver.await.unwrap() }.boxed()
    }
    fn read_send_states(&self, _: WireText, sends: Vec<WireText>) -> BoxFuture<'_, ViewResult> {
        assert!(!sends.is_empty() && sends.len() <= 256);
        self.call("states");
        let states = self.0.states.lock().unwrap().clone();
        async move { Ok(states) }.boxed()
    }
    fn service_handle(&self, method: &'static str, input: W) -> BoxFuture<'_, ViewResult> {
        self.call(method);
        let nav = if method == "navigation.snapshot" {
            self.0.navigation.lock().unwrap().pop_front()
        } else {
            None
        };
        async move {
            match method {
                "model.open" => Ok(field(&input, "owner").clone()),
                "conversation.select" => Ok(W::Null),
                "navigation.snapshot" => match nav {
                    Some(rx) => rx.await.unwrap(),
                    None => Ok(w(json!([]))),
                },
                "presentation.displayDelta" => {
                    let rows = items(field(&input, "events"))
                        .iter()
                        .map(|event| {
                            let mut row = event.as_object().unwrap().clone();
                            assert!(row.shift_remove(&WireText::from("row_position")).is_some());
                            W::Object([("row".into(), W::Object(row))].into_iter().collect())
                        })
                        .collect();
                    Ok(W::Object(
                        [("rows".into(), W::Array(rows))].into_iter().collect(),
                    ))
                }
                _ => panic!("unexpected service {method}"),
            }
        }
        .boxed()
    }
    fn file_change_rows(&self, _: WireText, _: Vec<String>) -> BoxFuture<'_, ViewResult<Vec<W>>> {
        self.call("files");
        let rows = self.0.local.lock().unwrap().clone();
        async move { Ok(rows) }.boxed()
    }
    fn desktop_bootstrap(&self, token: Option<W>, activities: Vec<W>) -> BoxFuture<'_, ViewResult> {
        async move {
            Ok(W::Object(
                [
                    ("token".into(), token.unwrap_or(W::Null)),
                    ("activities".into(), W::Array(activities)),
                ]
                .into_iter()
                .collect(),
            ))
        }
        .boxed()
    }
    fn desktop_request(&self, input: W) -> BoxFuture<'_, ViewResult> {
        self.call("desktop");
        async move {
            if input.get("method").and_then(W::as_str) == Some("delete_conversation") {
                Ok(w(json!({"deletedId":"c"})))
            } else {
                Ok(input)
            }
        }
        .boxed()
    }
    fn notify(&self, payload: W) {
        self.0.notifications.send(payload).unwrap();
    }
}
fn setup() -> (
    ConversationViews<Ports>,
    Ports,
    mpsc::UnboundedReceiver<String>,
    mpsc::UnboundedReceiver<W>,
) {
    let (calls, call_rx) = mpsc::unbounded_channel();
    let (notifications, notify_rx) = mpsc::unbounded_channel();
    let ports = Ports(Arc::new(Mock {
        history: Mutex::new(VecDeque::new()),
        navigation: Mutex::new(VecDeque::new()),
        states: Mutex::new(w(json!({"s":{"sealed":false,"feedback":null}}))),
        local: Mutex::new(vec![]),
        calls,
        ranges: Mutex::new(vec![]),
        notifications,
    }));
    (
        ConversationViews::new(ports.clone()),
        ports,
        call_rx,
        notify_rx,
    )
}
async fn expect_call(rx: &mut mpsc::UnboundedReceiver<String>, name: &str) {
    assert_eq!(rx.recv().await.unwrap(), name);
}
async fn initial_open(owner: &ConversationViews<Ports>, ports: &Ports, rows: Vec<W>) -> W {
    ports.history_gate().send(Ok(snapshot(rows))).unwrap();
    owner.request(request("open", "v", "c")).await.unwrap()
}
fn change(notification: &W) -> &W {
    field(notification, "change")
}

#[tokio::test]
async fn duplicate_open_and_release_fence_survive_reuse() {
    let (owner, ports, mut calls, mut notifications) = setup();
    let old_gate = ports.history_gate();
    let old = tokio::spawn({
        let owner = owner.clone();
        async move { owner.request(request("open", "v", "c")).await }
    });
    expect_call(&mut calls, "model.open").await;
    expect_call(&mut calls, "history").await;
    let duplicate = owner.request(request("open", "v", "c"));
    tokio::pin!(duplicate);
    assert!(futures_util::poll!(&mut duplicate).is_pending());
    let collision = owner
        .request(request("open", "v", "other"))
        .await
        .unwrap_err();
    assert_eq!(collision.operation, "open");
    assert_eq!(
        owner
            .request(request("release_view", "v", "c"))
            .await
            .unwrap(),
        true
    );
    let new_gate = ports.history_gate();
    let new = tokio::spawn({
        let owner = owner.clone();
        async move { owner.request(request("open", "v", "c")).await }
    });
    expect_call(&mut calls, "model.open").await;
    expect_call(&mut calls, "history").await;
    new_gate
        .send(Ok(snapshot(vec![w(json!({"id":"new"}))])))
        .unwrap();
    expect_call(&mut calls, "files").await;
    expect_call(&mut calls, "conversation.select").await;
    let fresh = notifications.recv().await.unwrap();
    assert_eq!(
        items(field(
            &items(field(change(&fresh), "mutations"))[1],
            "items"
        ))[0]
            .get("id")
            .unwrap(),
        "new"
    );
    assert_eq!(new.await.unwrap().unwrap(), json!({"id":"c"}));
    old_gate
        .send(Ok(snapshot(vec![w(json!({"id":"old"}))])))
        .unwrap();
    assert_eq!(old.await.unwrap().unwrap(), duplicate.await.unwrap());
    expect_call(&mut calls, "files").await;
    assert!(calls.try_recv().is_err());
    assert!(notifications.try_recv().is_err());
}

#[tokio::test]
async fn merged_overlay_secondary_and_paging_are_bounded() {
    let (owner, ports, _calls, mut notifications) = setup();
    let rows: Vec<_> = (0..90)
        .map(|i| w(json!({"id":format!("r{i}"),"value":i})))
        .collect();
    owner.on_event(
        "presentation.render",
        row_event(w(json!({"id":"r89","value":"live"})), false),
    );
    *ports.0.local.lock().unwrap() = vec![w(json!({"id":"r88","value":"file"}))];
    ports.history_gate().send(Ok(range_snapshot(rows[60..].to_vec(),61,90,true,false))).unwrap();
    owner.request(request("open","v","c")).await.unwrap();
    let init = notifications.recv().await.unwrap();
    let visible = items(field(&items(field(change(&init), "mutations"))[1], "items"));
    assert_eq!(visible.len(), 30);
    assert_eq!(field(&visible[28], "value"), "file");
    assert_eq!(field(&visible[29], "value"), "live");
    ports.history_gate().send(Ok(range_snapshot(rows[60..].to_vec(),61,90,true,false))).unwrap();
    owner
        .request(w(
            json!({"method":"open","viewId":"s","conversationId":"c","secondary":true}),
        ))
        .await
        .unwrap();
    assert_eq!(field(&notifications.recv().await.unwrap(), "viewId"), "s");
    ports.history_gate().send(Ok(range_snapshot(rows[30..60].to_vec(),31,90,true,true))).unwrap();
    let older = owner.request(page("v", "older", 1)).await.unwrap();
    assert_eq!(
        field(field(&older, "response"), "hasNewer").as_bool(),
        Some(false)
    );
    ports.history_gate().send(Ok(range_snapshot(rows[..30].to_vec(),1,90,false,true))).unwrap();
    let older = owner.request(page("v", "older", 2)).await.unwrap();
    assert_eq!(
        items(field(&older, "mutations"))[1],
        json!({"type":"trim_end","count":30})
    );
    assert_eq!(
        field(field(&older, "response"), "hasNewer").as_bool(),
        Some(true)
    );
    owner.on_event(
        "presentation.render",
        row_event(w(json!({"id":"tail","value":7})), true),
    );
    assert_eq!(field(&notifications.recv().await.unwrap(), "viewId"), "s");
    assert!(notifications.try_recv().is_err());
    let detached = owner.request(request("resync", "v", "c")).await.unwrap();
    assert_eq!(field(&detached, "atTail").as_bool(), Some(false));
    assert!(items(field(&detached, "rows")).is_empty());
    ports.history_gate().send(Ok(range_snapshot(rows[60..].to_vec(),61,91,true,true))).unwrap();
    let newer = owner.request(page("v", "newer", 3)).await.unwrap();
    assert_eq!(
        field(field(&newer, "response"), "hasNewer").as_bool(),
        Some(true)
    );
    ports.history_gate().send(Ok(range_snapshot(vec![w(json!({"id":"tail","value":7}))],91,91,true,false))).unwrap();
    let newer = owner.request(page("v", "newer", 4)).await.unwrap();
    assert_eq!(
        field(field(&newer, "response"), "hasNewer").as_bool(),
        Some(false)
    );
    let tail = owner.request(request("resync", "v", "c")).await.unwrap();
    assert_eq!(items(field(&tail, "rows")).len(), 31);
    assert_eq!(
        field(items(field(&tail, "rows")).last().unwrap(), "id"),
        "tail"
    );
    assert_eq!(*ports.0.ranges.lock().unwrap(), vec![
        Range::latest(30), Range::latest(30),
        Range {selector:"before",start:Some(61),snapshot:Some(90),count:30},
        Range {selector:"before",start:Some(31),snapshot:Some(90),count:30},
        Range {selector:"after",start:Some(60),snapshot:None,count:30},
        Range {selector:"after",start:Some(90),snapshot:None,count:30},
    ]);
}

#[tokio::test]
async fn empty_projection_keeps_authoritative_range_cursor_and_edges() {
    let (owner, ports, _calls, mut notifications)=setup();
    let empty=|first:u64,last:u64,older:bool,newer:bool| w(json!({
        "rows":[], "bounds":{"snapshotPosition":"90","firstPosition":first.to_string(),
            "lastPosition":last.to_string(),"hasOlder":older,"hasNewer":newer}
    }));
    ports.history_gate().send(Ok(empty(61,90,true,false))).unwrap();
    owner.request(request("open","v","c")).await.unwrap();
    let initial=notifications.recv().await.unwrap();
    assert_eq!(field(change(&initial),"response"),&json!({
        "requestId":0,"hasMore":true,"hasOlder":true,"hasNewer":false
    }));
    ports.history_gate().send(Ok(empty(31,60,true,true))).unwrap();
    let result=owner.request(page("v","older",1)).await.unwrap();
    assert_eq!(*field(field(&result,"response"),"hasOlder"),true);
    ports.history_gate().send(Ok(empty(1,30,false,true))).unwrap();
    let result=owner.request(page("v","older",2)).await.unwrap();
    assert_eq!(*field(field(&result,"response"),"hasOlder"),false);
    assert_eq!(*field(field(&result,"response"),"hasNewer"),true);
    assert_eq!(*ports.0.ranges.lock().unwrap(),vec![
        Range::latest(30),
        Range{selector:"before",start:Some(61),snapshot:Some(90),count:30},
        Range{selector:"before",start:Some(31),snapshot:Some(90),count:30},
    ]);
}

#[tokio::test]
async fn sealed_overflow_reacquires_latest_and_older_boundary() {
    let (owner,ports,_calls,mut notifications)=setup();
    let rows:Vec<_>=(0..100).map(|i|w(json!({"id":format!("r{i}"),"sendId":"s","value":i}))).collect();
    initial_open(&owner,&ports,rows[..30].to_vec()).await;
    notifications.recv().await.unwrap();
    for row in &rows[30..] {
        owner.on_event("presentation.render",row_event(row.clone(),true));
        notifications.recv().await.unwrap();
    }
    let tail=owner.request(request("resync","v","c")).await.unwrap();
    assert!(items(field(&tail,"rows")).len()<=240);
    ports.history_gate().send(Ok(range_snapshot(rows[70..].to_vec(),71,100,true,false))).unwrap();
    owner.on_event("send_persisted",receipt("s","100"));
    let event=notifications.recv().await.unwrap();
    assert_eq!(field(&event,"type"),"send_persisted");
    let refresh=notifications.recv().await.unwrap();
    let rendered=items(field(&items(field(change(&refresh),"mutations"))[1],"items"));
    assert_eq!(rendered.len(),30);
    assert_eq!(field(&rendered[0],"id"),"r70");
    ports.history_gate().send(Ok(range_snapshot(rows[40..70].to_vec(),41,100,true,true))).unwrap();
    let older=owner.request(page("v","older",1)).await.unwrap();
    assert_eq!(*field(field(&older,"response"),"hasOlder"),true);
    assert_eq!(ports.0.ranges.lock().unwrap().last().unwrap(),
        &Range{selector:"before",start:Some(71),snapshot:Some(100),count:30});
}

#[tokio::test]
async fn seal_requires_positive_root_cursor_and_recovery_is_single_flight() {
    let (owner, ports, mut calls, mut notifications) = setup();
    initial_open(&owner, &ports, vec![]).await;
    notifications.recv().await.unwrap();
    for method in [
        "model.open",
        "history",
        "files",
        "conversation.select",
    ] {
        expect_call(&mut calls, method).await;
    }
    owner.on_event("send_persisted", receipt("s", "0"));
    assert_eq!(
        field(&notifications.recv().await.unwrap(), "type"),
        "send_persisted"
    );
    assert!(calls.try_recv().is_err());
    let recovery = ports.history_gate();
    owner.on_event(
        "send_persisted",
        receipt("s", "123456789012345678901234567890"),
    );
    owner.on_event(
        "send_persisted",
        receipt("s", "123456789012345678901234567890"),
    );
    for _ in 0..2 {
        assert_eq!(
            field(&notifications.recv().await.unwrap(), "type"),
            "send_persisted"
        );
    }
    expect_call(&mut calls, "history").await;
    *ports.0.states.lock().unwrap() =
        w(json!({"s":{"sealed":true,"feedback":"like","through_position":"8"}}));
    recovery.send(Ok(snapshot(vec![dur()]))).unwrap();
    expect_call(&mut calls, "states").await;
    let restored = notifications.recv().await.unwrap();
    let row = &items(field(change(&restored), "items"))[0];
    assert_eq!(field(row, "finalized").as_bool(), Some(true));
    assert_eq!(field(row, "durationMs"), &json!(42));
    assert_eq!(field(row, "rating"), "like");
    assert!(calls.try_recv().is_err());
    owner.on_event("presentation.render", row_event(dur(), false));
    let updated = notifications.recv().await.unwrap();
    assert_eq!(
        field(field(change(&updated), "item"), "finalized").as_bool(),
        Some(true)
    );
    owner.on_event("send_persisted", receipt("s", "9"));
    let seal = notifications.recv().await.unwrap();
    assert_eq!(field(change(&seal), "type"), "update");
    assert_eq!(
        field(&notifications.recv().await.unwrap(), "type"),
        "send_persisted"
    );
    assert!(calls.try_recv().is_err());
}

#[tokio::test]
async fn resync_and_delete_fence_and_activity_terminal_order() {
    let (owner, ports, mut calls, mut notifications) = setup();
    initial_open(&owner, &ports, vec![w(json!({"id":"old"}))]).await;
    notifications.recv().await.unwrap();
    for method in [
        "model.open",
        "history",
        "files",
        "conversation.select",
    ] {
        expect_call(&mut calls, method).await;
    }
    for status in ["running", "finished", "running"] {
        owner.on_event(
            "activity",
            w(json!({"conversationId":"c","sendId":"s","status":status})),
        );
    }
    assert_eq!(
        field(
            field(&notifications.recv().await.unwrap(), "activity"),
            "status"
        ),
        "running"
    );
    assert_eq!(
        field(
            field(&notifications.recv().await.unwrap(), "activity"),
            "status"
        ),
        "finished"
    );
    assert!(notifications.try_recv().is_err());
    let nav = ports.navigation_gate();
    let resync = tokio::spawn({
        let owner = owner.clone();
        async move { owner.request(request("resync", "v", "c")).await }
    });
    expect_call(&mut calls, "navigation.snapshot").await;
    owner.on_event(
        "presentation.render",
        row_event(w(json!({"id":"live"})), true),
    );
    notifications.recv().await.unwrap();
    let deleted = owner
        .request(w(
            json!({"method":"delete_conversation","conversationId":"c"}),
        ))
        .await
        .unwrap();
    assert_eq!(field(&deleted, "deletedId"), "c");
    expect_call(&mut calls, "desktop").await;
    nav.send(Ok(w(json!([])))).unwrap();
    assert!(resync.await.unwrap().unwrap().is_null());
    assert_eq!(owner.request(page("v", "older", 0)).await.unwrap(), false);
    initial_open(&owner, &ports, vec![]).await;
    let init = notifications.recv().await.unwrap();
    assert!(items(field(&items(field(change(&init), "mutations"))[1], "items")).is_empty());
    let activity = owner
        .request(w(json!({"method":"activity_snapshot"})))
        .await
        .unwrap();
    assert_eq!(field(&items(&activity)[0], "status"), "finished");
}

#[tokio::test]
async fn invalid_durable_seal_and_restore_failure_preserve_original_error() {
    let (owner, ports, _calls, mut notifications) = setup();
    *ports.0.states.lock().unwrap() =
        w(json!({"s":{"sealed":true,"feedback":null,"through_position":"01"}}));
    ports
        .history_gate()
        .send(Ok(snapshot(vec![dur()])))
        .unwrap();
    let error = owner.request(request("open", "v", "c")).await.unwrap_err();
    assert_eq!(error.operation, "history");
    assert!(notifications.try_recv().is_err());
    assert_eq!(
        owner
            .request(request("release_view", "v", "c"))
            .await
            .unwrap(),
        false
    );
    initial_open(&owner, &ports, vec![]).await;
    notifications.recv().await.unwrap();
    let recovery = ports.history_gate();
    owner.on_event("send_persisted", receipt("s", "1"));
    notifications.recv().await.unwrap();
    let original: WireHhError = HhError::with_causes(
        "root",
        "read_history",
        "system_error",
        "disk failure",
        vec![json!({"code":5})],
        vec![HhError::new("sqlite", "read", "exception", "nested")],
    )
    .into();
    recovery.send(Err(original.clone())).unwrap();
    let error = notifications.recv().await.unwrap();
    let cause = &items(field(field(&error, "error"), "causes"))[0];
    assert_eq!(
        WireHhError::from_http_json(cause.clone()).unwrap(),
        original
    );
}
