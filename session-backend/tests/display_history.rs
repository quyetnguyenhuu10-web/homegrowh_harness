//! Actual authenticated Root HTTP/SSE + SQLite normalized display cache.
use base64::Engine as _;
use hh_root_backend::{catalog::Catalog,coordinator::RootCoordinator,event_store::ConversationEventStore,http::ListenerConfig,static_config::RootConfig,transport::{RootHttpOptions,RootHttpServer}};
use http_body_util::{BodyExt,Full};
use hyper::{body::Bytes,Request};
use hyper_util::rt::TokioIo;
use rusqlite::{params,Connection};
use serde_json::{json,Value};
use std::{net::SocketAddr,path::PathBuf,sync::Arc};

struct Temp(PathBuf);
impl Drop for Temp {fn drop(&mut self){let _=std::fs::remove_dir_all(&self.0);}}
fn insert(db:&Connection,pos:i64,source:&str,kind:&str,run:&str,stream:&str,data:Value,at:i64){
    db.execute("INSERT INTO events(row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json) VALUES(?1,'event','1',?2,?3,2,?4,?5,?6)",
        params![pos,at.to_string(),source,kind,json!([{"type":"desktop_run_id","value":run},{"type":"stream_id","value":stream}]).to_string(),data.to_string()]).unwrap();
}
async fn request(addr:SocketAddr,q:Value)->hyper::Response<hyper::body::Incoming>{
    let (mut sender,conn)=hyper::client::conn::http1::handshake(TokioIo::new(tokio::net::TcpStream::connect(addr).await.unwrap())).await.unwrap();
    tokio::spawn(async move{let _=conn.await;});
    sender.send_request(Request::builder().method("POST").uri("/v1/conversation/history/rows").header("host",addr.to_string()).header("content-type","application/json")
        .header("authorization",format!("Bearer {}","b".repeat(64))).body(Full::new(Bytes::from(q.to_string()))).unwrap()).await.unwrap()
}
async fn read(addr:SocketAddr,q:Value)->(Value,Vec<Value>,Value,usize){
    let response=request(addr,q.clone()).await;
    let status=response.status().as_u16();
    let body=String::from_utf8(response.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
    assert_eq!(status,200,"{body}");
    let frames:Vec<Value>=body.lines().filter_map(|l|l.strip_prefix("data: ")).map(|l|serde_json::from_str(l).unwrap()).collect();
    let begin=frames.first().unwrap().clone();let end=frames.last().unwrap().clone();
    assert_eq!(begin["kind"],"history_begin");assert_eq!(end["kind"],"history_end","{body}");
    for name in ["conversationId","selector","snapshotPosition","snapshotRevision","firstPosition","lastPosition","firstRowId","lastRowId","hasOlder","hasNewer"]{
        assert_eq!(begin[name],end[name],"{name}");
    }
    let mut rows=Vec::new();let mut bytes=Vec::new();let mut pos=None;
    for frame in &frames[1..frames.len()-1]{
        assert_eq!(frame["kind"],"history_chunk");
        assert_eq!(frame["conversationId"],q["conversationId"]);
        assert_eq!(frame["snapshotPosition"],begin["snapshotPosition"]);
        assert_eq!(frame["snapshotRevision"],begin["snapshotRevision"]);
        assert_eq!(frame["offset"],bytes.len());
        if bytes.is_empty(){pos=Some(frame["rowPosition"].clone());}
        assert_eq!(Some(frame["rowPosition"].clone()),pos);
        let part=base64::engine::general_purpose::STANDARD.decode(frame["bytesBase64"].as_str().unwrap()).unwrap();
        assert!(part.len()<=48*1024);bytes.extend(part);
        let total=frame["totalBytes"].as_u64().unwrap() as usize;
        assert!(bytes.len()<=total);
        if bytes.len()==total{
            let row:Value=serde_json::from_slice(&bytes).unwrap();
            assert_eq!(row["ordinal"],frame["rowPosition"]);
            assert_eq!(row["rowId"],row["row"]["id"]);
            rows.push(row);bytes.clear();
        }
    }
    assert!(bytes.is_empty());assert_eq!(end["rowCount"],rows.len());
    assert_eq!(begin["firstRowId"],rows.first().map(|v|v["rowId"].clone()).unwrap_or(Value::Null));
    assert_eq!(begin["lastRowId"],rows.last().map(|v|v["rowId"].clone()).unwrap_or(Value::Null));
    (begin,rows,end,frames.len()-2)
}
fn query(conversation:&str,selector:&str,count:usize,anchor:Option<&str>,pin:Option<&Value>)->Value{
    let mut q=json!({"conversationId":conversation,"selector":selector,"rowCount":count});
    if let Some(anchor)=anchor{q["startRow"]=json!(anchor);}
    if let Some(pin)=pin{q["snapshotPosition"]=pin["snapshotPosition"].clone();q["snapshotRevision"]=pin["snapshotRevision"].clone();}
    q
}
#[tokio::test]
async fn normalized_rows_restore_original_id_order_and_incremental_checkpoints(){
    let temp=Temp(std::env::temp_dir().join(format!("hh-root-display-history-{}",uuid::Uuid::new_v4())));
    std::fs::create_dir(&temp.0).unwrap();
    let catalog=Catalog::open(&temp.0,temp.0.join("catalog.sqlite")).unwrap();
    let owner=catalog.create(Some("display-owner")).unwrap();
    let store=ConversationEventStore::open(&owner).unwrap();
    let db=Connection::open(store.path()).unwrap();
    // A prior owner cache with no Root projector provenance must not be served.
    db.execute("INSERT INTO display_cache_rows(ordinal,row_id,row_json) VALUES(1,'stale','{\"id\":\"stale\",\"type\":\"user\",\"content\":\"stale\"}')",[]).unwrap();
    insert(&db,2,"host_desktop","user_message","send-a","one",json!({"input_id":"send-a","content":"hello","send_started_at_ms":10}),20);
    insert(&db,4,"sessions_v2","tool_snapshot","send-a","one",json!({"ready":true,"turn_id":{"$hh_type":"bigint","value":"9"},"tool_index":{"$hh_type":"bigint","value":"0"},"tool_call":{"id":"call-a","function":{"name":"Shell","arguments":"{\"command\":\"echo ok\",\"description\":\"fixture\"}"}}}),30);
    // Cross at least one committed checkpoint, with gapped durable row IDs.
    for i in 0..65 {insert(&db,10+i*2,"fixture","irrelevant","send-a","one",json!({}),100-i);}
    insert(&db,150,"sessions_v2","tool_result","send-a","one",json!({"call_id":"call-a","result":{"tool_call_id":"call-a","content":"{\"ok\":true,\"value\":{\"output\":\"ok\"}}"}}),40);
    insert(&db,152,"provider","content_snapshot","send-a","one",json!({"phase":"request","content":"prefix"}),41);
    let large="Tiếng Việt🙂".repeat(16000);
    insert(&db,155,"provider","content_snapshot","send-a","one",json!({"phase":"request","content":large}),42);
    insert(&db,160,"provider","reasoning_snapshot","send-a","one",json!({"phase":"request","reasoning":"reason"}),43);
    insert(&db,162,"chat_workspace","first_ai_row_started","send-a","one",json!({"row_id":"r","row_type":"reply"}),40);
    insert(&db,164,"sessions_v2","session_finished","send-a","one",json!({}),50);
    insert(&db,170,"host_desktop","user_message","send-b","two",json!({"input_id":"send-b","content":"discard me"}),51);
    insert(&db,172,"host_desktop","user_message","send-b","two",json!({"input_id":"send-b","content":"discard me","user_message_failed":true,"user_message_failure_stage":"before_request"}),52);
    insert(&db,174,"provider","content_snapshot","send-b","two",json!({"phase":"request","content":"must not resurrect"}),53);
    insert(&db,180,"host_desktop","user_message","send-c","three",json!({"input_id":"send-c","content":"last"}),54);
    let registry=PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("configs/model_protocol.json");
    let mut server=RootHttpServer::open(RootHttpOptions{
        listener:ListenerConfig{host:"127.0.0.1".into(),port:0,token:Some("b".repeat(64)),tls_enabled:false},tls:None,
        operations:Some(Arc::new(RootCoordinator::open(RootConfig{root:temp.0.clone(),runtime_path:registry.clone(),backend_config_path:registry.clone(),database_root:temp.0.clone(),catalog_db_path:temp.0.join("catalog.sqlite"),protocol_path:registry,native_executable:std::env::current_exe().unwrap()}).unwrap()))
    }).await.unwrap();
    let addr=server.local_addr();
    let (pin,rows,_,chunks)=read(addr,query(&owner.id,"earliest",20,None,None)).await;
    assert_eq!(pin["snapshotPosition"],"180");
    assert_eq!(rows.len(),6,"{rows:?}");
    assert_eq!(rows[0]["rowId"],"send-a");assert_eq!(rows[0]["row"]["firstAiRowAtMs"],40);
    assert_eq!(rows[0]["row"]["content"],"hello");
    let tool=hh_root_display_projection::dependencies::tool_presentation_dispatcher::tool_row_id(&owner.id.as_str().into(),&"send-a".into(),&"9".into(),&"call-a".into());
    assert_eq!(rows[1]["rowId"],tool);assert_eq!(rows[1]["row"]["type"],"tool");
    assert_eq!(rows[1]["row"]["lifecycle"]["status"],"completed");assert_eq!(rows[1]["row"]["lifecycle"]["startedAtMs"],30);
    assert_eq!(rows[1]["row"]["lifecycle"]["finishedAtMs"],40);
    assert_eq!(rows[2]["row"]["type"],"reply");assert_eq!(rows[2]["row"]["content"],large);
    assert_eq!(rows[3]["row"]["type"],"thinking");assert_eq!(rows[3]["row"]["content"],"reason");
    assert_eq!(rows[4]["row"]["type"],"session_duration");
    assert_eq!(rows[5]["rowId"],"send-c");
    assert!(chunks>rows.len(),"large display record must fragment");
    for (i,row) in rows.iter().enumerate(){assert_eq!(row["ordinal"],(i+1).to_string());}
    let checkpoint:(i64,Option<i64>,i64)=db.query_row("SELECT cached_position,cached_revision,source_revision FROM display_cache_version WHERE id=1",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
    assert_eq!(checkpoint.0,180);assert_eq!(checkpoint.1,Some(checkpoint.2));
    let count:i64=db.query_row("SELECT COUNT(*) FROM display_cache_rows",[],|r|r.get(0)).unwrap();assert_eq!(count,6);
    let (b,latest,_,_)=read(addr,query(&owner.id,"latest",2,None,Some(&pin))).await;
    assert_eq!(latest,rows[4..]);assert_eq!(b["hasOlder"],true);assert_eq!(b["hasNewer"],false);
    let (b,before,_,_)=read(addr,query(&owner.id,"before",2,Some(rows[4]["rowId"].as_str().unwrap()),Some(&pin))).await;
    assert_eq!(before,rows[2..4]);assert_eq!(b["hasOlder"],true);assert_eq!(b["hasNewer"],true);
    let (_,start,_,_)=read(addr,query(&owner.id,"start",2,Some(&tool),Some(&pin))).await;assert_eq!(start,rows[1..3]);
    let (_,after,_,_)=read(addr,query(&owner.id,"after",1,Some(&tool),Some(&pin))).await;assert_eq!(after,rows[2..3]);
    let (_,empty,_,_)=read(addr,query(&owner.id,"after",2,Some("send-c"),Some(&pin))).await;assert!(empty.is_empty());
    // Unpinned refresh consumes only suffix; prior pin remains readable until
    // the cache is updated, then rejects the stale snapshot rather than lying.
    insert(&db,190,"provider","content_snapshot","send-a","one",json!({"phase":"request","content":"updated"}),60);
    let (_,old,_,_)=read(addr,query(&owner.id,"start",1,Some(rows[2]["rowId"].as_str().unwrap()),Some(&pin))).await;assert_eq!(old,rows[2..3]);
    let (fresh,updated,_,_)=read(addr,query(&owner.id,"earliest",20,None,None)).await;
    assert_ne!(fresh["snapshotRevision"],pin["snapshotRevision"]);assert_eq!(fresh["snapshotPosition"],"190");
    assert_eq!(updated[2]["ordinal"],rows[2]["ordinal"]);assert_eq!(updated[2]["rowId"],rows[2]["rowId"]);
    assert_eq!(updated[2]["row"]["content"],"updated");
    assert_eq!(request(addr,query(&owner.id,"latest",2,None,Some(&pin))).await.status().as_u16(),409);
    // Same maximum row ID mutation must invalidate the snapshot.
    db.execute("UPDATE events SET data_json=json_set(data_json,'$.content','changed again') WHERE row_position=190",[]).unwrap();
    assert_eq!(request(addr,query(&owner.id,"latest",2,None,Some(&fresh))).await.status().as_u16(),409);
    let (rebuilt,new_rows,_,_)=read(addr,query(&owner.id,"earliest",20,None,None)).await;
    assert_eq!(rebuilt["snapshotPosition"],"190");assert_ne!(rebuilt["snapshotRevision"],fresh["snapshotRevision"]);
    assert_eq!(new_rows[2]["row"]["content"],"changed again");assert_eq!(new_rows[2]["rowId"],rows[2]["rowId"]);
    assert_eq!(request(addr,query(&owner.id,"start",2,Some("missing"),Some(&rebuilt))).await.status().as_u16(),409);
    // Materialize the command row while it is still running, then complete
    // only one command through the real terminal persistence owner. The
    // terminal revision (not the raw event position) must refresh this row.
    insert(&db,200,"sessions_v2","tool_snapshot","send-c","three",json!({"ready":true,"turn_id":{"$hh_type":"bigint","value":"9"},"tool_index":{"$hh_type":"bigint","value":"0"},"tool_call":{"id":"terminal-call","function":{"name":"TerminalRun","arguments":"{}"}}}),70);
    let result=json!({"ok":true,"value":{"batch":true,"commands":[{"terminalId":"term-timed","commandId":1,"status":"running"},{"terminalId":"term-legacy","commandId":2,"status":"running"}]}});
    insert(&db,201,"sessions_v2","tool_result","send-c","three",json!({"call_id":"terminal-call","result":{"tool_call_id":"terminal-call","content":result.to_string()}}),71);
    let (running,_,_,_)=read(addr,query(&owner.id,"latest",20,None,None)).await;
    for (cursor,id,command,timing) in [(1,"term-timed",1,Some((100,119))),(2,"term-legacy",2,None)] {
        store.append_terminal_delta(&hh_root_backend::event_store::TerminalFrame{stream_id:"time-fixture".into(),cursor,terminal_id:id.into(),command_id:command,bytes_base64:"".into(),completed:true,timing}).unwrap();
    }
    let (settled,settled_rows,_,_)=read(addr,query(&owner.id,"latest",20,None,None)).await;
    assert_eq!(settled["snapshotPosition"],running["snapshotPosition"]);
    assert_ne!(settled["snapshotRevision"],running["snapshotRevision"]);
    assert_eq!(request(addr,query(&owner.id,"latest",20,None,Some(&running))).await.status().as_u16(),409);
    let terminal_row=settled_rows.iter().find(|row|row["row"]["payload"]["result"]["batch"]==true).unwrap();
    let commands=&terminal_row["row"]["payload"]["result"]["commands"];
    assert_eq!(commands[0]["startedAtMs"],100);
    assert_eq!(commands[0]["finishedAtMs"],119);
    assert!(commands[1].get("startedAtMs").is_none());
    assert!(commands[1].get("finishedAtMs").is_none());
    // Force cold reconstruction and verify that timing comes from SQLite,
    // rather than retaining the already materialized command row.
    db.execute("UPDATE root_display_cache_owner SET projector_version=0 WHERE id=1",[]).unwrap();
    let (_,cold_rows,_,_)=read(addr,query(&owner.id,"latest",20,None,None)).await;
    let cold=cold_rows.iter().find(|row|row["row"]["payload"]["result"]["batch"]==true).unwrap();
    assert_eq!(cold["row"]["payload"]["result"]["commands"],*commands);
    server.close().await.unwrap();
}
