//! Incremental Root history reader. The producer's durable cursor, never
//! timestamp/array position, owns ordering. One complete record is admitted
//! at a time; a page boundary is not a single JSON response.
use super::root_endpoint_client::{ByteStream, RootEndpointClient};
use crate::dependencies::{error_contract::{HhError, WireHhError}, json_wire::WireValue as W};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use futures_util::StreamExt;
use tokio_util::sync::CancellationToken;
type R<T> = Result<T, WireHhError>;
const FRAME_MAX: usize = 128 * 1024;
const RAW_CHUNK: usize = 48 * 1024;
fn fault(message: &str) -> WireHhError {
    HhError::new("chat_workspace", "history_stream", "protocol_error", message).into()
}
fn text<'a>(v: &'a W, key: &str) -> R<&'a str> {
    v.get(key).and_then(W::as_str).ok_or_else(|| fault("Missing history string field"))
}
fn cursor(v: &W, key: &str) -> R<u64> {
    let s = text(v, key)?;
    let n = s.parse::<u64>().map_err(|_| fault("Invalid Root history cursor"))?;
    if n.to_string() != s { return Err(fault("Noncanonical Root history cursor")); }
    Ok(n)
}
fn size(v: &W, key: &str) -> R<usize> {
    v.get(key).and_then(W::as_number).and_then(|n| n.safe_u64())
        .and_then(|n| usize::try_from(n).ok()).ok_or_else(|| fault("Invalid history chunk size"))
}
/// SSE parser consumes one blank-line-terminated data event at a time. It
/// never collects a page or trusts partial EOF as a valid event.
struct Frames {
    body: ByteStream,
    pending: Bytes,
    line: Vec<u8>,
    data: Vec<u8>,
}
impl Frames {
    fn new(body: ByteStream) -> Self {
        Self { body, pending: Bytes::new(), line: vec![], data: vec![] }
    }
    async fn next(&mut self) -> R<Option<W>> {
        loop {
            if self.pending.is_empty() {
                match self.body.next().await.transpose()? {
                    Some(bytes) => self.pending = bytes,
                    None if self.line.is_empty() && self.data.is_empty() => return Ok(None),
                    None => return Err(fault("History stream ended mid-frame")),
                }
            }
            let newline = self.pending.iter().position(|b| *b == b'\n');
            let count = newline.unwrap_or(self.pending.len());
            if self.line.len().saturating_add(count) > FRAME_MAX { return Err(fault("History SSE line exceeds frame budget")); }
            self.line.extend_from_slice(&self.pending.split_to(count));
            if newline.is_none() { continue; }
            let _ = self.pending.split_to(1);
            let line = std::mem::take(&mut self.line);
            let line = line.strip_suffix(b"\r").unwrap_or(&line);
            if line.is_empty() {
                if self.data.is_empty() { continue; }
                let data = std::mem::take(&mut self.data);
                let data = std::str::from_utf8(&data).map_err(|_| fault("Invalid history SSE UTF-8"))?;
                return W::parse_js(data).map(Some).map_err(|_| fault("Malformed history SSE JSON"));
            } else if let Some(data) = line.strip_prefix(b"data:") {
                let data = data.strip_prefix(b" ").unwrap_or(data);
                if self.data.len().saturating_add(data.len()+1) > FRAME_MAX { return Err(fault("History SSE frame exceeds budget")); }
                if !self.data.is_empty() { self.data.push(b'\n'); }
                self.data.extend_from_slice(data);
            } else if !line.starts_with(b":") && !line.starts_with(b"event:") && !line.starts_with(b"id:") {
                return Err(fault("Unexpected history SSE field"));
            }
        }
    }
}
struct Record {
    position: u64,
    total: usize,
    bytes: Vec<u8>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Range {
    pub selector: &'static str,
    pub start: Option<String>,
    pub snapshot: Option<u64>,
    pub revision: Option<String>,
    pub count: usize,
}
impl Range {
    pub fn latest(count: usize) -> Self {
        Self { selector: "latest", start: None, snapshot: None, revision: None, count }
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bounds {
    pub snapshot: u64,
    pub revision: String,
    pub first: Option<u64>,
    pub last: Option<u64>,
    pub first_id: Option<String>,
    pub last_id: Option<String>,
    pub older: bool,
    pub newer: bool,
}
impl Bounds {
    pub fn parse(frame: &W) -> R<Self> {
        fn optional(frame: &W, name: &str) -> R<Option<u64>> {
            match frame.get(name) {
                Some(W::Null) => Ok(None),
                Some(_) => cursor(frame, name).map(Some),
                None => Err(fault("Missing history boundary")),
            }
        }
        fn optional_id(frame: &W, name: &str) -> R<Option<String>> {
            match frame.get(name) {
                Some(W::Null) => Ok(None),
                Some(v) => v.as_str().filter(|s|!s.is_empty()).map(|s|Some(s.to_owned()))
                    .ok_or_else(||fault("Invalid history row ID")),
                None => Err(fault("Missing history row ID")),
            }
        }
        let bounds = Self {
            snapshot: cursor(frame, "snapshotPosition")?,
            revision: text(frame,"snapshotRevision")?.to_owned(),
            first: optional(frame, "firstPosition")?,
            last: optional(frame, "lastPosition")?,
            first_id: optional_id(frame,"firstRowId")?,
            last_id: optional_id(frame,"lastRowId")?,
            older: frame.get("hasOlder").and_then(W::as_bool).ok_or_else(|| fault("Missing history older flag"))?,
            newer: frame.get("hasNewer").and_then(W::as_bool).ok_or_else(|| fault("Missing history newer flag"))?,
        };
        if bounds.revision.is_empty() || bounds.first.is_some() != bounds.last.is_some() ||
            bounds.first.is_some()!=bounds.first_id.is_some() || bounds.last.is_some()!=bounds.last_id.is_some() ||
            bounds.first.zip(bounds.last).is_some_and(|(f,l)| f > l) {
            return Err(fault("Invalid history boundaries"));
        }
        Ok(bounds)
    }
    pub fn value(&self) -> W {
        serde_json::json!({"snapshotPosition":self.snapshot.to_string(),"snapshotRevision":self.revision,
            "firstPosition":self.first.map(|n|n.to_string()), "lastPosition":self.last.map(|n|n.to_string()),
            "firstRowId":self.first_id,"lastRowId":self.last_id,
            "hasOlder":self.older,"hasNewer":self.newer}).into()
    }
}
pub struct HistoryReader<'a> {
    root: &'a RootEndpointClient,
    conversation: &'a str,
    cancel: CancellationToken,
    snapshot: Option<u64>,
    range: Range,
    bounds: Option<Bounds>,
    after: Option<u64>,
    last_id: Option<String>,
    ids: std::collections::HashSet<String>,
    count: usize,
    page: Option<Frames>,
    done: bool,
    record: Option<Record>,
}
impl<'a> HistoryReader<'a> {
    pub fn new(root: &'a RootEndpointClient, conversation: &'a str, cancel: CancellationToken, range: Range) -> Self {
        Self { root, conversation, cancel, snapshot: range.snapshot, range, bounds: None, after: None,
            last_id:None,ids:Default::default(),count: 0, page: None, done: false, record: None }
    }
    pub fn bounds(&self) -> R<&Bounds> {
        if !self.done { return Err(fault("History range incomplete")); }
        self.bounds.as_ref().ok_or_else(|| fault("Missing history bounds"))
    }
    fn identity(&self, frame: &W) -> R<()> {
        if text(frame, "conversationId")? != self.conversation ||
            Some(cursor(frame, "snapshotPosition")?) != self.snapshot ||
            self.bounds.as_ref().is_none_or(|b| text(frame,"snapshotRevision").ok()!=Some(b.revision.as_str())) {
            return Err(fault("History stream identity or snapshot changed"));
        }
        Ok(())
    }
    async fn open_page(&mut self) -> R<()> {
        let mut request = serde_json::json!({"conversationId":self.conversation,"selector":self.range.selector,"rowCount":self.range.count});
        if let Some(start) = &self.range.start { request["startRow"] = serde_json::json!(start); }
        if let Some(snapshot) = self.snapshot { request["snapshotPosition"] = serde_json::json!(snapshot.to_string()); }
        if let Some(revision)=&self.range.revision {request["snapshotRevision"]=serde_json::json!(revision);}
        let body = self.root.history_rows(request.into(), &self.cancel).await?;
        let mut page = Frames::new(body);
        let frame = page.next().await?.ok_or_else(|| fault("Missing history_begin"))?;
        if text(&frame, "kind")? == "history_error" {
            return Err(WireHhError::from_http_json(frame.get("error").cloned().ok_or_else(|| fault("Missing history error"))?).unwrap_or_else(|_| fault("Invalid history error")));
        }
        if text(&frame, "kind")? != "history_begin" || text(&frame, "conversationId")? != self.conversation ||
            text(&frame, "selector")? != self.range.selector {
            return Err(fault("Invalid history_begin"));
        }
        let bounds = Bounds::parse(&frame)?;
        let snapshot = bounds.snapshot;
        if self.snapshot.is_some_and(|s| s != snapshot) { return Err(fault("History snapshot changed")); }
        if self.range.revision.as_ref().is_some_and(|r|r!=&bounds.revision) {return Err(fault("History snapshot revision changed"));}
        if self.range.selector=="start" && bounds.first_id.as_ref()!=self.range.start.as_ref() {
            return Err(fault("History inclusive start row mismatch"));
        }
        self.snapshot = Some(snapshot);
        self.bounds = Some(bounds);
        self.page = Some(page);
        Ok(())
    }
    /// Returns a complete event+fragment record; caller projects it before
    /// asking for another, providing backpressure all the way to Root.
    pub async fn next_record(&mut self) -> R<Option<W>> {
        loop {
            if self.done { return Ok(None); }
            if self.cancel.is_cancelled() { return Err(fault("History consumer cancelled")); }
            if self.page.is_none() { self.open_page().await?; }
            let frame = self.page.as_mut().unwrap().next().await?.ok_or_else(|| fault("History page ended without completion"))?;
            self.identity(&frame)?;
            match text(&frame, "kind")? {
                "history_chunk" => {
                    let position = cursor(&frame, "rowPosition")?;
                    let offset = size(&frame, "offset")?;
                    let total = size(&frame, "totalBytes")?;
                    let bounds = self.bounds.as_ref().unwrap();
                    if self.after.is_some_and(|p|position<=p) || bounds.first.is_none_or(|f| position < f) ||
                        bounds.last.is_none_or(|l| position > l) ||
                        (self.count == 0 && bounds.first != Some(position)) ||
                        self.count >= self.range.count || total == 0 {
                        return Err(fault("History record is outside its ordered cursor"));
                    }
                    let bytes = STANDARD.decode(text(&frame, "bytesBase64")?).map_err(|_| fault("Invalid history chunk Base64"))?;
                    if bytes.is_empty() || bytes.len() > RAW_CHUNK || offset.checked_add(bytes.len()).is_none_or(|n| n > total) {
                        return Err(fault("Invalid history chunk bounds"));
                    }
                    let record = self.record.get_or_insert_with(|| Record { position, total, bytes: vec![] });
                    if record.position != position || record.total != total || record.bytes.len() != offset {
                        return Err(fault("History chunk gap or changed record identity"));
                    }
                    record.bytes.extend_from_slice(&bytes);
                    if record.bytes.len() == total {
                        let record = self.record.take().unwrap();
                        let data = std::str::from_utf8(&record.bytes).map_err(|_| fault("Invalid history record UTF-8"))?;
                        let pair = W::parse_js(data).map_err(|_| fault("Invalid history record JSON"))?;
                        let id=text(&pair,"rowId")?;
                        let row=pair.get("row").ok_or_else(||fault("Missing normalized history row"))?;
                        if id.is_empty() || cursor(&pair,"ordinal")?!=position ||
                            text(row,"id")?!=id || text(row,"type")?.is_empty() ||
                            (self.count==0 && bounds.first_id.as_deref()!=Some(id)) ||
                            (matches!(self.range.selector,"before"|"after") && self.range.start.as_deref()==Some(id)) ||
                            !self.ids.insert(id.to_owned()) {
                            return Err(fault("Normalized history row identity mismatch"));
                        }
                        self.last_id=Some(id.to_owned());
                        self.after = Some(position);
                        self.count += 1;
                        return Ok(Some(pair));
                    }
                }
                "history_end" => {
                    let bounds = self.bounds.as_ref().unwrap();
                    if self.record.is_some() || text(&frame,"selector")? != self.range.selector ||
                        &Bounds::parse(&frame)? != bounds || size(&frame,"rowCount")? != self.count ||
                        bounds.last != self.after || bounds.last_id!=self.last_id {
                        return Err(fault("History completion does not match applied records"));
                    }
                    if self.page.as_mut().unwrap().next().await?.is_some() { return Err(fault("Unexpected data after history_end")); }
                    self.page = None;
                    self.done = true;
                }
                "history_error" => {
                    let value = frame.get("error").cloned().ok_or_else(|| fault("Missing history error"))?;
                    return Err(WireHhError::from_http_json(value).unwrap_or_else(|_| fault("Invalid history error")));
                }
                _ => return Err(fault("Unexpected history frame")),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn frames(parts: &[&str])->Frames {
        Frames::new(Box::pin(futures_util::stream::iter(parts.iter().map(|s|Ok(Bytes::copy_from_slice(s.as_bytes()))).collect::<Vec<_>>())))
    }
    #[tokio::test]
    async fn sse_split_boundaries_and_truncated_eof() {
        let mut stream=frames(&[": hi\r\n","data: {\"kind\":\"history_", "begin\"}\r\n\r","\ndata: {\"kind\":\"history_end\"}\n\n"]);
        assert_eq!(stream.next().await.unwrap().unwrap().get("kind").and_then(W::as_str),Some("history_begin"));
        assert_eq!(stream.next().await.unwrap().unwrap().get("kind").and_then(W::as_str),Some("history_end"));
        assert!(stream.next().await.unwrap().is_none());
        assert!(frames(&["data: {}\n"]).next().await.is_err());
    }
}
