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
    let first_id=rows.first().and_then(|r|r.get("id")).and_then(W::as_str).map(str::to_owned);
    let last_id=rows.last().and_then(|r|r.get("id")).and_then(W::as_str).map(str::to_owned);
    let rows = rows.into_iter().map(|row| W::Object([("row".into(),row)].into_iter().collect())).collect();
    let bounds = w(json!({"snapshotPosition":snapshot.to_string(),
        "snapshotRevision":"0:0:0","firstRowId":first_id,"lastRowId":last_id,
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
    file_sends: Mutex<Vec<Vec<String>>>,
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
    fn file_change_rows(&self, _: WireText, sends: Vec<String>) -> BoxFuture<'_, ViewResult<Vec<W>>> {
        self.call("files");
        self.0.file_sends.lock().unwrap().push(sends);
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
        file_sends: Mutex::new(vec![]),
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
    let rows: Vec<_> = (0..360)
        .map(|i| if i == 358 { w(json!({"id":"r358","type":"file_changes","conversationId":"c","sendId":"s","value":i})) }
            else { w(json!({"id":format!("r{i}"),"value":i})) })
        .collect();
    owner.on_event(
        "presentation.render",
        row_event(w(json!({"id":"r359","value":"live"})), false),
    );
    *ports.0.local.lock().unwrap() = vec![w(json!({"id":"r358","type":"file_changes","conversationId":"c","sendId":"s","value":"file"}))];
    ports.history_gate().send(Ok(range_snapshot(rows[240..].to_vec(),241,360,true,false))).unwrap();
    owner.request(request("open","v","c")).await.unwrap();
    let init = notifications.recv().await.unwrap();
    let visible = items(field(&items(field(change(&init), "mutations"))[1], "items"));
    assert_eq!(visible.len(), 120);
    assert_eq!(field(&visible[118], "value"), "file");
    assert_eq!(field(&visible[119], "value"), "live");
    ports.history_gate().send(Ok(range_snapshot(rows[240..].to_vec(),241,360,true,false))).unwrap();
    owner
        .request(w(
            json!({"method":"open","viewId":"s","conversationId":"c","secondary":true}),
        ))
        .await
        .unwrap();
    assert_eq!(field(&notifications.recv().await.unwrap(), "viewId"), "s");
    ports.history_gate().send(Ok(range_snapshot(rows[120..240].to_vec(),121,360,true,true))).unwrap();
    let older = owner.request(page("v", "older", 1)).await.unwrap();
    assert_eq!(
        field(field(&older, "response"), "hasNewer").as_bool(),
        Some(false)
    );
    ports.history_gate().send(Ok(range_snapshot(rows[..120].to_vec(),1,360,false,true))).unwrap();
    let older = owner.request(page("v", "older", 2)).await.unwrap();
    assert_eq!(
        items(field(&older, "mutations"))[1],
        json!({"type":"trim_end","count":120})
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
    ports.history_gate().send(Ok(range_snapshot(rows[240..].to_vec(),241,361,true,true))).unwrap();
    let newer = owner.request(page("v", "newer", 3)).await.unwrap();
    assert_eq!(
        field(field(&newer, "response"), "hasNewer").as_bool(),
        Some(true)
    );
    ports.history_gate().send(Ok(range_snapshot(vec![w(json!({"id":"tail","value":7}))],361,361,true,false))).unwrap();
    let newer = owner.request(page("v", "newer", 4)).await.unwrap();
    assert_eq!(
        field(field(&newer, "response"), "hasNewer").as_bool(),
        Some(false)
    );
    let tail = owner.request(request("resync", "v", "c")).await.unwrap();
    assert_eq!(items(field(&tail, "rows")).len(), 240);
    assert_eq!(
        field(items(field(&tail, "rows")).last().unwrap(), "id"),
        "tail"
    );
    assert_eq!(*ports.0.ranges.lock().unwrap(), vec![
        Range::latest(120), Range::latest(120),
        Range {selector:"before",start:Some("r240".into()),snapshot:None,revision:None,count:120},
        Range {selector:"before",start:Some("r120".into()),snapshot:None,revision:None,count:120},
        Range {selector:"after",start:Some("r239".into()),snapshot:None,revision:None,count:120},
        Range {selector:"after",start:Some("r359".into()),snapshot:None,revision:None,count:120},
    ]);
}

#[tokio::test]
async fn local_file_row_uses_duration_anchor_and_root_only_cursors() {
    let (owner, ports, _calls, mut notifications) = setup();
    let rows: Vec<_> = (0..360).map(|i| if i == 240 { dur() }
        else { w(json!({"id":format!("r{i}"),"sendId":"unanchored"})) }).collect();
    let file = w(json!({"id":"file-changes:c:s","type":"file_changes","conversationId":"c","sendId":"s","value":"local"}));
    *ports.0.local.lock().unwrap() = vec![file.clone(), file.clone(),
        w(json!({"id":"file-changes:c:unanchored","type":"file_changes","conversationId":"c","sendId":"unanchored"})),
        w(json!({"id":"foreign","type":"file_changes","conversationId":"other","sendId":"s"}))];
    ports.history_gate().send(Ok(range_snapshot(rows[240..].to_vec(),241,360,true,false))).unwrap();
    owner.request(request("open","v","c")).await.unwrap();
    let init = notifications.recv().await.unwrap();
    let visible = items(field(&items(field(change(&init),"mutations"))[1],"items"));
    // The 120-row cut would split a local card from its duration; recover
    // both on the next older request using the first real Root row.
    assert_eq!(visible.len(),119);
    assert_eq!(field(&visible[0],"id"),"r241");
    ports.history_gate().send(Ok(range_snapshot(rows[121..241].to_vec(),122,360,true,true))).unwrap();
    let older = owner.request(page("v","older",1)).await.unwrap();
    let prepended = items(field(&items(field(&older,"mutations"))[0],"items"));
    assert_eq!(prepended.len(),121);
    assert_eq!(&prepended[119], &file);
    assert_eq!(field(&prepended[120],"id"),"duration");
    assert_eq!(items(field(&owner.request(request("resync","v","c")).await.unwrap(),"rows")).len(),240);
    assert_eq!(ports.0.ranges.lock().unwrap()[1].start.as_deref(),Some("r241"));
    assert_eq!(*ports.0.file_sends.lock().unwrap(),vec![vec!["s".to_string()],vec!["s".to_string()]]);
}

#[tokio::test]
async fn existing_root_file_row_on_adjacent_page_replaces_local_card_once() {
    let (owner, ports, _calls, mut notifications) = setup();
    let id = "file-changes:c:s";
    let file = w(json!({"id":id,"type":"file_changes","conversationId":"c","sendId":"s","value":"local"}));
    *ports.0.local.lock().unwrap() = vec![file.clone()];
    ports.history_gate().send(Ok(range_snapshot(vec![dur()],2,2,true,false))).unwrap();
    owner.request(request("open","v","c")).await.unwrap();
    let init = notifications.recv().await.unwrap();
    let visible = items(field(&items(field(change(&init),"mutations"))[1],"items"));
    assert_eq!(visible, &[file.clone(),dur()]);
    ports.history_gate().send(Ok(range_snapshot(vec![w(json!({"id":id,"type":"file_changes","conversationId":"c","sendId":"s","value":"old"}))],1,2,false,true))).unwrap();
    owner.request(page("v","older",1)).await.unwrap();
    assert_eq!(ports.0.ranges.lock().unwrap()[1].start.as_deref(),Some("duration"));
    let result = owner.request(request("resync","v","c")).await.unwrap();
    assert_eq!(items(field(&result,"rows")), &[file,dur()]);
}

#[tokio::test]
async fn empty_normalized_range_keeps_authoritative_edges() {
    let (owner, ports, _calls, mut notifications)=setup();
    ports.history_gate().send(Ok(range_snapshot(vec![],1,90,false,false))).unwrap();
    owner.request(request("open","v","c")).await.unwrap();
    let initial=notifications.recv().await.unwrap();
    assert_eq!(field(change(&initial),"response"),&json!({
        "requestId":0,"hasMore":false,"hasOlder":false,"hasNewer":false
    }));
    let result=owner.request(page("v","older",1)).await.unwrap();
    assert_eq!(*field(field(&result,"response"),"hasOlder"),false);
    assert_eq!(*field(field(&result,"response"),"hasNewer"),false);
    assert_eq!(*ports.0.ranges.lock().unwrap(),vec![Range::latest(120)]);
}

#[tokio::test]
async fn sealed_overflow_reacquires_latest_and_older_boundary() {
    let (owner,ports,_calls,mut notifications)=setup();
    let rows:Vec<_>=(0..400).map(|i|w(json!({"id":format!("r{i}"),"sendId":"s","value":i}))).collect();
    initial_open(&owner,&ports,rows[..120].to_vec()).await;
    notifications.recv().await.unwrap();
    for row in &rows[120..] {
        owner.on_event("presentation.render",row_event(row.clone(),true));
        notifications.recv().await.unwrap();
    }
    let tail=owner.request(request("resync","v","c")).await.unwrap();
    assert!(items(field(&tail,"rows")).len()<=240);
    ports.history_gate().send(Ok(range_snapshot(rows[280..].to_vec(),281,400,true,false))).unwrap();
    owner.on_event("send_persisted",receipt("s","400"));
    let event=notifications.recv().await.unwrap();
    assert_eq!(field(&event,"type"),"send_persisted");
    let refresh=notifications.recv().await.unwrap();
    let rendered=items(field(&items(field(change(&refresh),"mutations"))[1],"items"));
    assert_eq!(rendered.len(),120);
    assert_eq!(field(&rendered[0],"id"),"r280");
    ports.history_gate().send(Ok(range_snapshot(rows[160..280].to_vec(),161,400,true,true))).unwrap();
    let older=owner.request(page("v","older",1)).await.unwrap();
    assert_eq!(*field(field(&older,"response"),"hasOlder"),true);
    assert_eq!(ports.0.ranges.lock().unwrap().last().unwrap(),
        &Range{selector:"before",start:Some("r280".into()),snapshot:None,revision:None,count:120});
}

#[tokio::test]
async fn tail_refresh_replaces_live_file_card_with_one_local_durable_copy() {
    let (owner, ports, _calls, mut notifications) = setup();
    initial_open(&owner,&ports,vec![]).await;
    notifications.recv().await.unwrap();
    let rows:Vec<_>=(0..241).map(|i|w(json!({"id":format!("r{i}"),"sendId":"s"}))).collect();
    for row in &rows {
        owner.on_event("presentation.render",row_event(row.clone(),true));
        notifications.recv().await.unwrap();
    }
    let file = w(json!({"id":"file-changes:c:s","type":"file_changes","conversationId":"c","sendId":"s","value":"saved"}));
    owner.on_event("presentation.render",row_event(file.clone(),true));
    notifications.recv().await.unwrap();
    *ports.0.local.lock().unwrap()=vec![file.clone()];
    let mut tail=rows[122..].to_vec();
    tail.push(dur());
    ports.history_gate().send(Ok(range_snapshot(tail,123,242,true,false))).unwrap();
    owner.on_event("send_persisted",receipt("s","242"));
    assert_eq!(field(&notifications.recv().await.unwrap(),"type"),"send_persisted");
    let refreshed=notifications.recv().await.unwrap();
    let rendered=items(field(&items(field(change(&refreshed),"mutations"))[1],"items"));
    assert_eq!(rendered.len(),121);
    assert_eq!(rendered[119],file);
    assert_eq!(field(&rendered[120],"id"),"duration");
    assert_eq!(field(&rendered[120],"finalized"),&W::Bool(true));
    let snapshot=owner.request(request("resync","v","c")).await.unwrap();
    assert_eq!(items(field(&snapshot,"rows")),rendered);
    assert_eq!(ports.0.file_sends.lock().unwrap().last().unwrap(),&vec!["s".to_string()]);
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
async fn scoped_error_notices_resync_latest_eight_without_cross_conversation_leak() {
    let (owner, ports, _calls, mut notifications)=setup();
    initial_open(&owner,&ports,vec![]).await;
    notifications.recv().await.unwrap();
    for i in 0..10 {
        owner.on_event("error",w(json!({"type":"error","conversationId":"c","noticeId":format!("notice-{i}"),"error":{"message":format!("error-{i}")}})));
        assert_eq!(field(&notifications.recv().await.unwrap(),"noticeId").as_str(),Some(format!("notice-{i}").as_str()));
    }
    owner.on_event("error",w(json!({"type":"error","conversationId":"other","noticeId":"other","error":{"message":"other"}})));
    notifications.recv().await.unwrap();
    let snapshot=owner.request(request("resync","v","c")).await.unwrap();
    let notices=items(field(&snapshot,"errorNotices"));
    assert_eq!(notices.len(),8);
    assert_eq!(field(&notices[0],"id"),"notice-2");
    assert_eq!(field(&notices[7],"id"),"notice-9");
    owner.request(request("release_view","v","c")).await.unwrap();
    initial_open(&owner,&ports,vec![]).await;
    notifications.recv().await.unwrap();
    assert_eq!(field(&owner.request(request("resync","v","c")).await.unwrap(),"errorNotices"),field(&snapshot,"errorNotices"));
    owner.request(w(json!({"method":"delete_conversation","conversationId":"c"}))).await.unwrap();
    initial_open(&owner,&ports,vec![]).await;
    notifications.recv().await.unwrap();
    assert!(items(field(&owner.request(request("resync","v","c")).await.unwrap(),"errorNotices")).is_empty());
}

#[tokio::test]
async fn context_usage_survives_reopen_and_resync_without_cross_conversation_leakage() {
    let (owner, ports, _calls, mut notifications) = setup();
    initial_open(&owner, &ports, vec![]).await;
    notifications.recv().await.unwrap();
    let first = w(json!({"used":49029,"limit":64000}));
    let latest = w(json!({"used":53000,"limit":64000}));
    for (conversation, usage) in [("c", first), ("other", w(json!({"used":2,"limit":100}))), ("c", latest.clone())] {
        owner.on_event("context_usage", w(json!({"conversationId":conversation,"usage":usage})));
        let event = notifications.recv().await.unwrap();
        assert_eq!(field(&event, "type"), "context_usage");
        assert_eq!(field(&event, "conversationId"), conversation);
        assert_eq!(field(&event, "usage"), &usage);
    }
    let snapshot = owner.request(request("resync", "v", "c")).await.unwrap();
    assert_eq!(field(&snapshot, "usage"), &latest);
    owner.request(request("release_view", "v", "c")).await.unwrap();
    initial_open(&owner, &ports, vec![]).await;
    notifications.recv().await.unwrap();
    assert_eq!(field(&owner.request(request("resync","v","c")).await.unwrap(),"usage"), &latest);
    owner.request(w(json!({"method":"delete_conversation","conversationId":"c"}))).await.unwrap();
    initial_open(&owner, &ports, vec![]).await;
    notifications.recv().await.unwrap();
    assert!(owner.request(request("resync","v","c")).await.unwrap().get("usage").is_none());
}

#[tokio::test]
async fn lifecycle_evidence_survives_renderer_reload_without_inventing_durable_status() {
    let (owner, _, _, mut notifications) = setup();
    owner.on_event("activity", w(json!({"conversationId":"c","sendId":"s","status":"running"})));
    notifications.recv().await.unwrap();
    let cancel = json!({"kind":"send_cancel_requested","conversationId":"c","sendId":"s","occurrenceId":"root:1","cancelId":"root:c","timestampMs":1,"phase":"native","activity":"request_status","trigger":"workspace_error","operation":"session_control","requestId":"chat:1"});
    owner.on_event("send_lifecycle",w(cancel.clone()));
    notifications.recv().await.unwrap();
    let pending = owner.request(w(json!({"method":"activity_snapshot"}))).await.unwrap();
    assert_eq!(field(field(&items(&pending)[0],"cancelLifecycle"),"requestId"),"chat:1");
    assert!(items(&pending)[0].get("presentationEnded").is_none());
    let mut confirmed = cancel.clone();
    confirmed["kind"] = json!("send_cancel_confirmed");
    confirmed["occurrenceId"] = json!("root:2");
    confirmed["timestampMs"] = json!(2);
    confirmed["stage"] = json!("settlement");
    confirmed["proof"] = json!("native_cancel_receipt");
    owner.on_event("send_lifecycle", w(json!({"conversationId":"c","sendId":"s","event":{"source":"sessions_v2","type":"request_finished"}})));
    assert_eq!(field(&notifications.recv().await.unwrap(),"type"), "send_lifecycle");
    let before = owner.request(w(json!({"method":"activity_snapshot"}))).await.unwrap();
    assert!(items(&before)[0].get("presentationEnded").is_none());
    owner.on_event("send_lifecycle", w(json!({"conversationId":"c","sendId":"s","kind":"native_process_exited","exitCode":1})));
    assert_eq!(field(&notifications.recv().await.unwrap(),"kind"), "native_process_exited");
    owner.on_event("activity", w(json!({"conversationId":"c","sendId":"s","status":"running"})));
    let update = notifications.recv().await.unwrap();
    assert_eq!(field(field(&update,"activity"),"presentationEnded"), &W::Bool(true));
    let after = owner.request(w(json!({"method":"activity_snapshot"}))).await.unwrap();
    assert_eq!(field(&items(&after)[0],"status"), "running");
    assert_eq!(field(&items(&after)[0],"presentationEnded"), &W::Bool(true));
    owner.on_event("send_lifecycle",w(confirmed));
    notifications.recv().await.unwrap();
    owner.on_event("send_lifecycle",w(cancel));
    notifications.recv().await.unwrap();
    let replayed = owner.request(w(json!({"method":"activity_snapshot"}))).await.unwrap();
    assert_eq!(field(field(&items(&replayed)[0],"cancelLifecycle"),"kind"),"send_cancel_confirmed");
    owner.on_event("activity", w(json!({"conversationId":"c","sendId":"s","status":"failed"})));
    let terminal = notifications.recv().await.unwrap();
    assert_eq!(field(field(&terminal,"activity"),"status"),"failed");
    assert!(field(&terminal,"activity").get("cancelLifecycle").is_none());
}

#[tokio::test]
async fn normal_completion_keeps_finalizing_evidence_until_terminal_receipt() {
    let (owner, _, _, mut notifications) = setup();
    owner.on_event("activity", w(json!({"conversationId":"c","sendId":"s","status":"running"})));
    notifications.recv().await.unwrap();
    let finished = w(json!({"conversationId":"c","sendId":"s","event":{"source":"sessions_v2","type":"session_finished"}}));
    owner.on_event("send_lifecycle", finished);
    notifications.recv().await.unwrap();
    let snapshot = owner.request(w(json!({"method":"activity_snapshot"}))).await.unwrap();
    assert_eq!(field(&items(&snapshot)[0],"status"), "running");
    assert_eq!(field(&items(&snapshot)[0],"finalizing"), &w(json!({})));
    let eof = w(json!({"conversationId":"c","sendId":"s","kind":"native_eof","sendStartedAtMs":100,"sessionEndedAtMs":4000}));
    owner.on_event("send_lifecycle", eof.clone());
    notifications.recv().await.unwrap();
    owner.on_event("activity", w(json!({"conversationId":"c","sendId":"s","status":"running"})));
    let update = notifications.recv().await.unwrap();
    assert_eq!(field(field(&update,"activity"),"finalizing"), &w(json!({"startedAtMs":100,"endedAtMs":4000})));
    owner.on_event("send_lifecycle", w(json!({"conversationId":"c","sendId":"s","kind":"send_aborted"})));
    notifications.recv().await.unwrap();
    owner.on_event("send_lifecycle", eof);
    notifications.recv().await.unwrap();
    let snapshot = owner.request(w(json!({"method":"activity_snapshot"}))).await.unwrap();
    assert!(items(&snapshot)[0].get("finalizing").is_none());
    assert_eq!(field(&items(&snapshot)[0],"presentationEnded"), &W::Bool(true));
    owner.on_event("activity", w(json!({"conversationId":"c","sendId":"s","status":"failed"})));
    let terminal = notifications.recv().await.unwrap();
    assert!(field(&terminal,"activity").get("finalizing").is_none());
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
