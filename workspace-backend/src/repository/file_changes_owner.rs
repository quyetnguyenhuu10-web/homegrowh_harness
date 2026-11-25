//! Chat owner of confirmed file changes. Native events are evidence, never
//! inferred from current filesystem contents. Undo remains owned by edit_file.
use super::file_undo::{self, Edit, FileSummary, Manifest};
use crate::dependencies::error_contract::HhError;
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FileChangesIdentity {
    pub conversation_id: String,
    pub send_id: String,
}
#[derive(Debug, Clone)]
pub struct FileChangesLink {
    pub repository_path: PathBuf,
    pub model_directory: PathBuf,
}
#[derive(Default)]
pub struct FileChangesOwner {
    recorders: HashMap<FileChangesIdentity, Recorder>,
    undoing: HashSet<FileChangesIdentity>,
}
fn identity(id: &FileChangesIdentity) -> Value {
    json!({"conversationId":id.conversation_id,"sendId":id.send_id})
}
fn directory(id: &FileChangesIdentity, link: &FileChangesLink) -> Result<PathBuf, HhError> {
    file_undo::send_dir(&link.model_directory, &id.send_id).map_err(|_| {
        file_undo::fault(
            "file_undo",
            "validation_error",
            "Invalid Undo Send identity",
            vec![identity(id)],
        )
    })
}
fn fs_error(op: &str, e: &(dyn std::error::Error + 'static)) -> HhError {
    HhError::from_std_error("chat_workspace", op, e)
}
fn schema(msg: &str, data: Vec<Value>) -> HhError {
    file_undo::fault("file_changes", "schema_error", msg, data)
}
fn relevant(event: &Value) -> bool {
    event["source"] == "sessions_v2"
        && matches!(
            event["type"].as_str(),
            Some(
                "tool_snapshot"
                    | "tool_batch_snapshot"
                    | "tool_call"
                    | "tool_result"
                    | "tool_batch_result"
            )
        )
}
impl FileChangesOwner {
    /// Explicit caller cleanup after a failed or abandoned Send.
    pub fn discard(&mut self, id: &FileChangesIdentity) {
        self.recorders.remove(id);
    }
    pub fn rows(&self, link: &FileChangesLink) -> Result<Vec<Value>, HhError> {
        let mut rows = vec![];
        read_rows(&link.model_directory.join("undo"), &mut rows)?;
        Ok(rows)
    }
    /// Lookup only the Sends in a bounded display range. Each Send owns its
    /// row file, so history restoration does not enumerate the undo directory.
    pub fn rows_for_sends(&self, link: &FileChangesLink, sends: &[String]) -> Result<Vec<Value>, HhError> {
        let mut rows = Vec::new();
        for send in sends {
            let dir = file_undo::send_dir(&link.model_directory, send)?;
            let bytes = match fs::read(dir.join("row.json")) {
                Ok(bytes) => bytes,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(fs_error("read_file_changes_row",&e)),
            };
            rows.push(serde_json::from_slice(&bytes).map_err(|e| fs_error("parse_file_changes_row",&e))?);
        }
        Ok(rows)
    }
    /// On the first recorder error, the caller receives the original error for
    /// reporting. A poisoned Send never publishes a partial row.
    pub fn observe(
        &mut self,
        id: &FileChangesIdentity,
        link: &FileChangesLink,
        event: &Value,
    ) -> Result<(), HhError> {
        if !relevant(event) {
            return Ok(());
        }
        let record = self
            .recorders
            .entry(id.clone())
            .or_insert_with(|| Recorder::new(link.repository_path.clone()));
        if record.failed {
            return Ok(());
        }
        if let Err(e) = record.observe(event) {
            record.failed = true;
            return Err(e);
        }
        Ok(())
    }
    pub fn finish(
        &mut self,
        id: &FileChangesIdentity,
        link: &FileChangesLink,
    ) -> Result<Option<Value>, HhError> {
        let Some(record) = self.recorders.remove(id) else {
            return Ok(None);
        };
        if record.failed {
            return Ok(None);
        }
        let repository = record.repository.clone();
        let (files, edits) = record.snapshot()?;
        if files.is_empty() {
            return Ok(None);
        }
        let dir = file_undo::send_dir(&link.model_directory, &id.send_id)?;
        let manifest = Manifest::new(
            &id.conversation_id,
            &id.send_id,
            file_undo::path_text(&repository)?,
            files,
            edits,
        );
        manifest.save(&dir)?;
        let row = manifest.row();
        // The original owner resolves the link again when publishing the row.
        let row_dir = directory(id, link)?;
        file_undo::save_json(&row_dir.join("row.json"), &row, false, false)?;
        Ok(Some(row))
    }
    pub fn undo(
        &mut self,
        id: &FileChangesIdentity,
        link: &FileChangesLink,
        executable: &Path,
        mut update: impl FnMut(Value) -> Result<(), HhError>,
    ) -> Result<Value, HhError> {
        if !self.undoing.insert(id.clone()) {
            return Err(file_undo::fault(
                "file_undo",
                "state_error",
                "Undo is already running for this Send",
                vec![identity(id)],
            ));
        }
        let result = (|| {
            let dir = directory(id, link)?;
            fs::read(dir.join("manifest.json")).map_err(|e| fs_error("read_undo", &e))?;
            file_undo::undo_file_changes(
                &dir,
                &id.conversation_id,
                &id.send_id,
                &link.repository_path,
                executable,
                |phase, row, result| {
                    file_undo::save_json(&dir.join("row.json"), &row, false, false)?;
                    let mut event = json!({"conversationId":id.conversation_id,"sendId":id.send_id,"phase":phase,"row":row});
                    if let Some(r) = result {
                        event["result"] = r;
                    }
                    update(event)
                },
            )?;
            Ok(json!({"accepted":true,"sendId":id.send_id}))
        })();
        self.undoing.remove(id);
        result
    }
}
fn read_rows(dir: &Path, rows: &mut Vec<Value>) -> Result<(), HhError> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(fs_error("read_file_changes_rows", &e)),
    };
    for entry in entries {
        let entry = entry.map_err(|e| fs_error("read_file_changes_rows", &e))?;
        let kind = entry
            .file_type()
            .map_err(|e| fs_error("read_file_changes_rows", &e))?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !kind.is_dir() || !file_undo::safe_component(name) {
            continue;
        }
        if name == "tool-send" {
            read_rows(&entry.path(), rows)?;
            continue;
        }
        let bytes = match fs::read(entry.path().join("row.json")) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(fs_error("read_file_changes_row", &e)),
        };
        rows.push(
            serde_json::from_slice(&bytes).map_err(|e| fs_error("parse_file_changes_row", &e))?,
        );
    }
    Ok(())
}

#[derive(Debug, Clone)]
enum Operation {
    Edit {
        path: String,
        old: String,
        new: String,
    },
    Write {
        path: String,
        content: String,
    },
}
impl Operation {
    fn path(&self) -> &str {
        match self {
            Self::Edit { path, .. } | Self::Write { path, .. } => path,
        }
    }
}
#[derive(Clone)]
struct Call {
    tool: &'static str,
    entries: Vec<Operation>,
}
#[derive(Clone)]
struct Target {
    id: String,
    call_id: String,
    call: Call,
}
struct Recorder {
    repository: PathBuf,
    failed: bool,
    calls: HashMap<String, Call>,
    order: HashMap<String, usize>,
    seen: HashSet<String>,
    executes: HashMap<String, Vec<Target>>,
    confirmed: BTreeMap<usize, Vec<Operation>>,
}
fn args(value: &Value) -> Option<Value> {
    let v = if let Some(s) = value.as_str() {
        serde_json::from_str(s).ok()?
    } else {
        value.clone()
    };
    v.is_object().then_some(v)
}
fn parse_call(name: &str, arguments: &Value) -> Result<Option<Call>, HhError> {
    let (tool, key) = match name {
        "edit_file" => ("edit_file", "edits"),
        "write" => ("write", "writes"),
        _ => return Ok(None),
    };
    let Some(a) = args(arguments) else {
        return Ok(None);
    };
    let Some(entries) = a[key].as_array() else {
        return Ok(None);
    };
    let mut parsed = vec![];
    for e in entries {
        let invalid = || {
            schema(
                if tool == "write" {
                    "Invalid native write arguments"
                } else {
                    "Invalid native edit_file arguments"
                },
                vec![],
            )
        };
        let path = e[if tool == "write" { "filePath" } else { "path" }]
            .as_str()
            .filter(|p| !p.is_empty())
            .ok_or_else(invalid)?;
        let str_field = |key: &str| e[key].as_str().map(str::to_owned).ok_or_else(invalid);
        parsed.push(if tool == "write" {
            Operation::Write {
                path: path.into(),
                content: str_field("content")?,
            }
        } else {
            Operation::Edit {
                path: path.into(),
                old: str_field("old_content")?,
                new: str_field("new_content")?,
            }
        });
    }
    Ok(Some(Call {
        tool,
        entries: parsed,
    }))
}
fn same(root: &Path, a: &str, b: &str) -> bool {
    file_undo::same_path(
        &file_undo::resolve(root, Path::new(a)),
        &file_undo::resolve(root, Path::new(b)),
    )
}
fn lines(s: &str) -> usize {
    if s.is_empty() {
        0
    } else {
        s.bytes().filter(|b| *b == b'\n').count() + usize::from(!s.ends_with('\n'))
    }
}
impl Recorder {
    fn new(repository: PathBuf) -> Self {
        Self {
            repository,
            failed: false,
            calls: HashMap::new(),
            order: HashMap::new(),
            seen: HashSet::new(),
            executes: HashMap::new(),
            confirmed: BTreeMap::new(),
        }
    }
    fn register(&mut self, id: String, call: Call) {
        if self.seen.contains(&id) {
            return;
        }
        let order = self.order.len();
        self.order.entry(id.clone()).or_insert(order);
        self.calls.insert(id, call);
    }
    fn observe(&mut self, event: &Value) -> Result<(), HhError> {
        let data = &event["data"];
        if !data.is_object() {
            return Ok(());
        }
        match event["type"].as_str() {
            Some("tool_snapshot" | "tool_batch_snapshot" | "tool_call") => {
                let call = &data["tool_call"];
                let Some(id) = call["id"].as_str() else {
                    return Ok(());
                };
                if self.seen.contains(id) {
                    return Ok(());
                }
                let fun = &call["function"];
                let Some(name) = fun["name"].as_str() else {
                    return Ok(());
                };
                if let Some(call) = parse_call(name, &fun["arguments"])? {
                    self.register(id.into(), call)
                }
                if name == "Execute" {
                    let Some(a) = args(&fun["arguments"]) else {
                        return Ok(());
                    };
                    let Some(calls) = a["calls"].as_array() else {
                        return Ok(());
                    };
                    let mut targets = vec![];
                    let mut ids = HashSet::new();
                    for (index, child) in calls.iter().enumerate() {
                        let Some(child_id) = child["id"].as_str().filter(|s| !s.is_empty()) else {
                            return Ok(());
                        };
                        let Some(tool) = child["tool"].as_str() else {
                            return Ok(());
                        };
                        if !ids.insert(child_id) || !child["data"].is_object() {
                            return Ok(());
                        }
                        if let Some(call) = parse_call(tool, &child["data"])? {
                            targets.push(Target {
                                id: child_id.into(),
                                call_id: format!("{id}/child/{index}"),
                                call,
                            });
                        }
                    }
                    if !targets.is_empty() {
                        for target in &targets {
                            self.register(target.call_id.clone(), target.call.clone());
                        }
                        self.executes.insert(id.into(), targets);
                    }
                }
            }
            Some("tool_result" | "tool_batch_result") => {
                let Some(id) = data["call_id"].as_str() else {
                    return Ok(());
                };
                if self.seen.contains(id) {
                    return Ok(());
                }
                if let Some(targets) = self.executes.get(id).cloned() {
                    let raw = &data["result"]["content"];
                    let content = if let Some(parts) = raw.as_array() {
                        let text: Vec<_> =
                            parts.iter().filter(|p| p["type"] == "input_text").collect();
                        if text.len() == 1 {
                            &text[0]["text"]
                        } else {
                            &Value::Null
                        }
                    } else {
                        raw
                    };
                    let result = args(content);
                    if result
                        .as_ref()
                        .is_some_and(|r| r["status"] == "error" && HhError::is_wire(&r["error"]))
                    {
                        self.seen.insert(id.into());
                        self.executes.remove(id);
                        return Ok(());
                    }
                    let children = result
                        .as_ref()
                        .and_then(|r| r["results"].as_array())
                        .ok_or_else(|| {
                            schema(
                                "Execute result has no child outcomes",
                                vec![json!({"callId":id})],
                            )
                        })?;
                    let mut map = HashMap::new();
                    for child in children {
                        if child["id"]
                            .as_str()
                            .is_none_or(|child_id| map.insert(child_id, child).is_some())
                        {
                            return Err(schema(
                                "Invalid Execute child identity",
                                vec![json!({"callId":id})],
                            ));
                        }
                    }
                    for target in targets {
                        let child=map.get(target.id.as_str()).copied().filter(|c|c["tool"]==target.call.tool && c.get("value").is_some() && c.get("error").is_some()
                            && (c["error"].is_null() || HhError::is_wire(&c["error"])) && !(c["value"].is_null()&&c["error"].is_null()))
                            .ok_or_else(||schema("Execute child outcome differs from request",vec![json!({"callId":id,"childId":target.id,"tool":target.call.tool})]))?;
                        let value = if child["value"].is_null() {
                            json!({"status":"error","error":child["error"]})
                        } else {
                            child["value"].clone()
                        };
                        self.record_result(&target.call_id, &json!({"content":value.to_string()}))?;
                    }
                    self.seen.insert(id.into());
                    self.executes.remove(id);
                } else {
                    self.record_result(id, &data["result"])?
                }
            }
            _ => {}
        }
        Ok(())
    }
    fn record_result(&mut self, id: &str, value: &Value) -> Result<(), HhError> {
        if self.seen.contains(id) {
            return Ok(());
        }
        let Some(call) = self.calls.get(id) else {
            return Ok(());
        };
        let Some(results) = native_results(value, id, call, &self.repository)? else {
            self.seen.insert(id.into());
            self.calls.remove(id);
            return Ok(());
        };
        if results.entries.len() != call.entries.len() {
            return Err(schema(
                "Native file operation result count differs from request",
                vec![
                    json!({"callId":id,"expected":call.entries.len(),"received":results.entries.len()}),
                ],
            ));
        }
        if call.tool == "write"
            && results.ok != Some(results.entries.iter().all(|r| r["ok"] == true))
        {
            return Err(schema(
                "Native write aggregate success disagrees with its entries",
                vec![json!({"callId":id})],
            ));
        }
        let mut confirmed = vec![];
        for (index, (operation, actual)) in call.entries.iter().zip(&results.entries).enumerate() {
            if actual.is_null() {
                continue;
            }
            let data = || vec![json!({"callId":id,"index":index})];
            let matches_path = |path: &Value| {
                path.as_str()
                    .is_some_and(|p| same(&self.repository, p, operation.path()))
            };
            let ok = actual["ok"].as_bool();
            if call.tool == "write" {
                let valid = ok.is_some()
                    && matches_path(&actual["filePath"])
                    && if ok == Some(true) {
                        matches_path(&actual["metadata"]["filepath"])
                            && actual["output"] == "Wrote file successfully."
                    } else {
                        actual["error"]["message"].is_string()
                    };
                if !valid {
                    return Err(schema("Invalid native write entry result", data()));
                }
            } else {
                if ok.is_none() || actual.get("error").is_none() {
                    return Err(schema("Native edit result is incomplete", data()));
                }
                if if ok == Some(true) {
                    !actual["error"].is_null()
                } else {
                    !HhError::is_wire(&actual["error"])
                } {
                    return Err(schema(
                        "Native edit result has an inconsistent error",
                        vec![json!({"callId":id,"index":index,"result":actual})],
                    ));
                }
                if !matches_path(&actual["path"]) {
                    let mut detail = json!({"callId":id,"index":index,"expected":operation.path()});
                    if let Some(p) = actual.get("path") {
                        detail["received"] = p.clone();
                    }
                    return Err(schema(
                        "Native edit result path differs from request",
                        vec![detail],
                    ));
                }
            }
            if ok == Some(true) {
                confirmed.push(operation.clone())
            }
        }
        self.confirmed.insert(self.order[id], confirmed);
        self.seen.insert(id.into());
        self.calls.remove(id);
        Ok(())
    }
    fn snapshot(self) -> Result<(Vec<FileSummary>, Vec<Edit>), HhError> {
        let mut files: IndexMap<String, FileSummary> = IndexMap::new();
        let mut edits = vec![];
        for operation in self.confirmed.into_values().flatten() {
            let full = file_undo::resolve(&self.repository, Path::new(operation.path()));
            let path = file_undo::path_text(&full)?;
            let entry = files.entry(path.clone()).or_insert_with(|| FileSummary {
                path: file_undo::relative(&self.repository, &full),
                edits: 0,
                additions: 0,
                deletions: 0,
            });
            entry.edits += 1;
            match operation {
                Operation::Write { content, .. } => entry.additions += lines(&content),
                Operation::Edit { old, new, .. } => {
                    entry.additions += lines(&new);
                    entry.deletions += lines(&old);
                    edits.push(Edit {
                        path,
                        old_content: old,
                        new_content: new,
                        done: false,
                    });
                }
            }
        }
        Ok((files.into_values().collect(), edits))
    }
}
struct NativeResults {
    entries: Vec<Value>,
    ok: Option<bool>,
}
fn partial(
    error: &Value,
    id: &str,
    call: &Call,
    root: &Path,
) -> Result<Option<NativeResults>, HhError> {
    if call.tool == "write" {
        return Ok(None);
    }
    let expected = call.entries.len();
    let details: Vec<_> = error["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|d| d["call_id"] == id && d["tool"] == "edit_file" && d["version"] == 1)
        .collect();
    if details.is_empty() {
        return Ok(None);
    }
    let info = || vec![json!({"callId":id})];
    if details.len() != 1 {
        return Err(schema("Ambiguous partial edit results", info()));
    }
    let d = details[0];
    let mut entries = vec![Value::Null; expected];
    if d.get("failed_result_indexes").is_none()
        && d.get("successful_results").is_none()
        && error["causes"].as_array().is_some_and(|causes| {
            causes.len() == expected
                && causes.iter().zip(&call.entries).all(|(e, op)| {
                    e["source"] == "edit_file"
                        && e["operation"] == "edit"
                        && e["type"] == "edit_rejected"
                        && e["data"].as_array().is_some_and(|ds| {
                            ds.iter().any(|d| {
                                d["replace_attempted"] == false
                                    && d["path"].as_str().is_some_and(|p| same(root, p, op.path()))
                            })
                        })
                })
        })
    {
        return Ok(Some(NativeResults { entries, ok: None }));
    }
    let (Some(failed), Some(successful)) = (
        d["failed_result_indexes"].as_array(),
        d["successful_results"].as_array(),
    ) else {
        return Err(schema("Incomplete partial edit results", info()));
    };
    let mut seen = HashSet::new();
    for index in failed {
        let index_num = index
            .as_u64()
            .and_then(|i| usize::try_from(i).ok())
            .filter(|i| *i < expected && seen.insert(*i));
        if index_num.is_none() {
            return Err(schema(
                "Invalid failed edit index",
                vec![json!({"callId":id,"index":index})],
            ));
        }
    }
    for entry in successful {
        let index = entry["index"]
            .as_u64()
            .and_then(|i| usize::try_from(i).ok())
            .filter(|i| *i < expected && !seen.contains(i));
        let result = &entry["result"];
        if let Some(i) = index.filter(|_| {
            result["ok"] == true
                && result.get("error").is_some_and(Value::is_null)
                && result["path"].is_string()
        }) {
            seen.insert(i);
            entries[i] = result.clone();
        } else {
            let mut detail = json!({"callId":id});
            if let Some(index) = entry.get("index") {
                detail["index"] = index.clone();
            }
            return Err(schema("Invalid successful partial edit", vec![detail]));
        }
    }
    if seen.len() != expected {
        return Err(schema(
            "Partial edit result indexes are incomplete",
            vec![json!({"callId":id,"expected":expected,"received":seen.len()})],
        ));
    }
    Ok(Some(NativeResults { entries, ok: None }))
}
fn native_results(
    value: &Value,
    id: &str,
    call: &Call,
    root: &Path,
) -> Result<Option<NativeResults>, HhError> {
    let write = call.tool == "write";
    let info = || vec![json!({"callId":id})];
    if !write && value.get("content").is_none() {
        return Err(schema("Missing native tool result content", vec![]));
    }
    let raw = value["content"].as_str().ok_or_else(|| {
        if write {
            schema("Missing native write result content", info())
        } else {
            schema("Native edit result content is not text", vec![])
        }
    })?;
    let mut packet: Value = serde_json::from_str(raw).map_err(|e| {
        HhError::with_causes(
            "chat_workspace",
            "file_changes",
            "schema_error",
            if write {
                "Native write result is not JSON"
            } else {
                "Native edit result is not JSON"
            },
            if write { info() } else { vec![] },
            vec![fs_error(
                if write {
                    "parse_write_result"
                } else {
                    "parse_edit_result"
                },
                &e,
            )],
        )
    })?;
    if packet["status"] == "error" && HhError::is_wire(&packet["error"]) {
        return partial(&packet["error"], id, call, root);
    }
    if packet["ok"] == false
        && packet["results"].as_array().is_some_and(Vec::is_empty)
        && packet["error"].is_object()
    {
        return if HhError::is_wire(&packet["error"]) {
            partial(&packet["error"], id, call, root)
        } else {
            Ok(None)
        };
    }
    if packet["tool"].is_object() && packet["results"].is_array() {
        let name = call.tool;
        if packet["tool"]["function"]["name"] != name
            || packet["call_id"] != id
            || packet["results"].as_array().unwrap().len() != 1
        {
            return Err(schema(
                &format!("Invalid ToolRuntime {name} result envelope"),
                info(),
            ));
        }
        let entry = &packet["results"][0];
        if !entry["ok"].is_boolean() || entry.get("value").is_none() || entry.get("error").is_none()
        {
            return Err(schema(
                &format!("Invalid ToolRuntime {name} result"),
                info(),
            ));
        }
        if entry["ok"] == false {
            if !entry["value"].is_null() || !HhError::is_wire(&entry["error"]) {
                return Err(schema(
                    &format!("Inconsistent ToolRuntime {name} failure"),
                    info(),
                ));
            }
            return partial(&entry["error"], id, call, root);
        }
        if !entry["error"].is_null() || !entry["value"].is_object() {
            return Err(schema(
                &format!("Invalid successful ToolRuntime {name} result"),
                info(),
            ));
        }
        packet = entry["value"].clone();
    }
    let entries = packet["results"]
        .as_array()
        .filter(|_| !write || packet["ok"].is_boolean())
        .ok_or_else(|| {
            schema(
                if write {
                    "Native write result has no per-file outcomes"
                } else {
                    "Native edit result has no results array"
                },
                vec![],
            )
        })?;
    if packet.get("call_id").is_some_and(|v| v != id)
        || packet.get("tool").is_some_and(|v| v != call.tool)
    {
        return Err(schema(
            if write {
                "Native write result identity differs from request"
            } else {
                "Native edit result identity differs from request"
            },
            info(),
        ));
    }
    Ok(Some(NativeResults {
        entries: entries.clone(),
        ok: packet["ok"].as_bool(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture {
        root: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("hh-file-changes-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(root.join("repo")).unwrap();
            Self { root }
        }
        fn link(&self) -> FileChangesLink {
            FileChangesLink {
                repository_path: self.root.join("repo"),
                model_directory: self.root.join("model"),
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    fn id() -> FileChangesIdentity {
        FileChangesIdentity {
            conversation_id: "c".into(),
            send_id: format!("tool-send:{}", "a".repeat(64)),
        }
    }
    fn snapshot(id: &str, tool: &str, args: Value) -> Value {
        json!({"source":"sessions_v2","type":"tool_snapshot","data":{"tool_call":{"id":id,"function":{"name":tool,"arguments":args}}}})
    }
    fn result(id: &str, packet: Value) -> Value {
        json!({"source":"sessions_v2","type":"tool_result","data":{"call_id":id,"result":{"content":packet.to_string()}}})
    }
    #[test]
    fn rows_order_and_manifest_only_confirmed_edits() {
        let fixture = Fixture::new();
        let link = fixture.link();
        let id = id();
        let mut owner = FileChangesOwner::default();
        let edit = json!({"edits":[{"path":"a.txt","old_content":"old\r\n","new_content":"new\n\n"},{"path":"b.txt","old_content":"x","new_content":"y"}]});
        owner
            .observe(&id, &link, &snapshot("first", "edit_file", edit))
            .unwrap();
        owner
            .observe(
                &id,
                &link,
                &snapshot(
                    "second",
                    "write",
                    json!({"writes":[{"filePath":"a.txt","content":"one\r\ntwo\n"}]}),
                ),
            )
            .unwrap();
        owner.observe(&id,&link,&result("second",json!({"ok":true,"results":[{"ok":true,"filePath":"a.txt","metadata":{"filepath":"a.txt"},"output":"Wrote file successfully."}]}))).unwrap();
        let native_error = json!({"source":"edit_file","operation":"edit","type":"edit_rejected","message":"test input rejection","data":[],"causes":[]});
        owner.observe(&id,&link,&result("first",json!({"results":[{"path":"a.txt","ok":true,"error":null},{"path":"b.txt","ok":false,"error":native_error}]}))).unwrap();
        let row = owner.finish(&id, &link).unwrap().unwrap();
        assert_eq!(
            row["files"],
            json!([{"path":"a.txt","edits":2,"additions":4,"deletions":1}])
        );
        assert_eq!(row["undo"]["remaining"], 1);
        let manifest: Value = serde_json::from_slice(
            &fs::read(directory(&id, &link).unwrap().join("manifest.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(manifest["edits"].as_array().unwrap().len(), 1);
        assert_eq!(manifest["sendId"], id.send_id);
        assert_eq!(owner.rows(&link).unwrap(), vec![row]);
    }
    #[test]
    fn interrupted_execute_preserves_completed_child_without_parent_result() {
        let fixture = Fixture::new();
        let link = fixture.link();
        let id = id();
        let mut owner = FileChangesOwner::default();
        let first = json!({"edits":[{"path":"a.txt","old_content":"old","new_content":"new"}]});
        let second = json!({"edits":[{"path":"b.txt","old_content":"old","new_content":"new"}]});
        owner.observe(&id, &link, &snapshot("parent", "Execute", json!({"calls":[
            {"id":"first","tool":"edit_file","data":first.clone()},
            {"id":"second","tool":"edit_file","data":second.clone()}
        ]}))).unwrap();
        let mut child = snapshot("parent/child/0", "edit_file", first);
        child["type"] = json!("tool_batch_snapshot");
        child["data"]["batch_parent_call_id"] = json!("parent");
        child["data"]["batch_child_id"] = json!("first");
        owner.observe(&id, &link, &child).unwrap();
        let mut receipt = result("parent/child/0", json!({"results":[{"path":"a.txt","ok":true,"error":null}]}));
        receipt["type"] = json!("tool_batch_result");
        receipt["data"]["batch_parent_call_id"] = json!("parent");
        receipt["data"]["batch_child_id"] = json!("first");
        owner.observe(&id, &link, &receipt).unwrap();
        owner.observe(&id, &link, &receipt).unwrap();
        // Cancellation before the parent result leaves the second child unpaired.
        owner.observe(&id, &link, &json!({"source":"sessions_v2","type":"cancel_finished","data":{}})).unwrap();
        let row = owner.finish(&id, &link).unwrap().unwrap();
        assert_eq!(row["files"], json!([{"path":"a.txt","edits":1,"additions":1,"deletions":1}]));
        assert_eq!(row["undo"]["remaining"], 1);
        assert!(owner.finish(&id, &link).unwrap().is_none());
        assert_eq!(FileChangesOwner::default().rows_for_sends(&link, &[id.send_id]).unwrap(), vec![row]);
    }
    #[test]
    fn invalid_receipt_poisons_whole_send() {
        let fixture = Fixture::new();
        let link = fixture.link();
        let id = id();
        let mut owner = FileChangesOwner::default();
        owner
            .observe(
                &id,
                &link,
                &snapshot(
                    "a",
                    "edit_file",
                    json!({"edits":[{"path":"a","old_content":"a","new_content":"b"}]}),
                ),
            )
            .unwrap();
        let bad = result(
            "a",
            json!({"results":[{"path":"other","ok":true,"error":null}]}),
        );
        assert_eq!(
            owner.observe(&id, &link, &bad).unwrap_err().message,
            "Native edit result path differs from request"
        );
        owner.observe(&id, &link, &bad).unwrap();
        assert!(owner.finish(&id, &link).unwrap().is_none());
        assert!(owner.rows(&link).unwrap().is_empty());
    }

    fn seed_undo(fixture: &Fixture, link: &FileChangesLink, id: &FileChangesIdentity) -> PathBuf {
        let file = fixture.root.join("repo").join("file.txt");
        fs::write(&file, "AFTER").unwrap();
        let manifest = Manifest::new(
            &id.conversation_id,
            &id.send_id,
            file_undo::path_text(&link.repository_path).unwrap(),
            vec![FileSummary {
                path: "file.txt".into(),
                edits: 1,
                additions: 1,
                deletions: 1,
            }],
            vec![Edit {
                path: file_undo::path_text(&file).unwrap(),
                old_content: "BEFORE".into(),
                new_content: "AFTER".into(),
                done: false,
            }],
        );
        let dir = directory(id, link).unwrap();
        manifest.save(&dir).unwrap();
        file_undo::save_json(&dir.join("row.json"), &manifest.row(), false, false).unwrap();
        file
    }
    #[test]
    fn native_spawn_failure_keeps_unresolved_manifest() {
        let fixture = Fixture::new();
        let link = fixture.link();
        let id = id();
        let file = seed_undo(&fixture, &link, &id);
        let mut owner = FileChangesOwner::default();
        let mut phases = vec![];
        let error = owner
            .undo(&id, &link, &fixture.root.join("missing-native.exe"), |v| {
                phases.push(v["phase"].as_str().unwrap().to_owned());
                Ok(())
            })
            .unwrap_err();
        assert_eq!(error.message, "Unable to start native edit_file");
        assert_eq!(phases, vec!["start"]);
        assert_eq!(fs::read_to_string(&file).unwrap(), "AFTER");
        let saved: Value = serde_json::from_slice(
            &fs::read(directory(&id, &link).unwrap().join("manifest.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["undo"]["status"], "running");
        assert_eq!(saved["undo"]["history"], json!([]));
        assert_eq!(saved["edits"][0]["done"], false);
        let again = owner
            .undo(&id, &link, &fixture.root.join("missing-native.exe"), |_| {
                panic!("blocked Undo cannot publish a phase")
            })
            .unwrap_err();
        assert_eq!(
            again.message,
            "Undo has not reached its confirmed completion"
        );
    }
    #[test]
    #[ignore = "physical native edit_file: requires HH_NATIVE_EXECUTABLE"]
    fn physical_native_undo_mutates_only_fixture() {
        let executable =
            PathBuf::from(std::env::var_os("HH_NATIVE_EXECUTABLE").expect("HH_NATIVE_EXECUTABLE"));
        assert!(executable.is_absolute() && executable.is_file());
        let fixture = Fixture::new();
        let link = fixture.link();
        let id = id();
        let file = seed_undo(&fixture, &link, &id);
        let mut owner = FileChangesOwner::default();
        let mut phases = vec![];
        let result = owner
            .undo(&id, &link, &executable, |v| {
                phases.push(v["phase"].as_str().unwrap().to_owned());
                Ok(())
            })
            .unwrap();
        assert_eq!(result, json!({"accepted":true,"sendId":id.send_id}));
        assert_eq!(phases, vec!["start", "result", "complete", "confirmed"]);
        assert_eq!(fs::read_to_string(&file).unwrap(), "BEFORE");
        let saved: Value = serde_json::from_slice(
            &fs::read(directory(&id, &link).unwrap().join("manifest.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["undo"]["status"], "completed");
        assert_eq!(saved["edits"][0]["done"], true);
        assert_eq!(saved["undo"]["history"][0]["ok"], true);
    }
}
