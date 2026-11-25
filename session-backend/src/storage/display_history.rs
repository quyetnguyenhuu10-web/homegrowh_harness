//! Root owns the durable normalized display cache. The pure reducer consumes
//! one raw event at a time; prior rows/tools and retractions live in SQLite.
//! A bounded transaction commits changes and the exact source checkpoint.
use crate::{event_store::ConversationEventStore, HHError};
use futures_util::future::BoxFuture;
use hh_root_display_projection::{
    dependencies::{
        error_contract::WireHhError,
        json_wire::{WireText, WireValue as W},
        tool_status_parser::ToolStatusParser,
    },
    display_projection::{reference, DisplayAccess, DisplayProjection, DisplayResult, DisplayTerminalChange, ToolIdentity},
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, MutexGuard};

const OP: &str = "display_history";
const PROJECTOR_VERSION: i64 = 4;
const BATCH: usize = 64;
const EVENT_COLUMNS: &str = "row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json,error_json,command_id,state,result_json,protocol_version,exit_code";

fn error(kind: &str, message: &str) -> HHError { HHError::new("database", OP, kind, message) }
fn sql(cause: rusqlite::Error) -> HHError {
    let mut e = error("system_error", &cause.to_string());
    if let rusqlite::Error::SqliteFailure(code,_) = cause {
        e.data.push(crate::JsonValue::Object(std::collections::BTreeMap::from([
            ("api".into(),crate::JsonValue::String("sqlite3".into())),
            ("code".into(),crate::JsonValue::integer(i64::from(code.extended_code))),
        ])));
    }
    e
}
fn from_wire(e: WireHhError) -> HHError {
    let v = serde_json::to_value(&e);
    v.ok().as_ref().and_then(crate::native_session::hh_error_from_value)
        .unwrap_or_else(|| {
            let mut out = error("protocol_error","Display projection returned an unrepresentable error");
            if let Ok(raw)=serde_json::to_string(&e) { out.data.push(crate::JsonValue::String(raw)); }
            out
        })
}
fn wire_error(e: HHError) -> WireHhError {
    // HHError::to_json is already a validated six-field envelope.
    WireHhError::from_http_json(W::parse_js(&e.to_json()).expect("HHError JSON")).expect("HHError envelope")
}
fn parse(s: &str) -> Result<W, HHError> {
    W::parse_js(s).map_err(|e| error("protocol_error",&format!("Invalid persisted display JSON: {e}")))
}
fn text<'a>(v: &'a W,k:&str) -> Result<&'a str,HHError> {
    v.get(k).and_then(W::as_str).filter(|s|!s.is_empty())
        .ok_or_else(||error("protocol_error",&format!("Invalid display identity {k}")))
}
fn optional_text<'a>(v:&'a W,k:&str)->Option<&'a str> { v.get(k).and_then(W::as_str) }
fn number(v:&W)->Option<i64> {
    v.as_number()?.safe_u64().and_then(|n|i64::try_from(n).ok())
}
fn obj(fields:impl IntoIterator<Item=(&'static str,W)>)->W {
    W::Object(fields.into_iter().map(|(k,v)|(k.into(),v)).collect())
}
fn st(s:impl Into<WireText>)->W { W::String(s.into()) }
fn now_ms()->u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis().min(9_007_199_254_740_991) as u64 }

#[derive(Clone)]
struct CacheAccess { db:Arc<Mutex<Connection>> }
impl CacheAccess {
    fn db(&self)->Result<MutexGuard<'_,Connection>,HHError> { self.db.lock().map_err(|_|error("state_error","Display cache connection poisoned")) }
    fn read_row(&self,id:&str)->Result<Option<W>,HHError> {
        let db=self.db()?;
        let raw:Option<String>=db.query_row("SELECT row_json FROM display_cache_rows WHERE row_id=?1",[id],|r|r.get(0)).optional().map_err(sql)?;
        raw.map(|s|parse(&s)).transpose()
    }
    fn read_tool(&self,id:ToolIdentity)->Result<Option<W>,HHError> {
        const COLUMNS:&str="t.row_id,t.run_id,t.turn_id,t.call_id,t.snapshot_position,t.name,t.arguments_json,t.result_json,t.terminal_id,t.command_id";
        let db=self.db()?;
        let read=|r:&rusqlite::Row<'_>|->rusqlite::Result<(String,String,String,String,i64,String,String,Option<String>,Option<String>,Option<i64>)>{
            Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?,r.get(8)?,r.get(9)?))
        };
        let mut raw=if let (Some(run),Some(call))=(id.run_id.as_ref().and_then(WireText::as_str),id.call_id.as_ref().and_then(WireText::as_str)) {
            if let Some(turn)=id.turn_id.as_ref().and_then(WireText::as_str) {
                db.query_row(&format!("SELECT {COLUMNS} FROM display_cache_tools t WHERE t.run_id=?1 AND t.call_id=?2 AND t.turn_id=?3 ORDER BY t.snapshot_position DESC LIMIT 1"),params![run,call,turn],read).optional().map_err(sql)?
            } else {
                db.query_row(&format!("SELECT {COLUMNS} FROM display_cache_tools t WHERE t.run_id=?1 AND t.call_id=?2 ORDER BY t.snapshot_position DESC LIMIT 1"),params![run,call],read).optional().map_err(sql)?
            }
        } else {None};
        if raw.is_none() {
            if let (Some(terminal),Some(command))=(id.terminal_id.as_ref().and_then(WireText::as_str),id.command_id) {
                let command=i64::try_from(command).map_err(|_|error("validation_error","Invalid terminal command identity"))?;
                raw=db.query_row(&format!("SELECT {COLUMNS} FROM display_cache_tools t WHERE t.terminal_id=?1 AND t.command_id=?2 ORDER BY t.snapshot_position DESC LIMIT 1"),params![terminal,command],read).optional().map_err(sql)?;
                if raw.is_none() {
                    raw=db.query_row(&format!("SELECT {COLUMNS} FROM display_cache_tools t JOIN display_cache_terminal_commands c ON c.row_id=t.row_id WHERE c.terminal_id=?1 AND c.command_id=?2 LIMIT 1"),params![terminal,command],read).optional().map_err(sql)?;
                }
            }
        }
        let Some((row,run,turn,call,position,name,args,result,terminal,command))=raw else {return Ok(None)};
        if position<=0 {return Err(error("state_error","Invalid cached tool snapshot position"))}
        let mut tool=obj([("id",st(row)),("run_id",st(run)),("turn_id",st(turn)),("call_id",st(call)),("snapshot_position",st(position.to_string())),("name",st(name)),("arguments",parse(&args)?)]);
        if let W::Object(ref mut map)=tool {
            if let Some(result)=result {map.insert("result".into(),parse(&result)?);}
            if let Some(terminal)=terminal {
                map.insert("terminal_id".into(),st(terminal));
                let command=command.filter(|n|*n>0 && *n<=9_007_199_254_740_991).ok_or_else(||error("state_error","Invalid cached tool command"))?;
                map.insert("command_id".into(),json!(command).into());
            }
        }
        Ok(Some(tool))
    }
}
impl DisplayAccess for CacheAccess {
    fn row(&self,id:WireText)->BoxFuture<'_,DisplayResult<Option<W>>> {
        Box::pin(async move { self.read_row(id.as_str().ok_or_else(||wire_error(error("protocol_error","Invalid display row identity")))?).map_err(wire_error) })
    }
    fn tool(&self,id:ToolIdentity)->BoxFuture<'_,DisplayResult<Option<W>>> {
        Box::pin(async move {self.read_tool(id).map_err(wire_error)})
    }
    fn terminal(&self,id:WireText,command:u64)->BoxFuture<'_,DisplayResult<W>> {
        Box::pin(async move {
            let db=self.db().map_err(wire_error)?;
            let id=id.as_str().ok_or_else(||wire_error(error("protocol_error","Invalid terminal ID")))?;
            ConversationEventStore::read_terminal_stream_in(&db,id,command).map(Into::into).map_err(wire_error)
        })
    }
}

#[derive(Clone,Debug,PartialEq,Eq)]
pub(crate) struct DisplaySnapshot { pub position:i64, pub revision:String }
#[derive(Debug)]
struct Version { source:i64,cached:Option<i64>,position:i64,epoch:i64,cached_epoch:Option<i64>,terminal:i64,cached_terminal:i64,projector:i64,generation:i64,high:i64 }
impl Version {
    fn read(db:&Connection)->Result<Self,HHError> {
        db.query_row("SELECT source_revision,cached_revision,cached_position,mutation_epoch,cached_mutation_epoch,terminal_revision,cached_terminal_revision,projector_version,generation,(SELECT COALESCE(MAX(row_position),0) FROM events) FROM display_cache_version CROSS JOIN root_display_cache_owner WHERE display_cache_version.id=1 AND root_display_cache_owner.id=1",[],|r|Ok(Self {
            source:r.get(0)?,cached:r.get(1)?,position:r.get(2)?,epoch:r.get(3)?,cached_epoch:r.get(4)?,terminal:r.get(5)?,cached_terminal:r.get(6)?,projector:r.get(7)?,generation:r.get(8)?,high:r.get(9)?
        })).map_err(sql)
    }
    fn snapshot(&self)->Result<DisplaySnapshot,HHError> {
        let cached=self.cached.filter(|_|self.projector==PROJECTOR_VERSION && self.cached_epoch==Some(self.epoch) && self.position<=self.high && self.cached_terminal<=self.terminal)
            .ok_or_else(||error("invalid_cursor","Display cache snapshot is unavailable or invalidated"))?;
        Ok(DisplaySnapshot {position:self.position,revision:format!("{cached}:{}:{}:{}",self.epoch,self.cached_terminal,self.generation)})
    }
    fn complete(&self)->bool {
        self.projector==PROJECTOR_VERSION && self.cached==Some(self.source) && self.cached_epoch==Some(self.epoch) && self.position==self.high && self.cached_terminal==self.terminal
    }
}
fn checked_snapshot(db:&Connection,expected:&DisplaySnapshot)->Result<(),HHError> {
    if Version::read(db)?.snapshot()? != *expected {
        return Err(error("invalid_cursor","Display history snapshot changed"));
    }
    Ok(())
}

fn terminal_batch(db:&Connection,id:&str,tool:&W)->Result<(),HHError> {
    db.execute("DELETE FROM display_cache_terminal_commands WHERE row_id=?1",[id]).map_err(sql)?;
    if !matches!(optional_text(tool,"name"),Some("TerminalWrite"|"TerminalRun")) {return Ok(())}
    let Some(value)=tool.get("result").and_then(|r|r.get("value")).filter(|v|v.get("batch").and_then(W::as_bool)==Some(true)) else {return Ok(())};
    let commands=value.get("commands").and_then(W::as_array).ok_or_else(||error("protocol_error","Invalid terminal batch command list"))?;
    let mut seen=std::collections::HashSet::new();
    for entry in commands {
        if entry.as_object().is_none(){return Err(error("protocol_error","Malformed terminal batch command"))}
        if optional_text(entry,"status")==Some("failed"){continue}
        let terminal=optional_text(entry,"terminalId").or_else(||optional_text(entry,"terminal_id")).or_else(||optional_text(value,"terminalId")).filter(|s|s.starts_with("term-")).ok_or_else(||error("protocol_error","Invalid terminal batch identity"))?;
        let command=entry.get("commandId").filter(|v|!v.is_null()).or_else(||entry.get("command_id").filter(|v|!v.is_null())).map(number).unwrap_or(Some(1)).filter(|n|*n>0).ok_or_else(||error("protocol_error","Invalid terminal batch command identity"))?;
        if !seen.insert((terminal,command)){return Err(error("protocol_error","Duplicated terminal batch command identity"))}
        db.execute("INSERT INTO display_cache_terminal_commands(terminal_id,command_id,row_id) VALUES(?1,?2,?3)",params![terminal,command,id]).map_err(sql)?;
    }
    Ok(())
}
fn apply_changes(db:&Connection,reducer:&DisplayProjection)->Result<(),HHError> {
    for run in reducer.retracted_runs() {
        let run=run.as_str().ok_or_else(||error("protocol_error","Invalid retracted Send identity"))?;
        if db.execute("INSERT OR IGNORE INTO root_display_retracted_runs(run_id) VALUES(?1)",[run]).map_err(sql)? > 0 {
            db.execute("DELETE FROM display_cache_rows WHERE (json_extract(row_json,'$.sendId')=?1 OR json_extract(row_json,'$.inputId')=?1) AND json_extract(row_json,'$.type')<>'error'",[run]).map_err(sql)?;
        }
    }
    let changes=reducer.changes();
    let rows=changes.get("rows").and_then(W::as_array).ok_or_else(||error("protocol_error","Missing display row updates"))?;
    for change in rows {
        let id=text(change,"id")?;
        let row=change.get("row").ok_or_else(||error("protocol_error","Missing display row"))?;
        if text(row,"id")?!=id {return Err(error("protocol_error","Display row identity mismatch"))}
        let run=optional_text(row,"sendId").or_else(||optional_text(row,"inputId"));
        if optional_text(row,"type")!=Some("error") {
            if let Some(run)=run {
                let retracted:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM root_display_retracted_runs WHERE run_id=?1)",[run],|r|r.get(0)).map_err(sql)?;
                if retracted {continue}
            }
        }
        db.execute("INSERT INTO display_cache_rows(ordinal,row_id,row_json) VALUES((SELECT COALESCE(MAX(ordinal),0)+1 FROM display_cache_rows),?1,?2) ON CONFLICT(row_id) DO UPDATE SET row_json=excluded.row_json",params![id,row.to_json()]).map_err(sql)?;
    }
    for tool in changes.get("tools").and_then(W::as_array).ok_or_else(||error("protocol_error","Missing display tool updates"))? {
        let id=text(tool,"id")?;
        let run=text(tool,"run_id")?;
        let turn=text(tool,"turn_id")?;
        let call=text(tool,"call_id")?;
        let pos=text(tool,"snapshot_position")?.parse::<i64>().ok().filter(|n|*n>0).ok_or_else(||error("protocol_error","Invalid tool snapshot position"))?;
        let name=text(tool,"name")?;
        let args=tool.get("arguments").filter(|v|v.as_object().is_some()).ok_or_else(||error("protocol_error","Invalid tool arguments"))?.to_json();
        let result=tool.get("result").map(W::to_json);
        let terminal=optional_text(tool,"terminal_id");
        let command=tool.get("command_id").and_then(number);
        db.execute("INSERT INTO display_cache_tools(row_id,run_id,turn_id,call_id,snapshot_position,name,arguments_json,result_json,terminal_id,command_id) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(row_id) DO UPDATE SET result_json=excluded.result_json,terminal_id=excluded.terminal_id,command_id=excluded.command_id",params![id,run,turn,call,pos,name,args,result,terminal,command]).map_err(sql)?;
        terminal_batch(db,id,tool)?;
    }
    Ok(())
}

fn next_event(db:&Connection,after:i64,high:i64)->Result<Option<(i64,W)>,HHError> {
    let mut q=db.prepare(&format!("SELECT {EVENT_COLUMNS} FROM events WHERE row_position>?1 AND row_position<=?2 ORDER BY row_position LIMIT 1")).map_err(sql)?;
    let mut rows=q.query(params![after,high]).map_err(sql)?;
    let Some(row)=rows.next().map_err(sql)? else {return Ok(None)};
    let pos:i64=row.get(0).map_err(sql)?;
    let mut event=ConversationEventStore::decode_runtime_row(row)?;
    crate::history::http_integers(&mut event);
    // Always use the durable cursor, including positions above JS Number range.
    event["row_position"]=json!(pos.to_string());
    Ok(Some((pos,event.into())))
}

/// Called only on Root's blocking worker, never from the Tokio async executor.
/// Every transaction handles at most BATCH source records and terminal changes;
/// no display payload is held between events or across downstream SSE waits.
pub(crate) fn synchronize(store:&ConversationEventStore,owner:&str,cancelled:impl Fn()->bool)->Result<DisplaySnapshot,HHError> {
    let access=Arc::new(CacheAccess{db:Arc::new(Mutex::new(store.writer()?))});
    let parser=Arc::new(ToolStatusParser::canonical().map_err(from_wire)?);
    let runtime=tokio::runtime::Handle::current();
    loop {
        if cancelled(){return Err(error("cancelled","Display history consumer disconnected"))}
        access.db()?.execute_batch("BEGIN IMMEDIATE").map_err(sql)?;
        let batch=(||{
            let mut v=Version::read(&*access.db()?)?;
            if v.complete(){return Ok(Some(v.snapshot()?))}
            if v.projector!=PROJECTOR_VERSION || v.cached_epoch!=Some(v.epoch) || v.position>v.high {
                let db=access.db()?;
                db.execute_batch("DELETE FROM display_cache_terminal_commands; DELETE FROM display_cache_tools; DELETE FROM display_cache_rows; DELETE FROM root_display_retracted_runs;").map_err(sql)?;
                db.execute("UPDATE root_display_cache_owner SET projector_version=?1,generation=generation+1 WHERE id=1",[PROJECTOR_VERSION]).map_err(sql)?;
                db.execute("UPDATE display_cache_version SET cached_revision=NULL,cached_position=0,cached_mutation_epoch=mutation_epoch,cached_terminal_revision=0 WHERE id=1",[]).map_err(sql)?;
                v=Version::read(&db)?;
            }
            {
                let db=access.db()?;
                db.execute_batch("CREATE INDEX IF NOT EXISTS root_display_row_run ON display_cache_rows(json_extract(row_json,'$.sendId')); CREATE INDEX IF NOT EXISTS root_display_row_input ON display_cache_rows(json_extract(row_json,'$.inputId')); CREATE INDEX IF NOT EXISTS root_display_terminal_revision ON display_terminal_changes(revision); CREATE INDEX IF NOT EXISTS root_display_tool_turn ON display_cache_tools(run_id,call_id,turn_id,snapshot_position DESC);").map_err(sql)?;
                db.execute("UPDATE display_cache_version SET cached_revision=NULL WHERE id=1",[]).map_err(sql)?;
            }
            let mut position=v.position;
            for _ in 0..BATCH {
                if cancelled(){return Err(error("cancelled","Display history consumer disconnected"))}
                let Some((pos,event))=next_event(&*access.db()?,position,v.high)? else {break};
                let mut reducer=DisplayProjection::new(owner.into(),parser.clone(),access.clone(),now_ms);
                if let Some(run)=reference(&event,"desktop_run_id").and_then(WireText::as_str) {
                    let retracted:bool=access.db()?.query_row("SELECT EXISTS(SELECT 1 FROM root_display_retracted_runs WHERE run_id=?1)",[run],|r|r.get(0)).map_err(sql)?;
                    if retracted{reducer.restore_retracted(run.into());}
                }
                runtime.block_on(reducer.event(&event)).map_err(from_wire)?;
                apply_changes(&*access.db()?,&reducer)?;
                position=pos;
            }
            let mut terminal=v.cached_terminal;
            if position==v.high {
                for _ in 0..BATCH {
                    if cancelled(){return Err(error("cancelled","Display history consumer disconnected"))}
                    let change:Option<(String,i64,i64)>=access.db()?.query_row("SELECT terminal_id,command_id,revision FROM display_terminal_changes WHERE revision>?1 AND revision<=?2 ORDER BY revision LIMIT 1",params![terminal,v.terminal],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(sql)?;
                    let Some((id,command,revision))=change else {terminal=v.terminal;break};
                    let command=u64::try_from(command).ok().filter(|n|*n>0).ok_or_else(||error("state_error","Invalid terminal change command"))?;
                    let mut reducer=DisplayProjection::new(owner.into(),parser.clone(),access.clone(),now_ms);
                    runtime.block_on(reducer.terminal(&DisplayTerminalChange{terminal_id:id.into(),command_id:command,revision:revision.to_string().into()})).map_err(from_wire)?;
                    apply_changes(&*access.db()?,&reducer)?;
                    terminal=revision;
                }
            }
            let complete=position==v.high && terminal==v.terminal;
            let db=access.db()?;
            db.execute("UPDATE display_cache_version SET cached_position=?1,cached_terminal_revision=?2,cached_revision=?3 WHERE id=1",params![position,terminal,complete.then_some(v.source)]).map_err(sql)?;
            if complete {Ok(Some(Version::read(&db)?.snapshot()?))} else {Ok(None)}
        })();
        match batch {
            Ok(snapshot)=>{
                access.db()?.execute_batch("COMMIT").map_err(sql)?;
                if let Some(snapshot)=snapshot{return Ok(snapshot)}
            }
            Err(e)=>{
                let cleanup=access.db().and_then(|db|db.execute_batch("ROLLBACK").map_err(sql));
                return Err(HHError::with_cleanup(OP,e,cleanup.err().into_iter().collect()));
            }
        }
    }
}

#[derive(Clone,Debug)]
pub(crate) enum DisplaySelector { Start(String),After(String),Before(String),Latest,Earliest }
pub(crate) struct DisplayRequest {
    pub conversation:crate::ConversationId,
    selector_name:String,selector:DisplaySelector,count:usize,snapshot:Option<DisplaySnapshot>
}
impl DisplayRequest {
    pub(crate) fn parse(value:Value)->Result<Self,HHError> {
        let invalid=||error("validation_error","Invalid display history range request");
        let fields=value.as_object().ok_or_else(invalid)?;
        if fields.keys().any(|k|!matches!(k.as_str(),"conversationId"|"selector"|"startRow"|"rowCount"|"snapshotPosition"|"snapshotRevision")) {return Err(invalid())}
        let conversation=crate::ConversationId::parse(value["conversationId"].as_str().ok_or_else(invalid)?)?;
        let selector_name=value["selector"].as_str().ok_or_else(invalid)?.to_owned();
        let anchor=fields.get("startRow").map(|v|v.as_str().filter(|s|!s.is_empty() && s.len()<=4096).map(str::to_owned).ok_or_else(invalid)).transpose()?;
        let selector=match(selector_name.as_str(),anchor){
            ("start",Some(id))=>DisplaySelector::Start(id),("before",Some(id))=>DisplaySelector::Before(id),("after",Some(id))=>DisplaySelector::After(id),
            ("latest",None)=>DisplaySelector::Latest,("earliest",None)=>DisplaySelector::Earliest,_=>return Err(invalid()),
        };
        let count=value["rowCount"].as_u64().filter(|n|(1..=1024).contains(n)).ok_or_else(invalid)? as usize;
        let decimal=|s:&str|s.parse::<i64>().ok().filter(|n|*n>=0 && n.to_string()==s);
        let snapshot=match(fields.get("snapshotPosition"),fields.get("snapshotRevision")){
            (None,None)=>None,
            (Some(pos),Some(rev))=>{
                let position=decimal(pos.as_str().ok_or_else(invalid)?).ok_or_else(invalid)?;
                let revision=rev.as_str().ok_or_else(invalid)?;
                if revision.split(':').count()!=4 || revision.split(':').any(|s|decimal(s).is_none()){return Err(invalid())}
                Some(DisplaySnapshot{position,revision:revision.to_owned()})
            }
            _=>return Err(invalid()),
        };
        Ok(Self{conversation,selector_name,selector,count,snapshot})
    }
}
#[derive(Debug)]
pub(crate) struct DisplayRange {
    pub snapshot:DisplaySnapshot,pub first:Option<i64>,pub last:Option<i64>,
    pub first_id:Option<String>,pub last_id:Option<String>,pub has_older:bool,pub has_newer:bool,pub count:usize
}
pub(crate) fn select(store:&ConversationEventStore,snapshot:DisplaySnapshot,selector:&DisplaySelector,count:usize)->Result<DisplayRange,HHError> {
    if !(1..=1024).contains(&count){return Err(error("validation_error","Invalid display row count"))}
    let mut db=store.reader()?;
    let tx=db.transaction().map_err(sql)?;
    checked_snapshot(&tx,&snapshot)?;
    let anchor=|id:&str|->Result<i64,HHError>{
        tx.query_row("SELECT ordinal FROM display_cache_rows WHERE row_id=?1",[id],|r|r.get(0)).optional().map_err(sql)?.ok_or_else(||error("invalid_cursor","Display row anchor is absent"))
    };
    let (condition,direction,anchor)=match selector {
        DisplaySelector::Start(id)=>("ordinal>=?1","ASC",anchor(id)?),
        DisplaySelector::After(id)=>("ordinal>?1","ASC",anchor(id)?),
        DisplaySelector::Before(id)=>("ordinal<?1","DESC",anchor(id)?),
        DisplaySelector::Latest=>("ordinal>?1","DESC",0),
        DisplaySelector::Earliest=>("ordinal>?1","ASC",0),
    };
    let (first,last,actual):(Option<i64>,Option<i64>,i64)=tx.query_row(&format!("SELECT MIN(ordinal),MAX(ordinal),COUNT(*) FROM (SELECT ordinal FROM display_cache_rows WHERE {condition} ORDER BY ordinal {direction} LIMIT ?2)"),params![anchor,count as i64],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;
    let id=|ordinal:Option<i64>|->Result<Option<String>,HHError>{ordinal.map(|n|tx.query_row("SELECT row_id FROM display_cache_rows WHERE ordinal=?1",[n],|r|r.get(0)).map_err(sql)).transpose()};
    let exists=|comparison:&str,pos:i64|->Result<bool,HHError>{tx.query_row(&format!("SELECT EXISTS(SELECT 1 FROM display_cache_rows WHERE ordinal {comparison} ?1)"),[pos],|r|r.get(0)).map_err(sql)};
    let (has_older,has_newer)=match(first,last){
        (Some(a),Some(b))=>(exists("<",a)?,exists(">",b)?),
        (None,None)=>match selector {DisplaySelector::Start(_)=>(exists("<",anchor)?,false),DisplaySelector::After(_)=>(exists("<=",anchor)?,false),DisplaySelector::Before(_)=>(false,exists(">=",anchor)?),_ =>(false,false)},
        _=>return Err(error("state_error","Invalid display range")),
    };
    let range=DisplayRange{snapshot,first,last,first_id:id(first)?,last_id:id(last)?,has_older,has_newer,count:usize::try_from(actual).ok().filter(|n|*n<=count).ok_or_else(||error("state_error","Invalid display range count"))?};
    tx.commit().map_err(sql)?;
    Ok(range)
}
pub(crate) fn stream(store:&ConversationEventStore,range:&DisplayRange,mut emit:impl FnMut(i64,String,String)->Result<(),HHError>)->Result<usize,HHError>{
    let mut db=store.reader()?;
    let (Some(first),Some(last))=(range.first,range.last) else {checked_snapshot(&db,&range.snapshot)?;return Ok(0)};
    let mut cursor=first;
    for i in 0..range.count {
        let (ordinal,id,row)={
            let tx=db.transaction().map_err(sql)?;
            checked_snapshot(&tx,&range.snapshot)?;
            let record:(i64,String,String)=tx.query_row("SELECT ordinal,row_id,row_json FROM display_cache_rows WHERE ordinal>=?1 AND ordinal<=?2 ORDER BY ordinal LIMIT 1",params![cursor,last],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;
            tx.commit().map_err(sql)?;
            record
        };
        if (i==0 && ordinal!=first) || ((i+1==range.count)!=(ordinal==last)) {return Err(error("invalid_cursor","Display range changed during streaming"))}
        if text(&parse(&row)?,"id")?!=id {return Err(error("state_error","Stored display row identity mismatch"))}
        emit(ordinal,id,row)?;
        if i+1<range.count {cursor=ordinal.checked_add(1).ok_or_else(||error("state_error","Display ordinal overflow"))?}
    }
    checked_snapshot(&db,&range.snapshot)?;
    Ok(range.count)
}

pub(crate) fn produce(store:ConversationEventStore,request:DisplayRequest,tx:tokio::sync::mpsc::Sender<String>,ready:tokio::sync::oneshot::Sender<Result<(),HHError>>) {
    use base64::Engine as _;
    let conversation=request.conversation.as_str();
    let prepared=(||{
        let snapshot=match request.snapshot {
            Some(snapshot)=>snapshot,
            None=>synchronize(&store,conversation,||ready.is_closed() || tx.is_closed())?,
        };
        select(&store,snapshot,&request.selector,request.count)
    })();
    let range=match prepared {
        Ok(v)=>v,
        Err(e)=>{let _=ready.send(Err(e));return}
    };
    if ready.send(Ok(())).is_err(){return}
    let emit=|v:Value|tx.blocking_send(v.to_string()).map_err(|_|error("cancelled","Display history consumer disconnected"));
    let boundary=|kind:&str|json!({
        "kind":kind,"conversationId":conversation,"selector":request.selector_name,
        "snapshotPosition":range.snapshot.position.to_string(),"snapshotRevision":range.snapshot.revision,
        "firstPosition":range.first.map(|n|n.to_string()),"lastPosition":range.last.map(|n|n.to_string()),
        "firstRowId":range.first_id,"lastRowId":range.last_id,"hasOlder":range.has_older,"hasNewer":range.has_newer
    });
    let result=(||{
        emit(boundary("history_begin"))?;
        let count=stream(&store,&range,|ordinal,id,row|{
            // Keep exact JS JSON text from the durable row; do not round or
            // replace any UTF-16 scalar represented by the pure projector.
            let record=format!("{{\"rowId\":{},\"ordinal\":\"{}\",\"row\":{}}}",serde_json::to_string(&id).expect("row id JSON"),ordinal,row);
            const CHUNK:usize=48*1024;
            let bytes=record.as_bytes();
            for (i,part) in bytes.chunks(CHUNK).enumerate(){
                emit(json!({"kind":"history_chunk","conversationId":conversation,
                    "snapshotPosition":range.snapshot.position.to_string(),"snapshotRevision":range.snapshot.revision,
                    "rowPosition":ordinal.to_string(),"offset":i*CHUNK,"totalBytes":bytes.len(),
                    "bytesBase64":base64::engine::general_purpose::STANDARD.encode(part)}))?;
            }
            Ok(())
        })?;
        let mut end=boundary("history_end");end["rowCount"]=json!(count);
        emit(end)
    })();
    if let Err(e)=result {
        if !tx.is_closed() {
            let _=emit(json!({"kind":"history_error","conversationId":conversation,
                "snapshotPosition":range.snapshot.position.to_string(),"snapshotRevision":range.snapshot.revision,
                "error":serde_json::from_str::<Value>(&e.to_json()).expect("HHError JSON")}));
        }
    }
}
