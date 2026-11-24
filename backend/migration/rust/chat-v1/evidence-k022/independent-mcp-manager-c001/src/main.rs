use hh_chat_backend::{backend::{mcp_manager::{McpManager,McpPeer,McpEvent},tool_dispatch_policy::LocalToolRoute},dependencies::error_contract::HhError};
use futures_util::future::BoxFuture;
use serde_json::{Value,json};
use std::{fs,path::{Path,PathBuf},sync::{Arc,Mutex},collections::VecDeque};
type R<T>=Result<T,HhError>;
type Trace=Arc<Mutex<Vec<Value>>>;
fn record(t:&Trace,v:Value){t.lock().unwrap().push(v);}
fn tree(path:&Path)->Value{
 let mut names:Vec<_>=fs::read_dir(path).unwrap().map(|e|e.unwrap().file_name().into_string().unwrap()).collect();names.sort();
 json!(names.into_iter().map(|name|{let p=path.join(&name);if p.is_dir(){json!({"name":name,"directory":tree(&p)})}else{json!({"name":name,"bytes":fs::read(&p).unwrap()})}}).collect::<Vec<_>>())
}
fn outcome(r:R<Value>)->Value{match r{Ok(v)=>json!({"value":v}),Err(e)=>json!({"error":e})}}
fn error(v:&Value)->HhError{HhError::from_wire(v.clone()).unwrap()}
struct Peer{path:PathBuf,trace:Trace,replies:Mutex<VecDeque<Value>>,close_replies:Mutex<VecDeque<Value>>}
impl McpPeer for Peer{
 fn request<'a>(&'a self,method:&'a str,fields:Value)->BoxFuture<'a,R<Value>>{Box::pin(async move{
 record(&self.trace,json!({"kind":"request","method":method,"fields":fields}));
 let r=self.replies.lock().unwrap().pop_front().unwrap_or_else(||json!({"value":{"connected":method=="connect"}}));
 if r["replaceWithDirectory"]==true{fs::remove_file(&self.path).unwrap();fs::create_dir(&self.path).unwrap();}
 if let Some(e)=r.get("error"){Err(error(e))}else{Ok(r["value"].clone())}
 })}
 fn close(&self)->BoxFuture<'_,R<()>>{Box::pin(async move{
 record(&self.trace,json!({"kind":"close"}));
 let r=self.close_replies.lock().unwrap().pop_front();
 if let Some(e)=r.as_ref().and_then(|r|r.get("error")){Err(error(e))}else{Ok(())}
 })}
 fn check_ready(&self)->R<()>{Ok(())}
 fn route(&self)->LocalToolRoute{LocalToolRoute{endpoint:"fixture".into(),address:"commands".into()}}
}
async fn run(c:&Value)->Value{
 let id=c["id"].as_str().unwrap();let root=PathBuf::from("fixtures").join(id);let path=root.join("mcp.toml");
 if root.exists(){fs::remove_dir_all(&root).unwrap();}fs::create_dir_all(&root).unwrap();
 if let Some(s)=c["initial"].as_str(){fs::write(&path,s).unwrap();}
 let before=tree(&root);
 let trace=Arc::new(Mutex::new(Vec::new()));
 let peer=Arc::new(Peer{path:path.clone(),trace:trace.clone(),replies:Mutex::new(c["replies"].as_array().cloned().unwrap_or_default().into()),close_replies:Mutex::new(c["closeReplies"].as_array().cloned().unwrap_or_default().into())});
 let catalog_trace=trace.clone();let err_trace=trace.clone();let start_trace=trace.clone();let publish_error=c.get("publishError").cloned();
 let event=Arc::new(Mutex::new(None::<McpEvent>));let event_store=event.clone();
 let manager=McpManager::open(path,Arc::new(move |value|{
 record(&catalog_trace,json!({"kind":"catalog","value":value}));if let Some(e)=&publish_error{Err(error(e))}else{Ok(())}
 }),Arc::new(move |error|record(&err_trace,json!({"kind":"error","error":error}))),move |on_event,_|async move{
 record(&start_trace,json!({"kind":"start"}));*event_store.lock().unwrap()=Some(on_event);Ok(peer as Arc<dyn McpPeer>)
 }).await;
 let mut steps=Vec::new();
 let opened=match &manager{Ok(m)=>{let r=m.route();json!({"value":{"endpoint":r.endpoint,"address":r.address}})},Err(e)=>json!({"error":e})};
 if let Ok(m)=manager{for step in c["steps"].as_array().unwrap(){
 let r=match step["op"].as_str().unwrap(){
 "list"=>m.list().await,"create"=>m.create(&step["server"]).await,"connect"=>m.connect(step["id"].as_str().unwrap(),step["selected"].as_bool().unwrap()).await,
 "restore"=>m.restore().await.map(|_|Value::Null),"close"=>m.close().await.map(|_|Value::Null),"event"=>{let callback=event.lock().unwrap().as_ref().unwrap().clone();callback(step["event"].clone());Ok(Value::Null)},_=>unreachable!()};
 steps.push(json!({"op":step["op"],"outcome":outcome(r),"disk":tree(&root),"traceLength":trace.lock().unwrap().len()}));
 }}
 let trace=trace.lock().unwrap().clone();
 json!({"id":id,"opened":opened,"before":before,"steps":steps,"trace":trace,"after":tree(&root)})
}
#[tokio::main]
async fn main(){let cases:Vec<Value>=serde_json::from_str(&fs::read_to_string("cases.json").unwrap()).unwrap();for c in cases{println!("{}",run(&c).await);}}

