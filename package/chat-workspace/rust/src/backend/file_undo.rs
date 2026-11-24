//! Chat-local durable Undo state and native edit_file process boundary.
use crate::dependencies::error_contract::HhError;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub(super) fn fault(op: &str, kind: &str, msg: &str, data: Vec<Value>) -> HhError {
    HhError::with_causes("chat_workspace", op, kind, msg, data, vec![])
}
fn cause(op: &str, err: &(dyn std::error::Error + 'static)) -> HhError {
    HhError::from_std_error("chat_workspace", op, err)
}
fn wrap(op: &str, kind: &str, msg: &str, data: Vec<Value>, child: HhError) -> HhError {
    HhError::with_causes("chat_workspace", op, kind, msg, data, vec![child])
}
pub(super) fn safe_component(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
pub(super) fn send_dir(directory: &Path, id: &str) -> Result<PathBuf, HhError> {
    let base = directory.join("undo");
    if let Some(hash) = id.strip_prefix("tool-send:") {
        if hash.len() == 64
            && hash
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        {
            return Ok(base.join("tool-send").join(hash));
        }
    }
    if safe_component(id) {
        // Windows aliases are not safe private storage names.
        if cfg!(windows) && reserved_windows_name(id) {
            return Err(fault(
                "file_undo",
                "validation_error",
                "Invalid Send ID",
                vec![json!({"sendId":id})],
            ));
        }
        return Ok(base.join(id));
    }
    Err(fault(
        "file_undo",
        "validation_error",
        "Invalid Send ID",
        vec![json!({"sendId":id})],
    ))
}
fn reserved_windows_name(s: &str) -> bool {
    let upper = s.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && (b'1'..=b'9').contains(&upper.as_bytes()[3]))
}
pub(super) fn resolve(root: &Path, path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_owned()
    } else {
        root.join(path)
    };
    let mut out = PathBuf::new();
    for part in joined.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.has_root() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}
fn same_component(a: Component<'_>, b: Component<'_>) -> bool {
    if cfg!(windows) {
        a.as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&b.as_os_str().to_string_lossy())
    } else {
        a == b
    }
}
pub(super) fn same_path(a: &Path, b: &Path) -> bool {
    // The source compares the resolved path strings, not case-folded paths.
    a.components().eq(b.components())
}
fn inside(root: &Path, target: &Path) -> bool {
    let mut parts = target.components();
    root.components()
        .all(|c| parts.next().is_some_and(|p| same_component(c, p)))
}
pub(super) fn relative(root: &Path, target: &Path) -> String {
    let root: Vec<_> = root.components().collect();
    let target_parts: Vec<_> = target.components().collect();
    let common = root
        .iter()
        .zip(&target_parts)
        .take_while(|(a, b)| same_component(**a, **b))
        .count();
    if common == 0 && target.is_absolute() {
        return target.to_string_lossy().replace('\\', "/");
    }
    std::iter::repeat_n("..".to_owned(), root.len() - common)
        .chain(
            target_parts[common..]
                .iter()
                .map(|c| c.as_os_str().to_string_lossy().into_owned()),
        )
        .collect::<Vec<_>>()
        .join("/")
}
pub(super) fn path_text(path: &Path) -> Result<String, HhError> {
    path.to_str().map(str::to_owned).ok_or_else(|| {
        fault(
            "file_undo",
            "validation_error",
            "Path cannot be represented in JSON",
            vec![],
        )
    })
}
pub(super) fn save_json(
    path: &Path,
    value: &impl Serialize,
    create_parents: bool,
    sync: bool,
) -> Result<(), HhError> {
    let parent = path.parent().ok_or_else(|| {
        fault(
            "file_undo",
            "storage_error",
            "Missing storage parent",
            vec![],
        )
    })?;
    if create_parents {
        fs::create_dir_all(parent).map_err(|e| cause("create_undo_directory", &e))?;
    }
    let temp = parent.join(format!(
        "{}.{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        Uuid::new_v4()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| cause("open_undo_temp", &e))?;
    let result = (|| {
        serde_json::to_writer(&mut file, value).map_err(|e| cause("write_undo_json", &e))?;
        if sync {
            file.sync_all().map_err(|e| cause("sync_undo", &e))?;
        }
        drop(file);
        fs::rename(&temp, path).map_err(|e| cause("rename_undo", &e))
    })();
    if result.is_err() {
        if let Err(cleanup) = fs::remove_file(&temp) {
            if cleanup.kind() != io::ErrorKind::NotFound {
                return Err(HhError::aggregate(
                    "chat_workspace",
                    "file_undo",
                    "Undo persistence and temporary cleanup failed",
                    vec![json!({"path":path})],
                    vec![result.unwrap_err(), cause("remove_undo_temp", &cleanup)],
                ));
            }
        }
    }
    result
}
fn read_json(path: &Path, op: &str, message: &str, data: Vec<Value>) -> Result<Value, HhError> {
    let bytes = fs::read(path).map_err(|e| {
        wrap(
            "file_undo",
            "storage_error",
            message,
            data.clone(),
            cause(op, &e),
        )
    })?;
    serde_json::from_slice(&bytes)
        .map_err(|e| wrap("file_undo", "storage_error", message, data, cause(op, &e)))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct FileSummary {
    pub path: String,
    pub edits: usize,
    pub additions: usize,
    pub deletions: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Edit {
    pub path: String,
    pub old_content: String,
    pub new_content: String,
    pub done: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attempt {
    id: String,
    started_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    finished_at: Option<u64>,
    status: String,
    results: Vec<Value>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct UndoState {
    status: String,
    history: Vec<Value>,
    #[serde(default)]
    attempts: Vec<Attempt>,
    remaining: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Manifest {
    version: u32,
    conversation_id: String,
    send_id: String,
    repository: String,
    files: Vec<FileSummary>,
    edits: Vec<Edit>,
    undo: UndoState,
}
impl Manifest {
    pub(super) fn new(
        conversation_id: &str,
        send_id: &str,
        repository: String,
        files: Vec<FileSummary>,
        edits: Vec<Edit>,
    ) -> Self {
        let remaining = edits.len();
        Self {
            version: 1,
            conversation_id: conversation_id.into(),
            send_id: send_id.into(),
            repository,
            files,
            edits,
            undo: UndoState {
                status: "idle".into(),
                history: vec![],
                attempts: vec![],
                remaining,
            },
        }
    }
    pub(super) fn row(&self) -> Value {
        let mut undo = json!(self.undo);
        undo["remaining"] = json!(self.edits.iter().filter(|e| !e.done).count());
        json!({"id":format!("file-changes:{}:{}",self.conversation_id,self.send_id),"type":"file_changes",
            "conversationId":self.conversation_id,"sendId":self.send_id,"files":self.files,
            "additions":self.files.iter().map(|f|f.additions).sum::<usize>(),
            "deletions":self.files.iter().map(|f|f.deletions).sum::<usize>(),"undo":undo})
    }
    pub(super) fn save(&self, dir: &Path) -> Result<(), HhError> {
        save_json(&dir.join("manifest.json"), self, true, true)
    }
}
fn load(
    dir: &Path,
    conversation_id: &str,
    send_id: &str,
    repository: &str,
) -> Result<Manifest, HhError> {
    let path = dir.join("manifest.json");
    let data = vec![json!({"path":path})];
    let raw = read_json(
        &path,
        "read_undo",
        "Cannot read Undo manifest",
        data.clone(),
    )?;
    let invalid = || {
        fault(
            "file_undo",
            "schema_error",
            "Invalid Undo manifest",
            data.clone(),
        )
    };
    let m: Manifest = serde_json::from_value(raw).map_err(|_| invalid())?;
    if m.version != 1
        || m.conversation_id != conversation_id
        || m.send_id != send_id
        || m.repository != repository
        || !matches!(
            m.undo.status.as_str(),
            "idle" | "running" | "settled" | "completed"
        )
        || m.undo.attempts.iter().any(|a| {
            !safe_component(&a.id)
                || (cfg!(windows) && reserved_windows_name(&a.id))
                || a.started_at > 9_007_199_254_740_991
                || !matches!(a.status.as_str(), "running" | "settled" | "completed")
        })
    {
        return Err(invalid());
    }
    Ok(m)
}
fn attempt_path(dir: &Path, id: &str) -> PathBuf {
    dir.join("history").join(id).join("state.json")
}
fn pending(dir: &Path, m: &Manifest, root: &Path) -> Result<Vec<usize>, HhError> {
    let unfinished: Vec<_> = m
        .edits
        .iter()
        .enumerate()
        .filter_map(|(i, e)| (!e.done).then_some(i))
        .collect();
    let Some(last) = m.undo.attempts.last() else {
        return Ok(unfinished);
    };
    let data = || vec![json!({"sendId":m.send_id,"attemptId":last.id})];
    if last.status != "completed" {
        return Err(fault(
            "file_undo",
            "state_error",
            "Previous Undo attempt has not completed",
            data(),
        ));
    }
    let path = attempt_path(dir, &last.id);
    let history_data = vec![json!({"sendId":m.send_id,"attemptId":last.id,"path":path})];
    let saved = read_json(
        &path,
        "read_undo_history",
        "Cannot read previous Undo attempt",
        history_data.clone(),
    )?;
    if saved["id"] != last.id
        || saved["status"] != "completed"
        || saved["results"] != json!(last.results)
    {
        return Err(fault(
            "file_undo",
            "schema_error",
            "Undo history does not match Send manifest",
            history_data,
        ));
    }
    let failed: Vec<_> = last.results.iter().filter(|r| r["ok"] != true).collect();
    if failed.is_empty() {
        return Ok(vec![]);
    }
    if last
        .results
        .iter()
        .any(|r| r["editIndex"].as_u64().is_none())
    {
        return Ok(unfinished
            .into_iter()
            .filter(|i| {
                let path = relative(root, Path::new(&m.edits[*i].path));
                failed.iter().any(|r| r["path"] == path)
            })
            .collect());
    }
    let mut observed = HashSet::new();
    let mut failed_indices = Vec::new();
    for r in &last.results {
        let index = r["editIndex"].as_u64().unwrap();
        let edit = usize::try_from(index).ok().and_then(|i| m.edits.get(i));
        if !edit.is_some_and(|e| {
            r["path"] == relative(root, Path::new(&e.path)) && r["ok"].as_bool() == Some(e.done)
        }) || !observed.insert(index)
        {
            return Err(fault(
                "file_undo",
                "schema_error",
                "Invalid Undo edit identity or status",
                vec![
                    json!({"sendId":m.send_id,"attemptId":last.id,"editIndex":index,"path":r["path"]}),
                ],
            ));
        }
        if r["ok"] == false {
            failed_indices.push(index as usize);
        }
    }
    if unfinished.len() != failed_indices.len()
        || unfinished.iter().any(|i| !failed_indices.contains(i))
    {
        return Err(fault(
            "file_undo",
            "schema_error",
            "Pending edits and failed Undo results disagree",
            vec![
                json!({"sendId":m.send_id,"attemptId":last.id,"pending":unfinished,"failed":failed_indices}),
            ],
        ));
    }
    Ok(unfinished)
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn drain(mut reader: impl Read, limit: usize) -> io::Result<(Vec<u8>, bool)> {
    let mut kept = Vec::new();
    let mut buf = [0u8; 8192];
    let mut over = false;
    loop {
        let count = reader.read(&mut buf)?;
        if count == 0 {
            break;
        }
        let take = count.min(limit.saturating_sub(kept.len()));
        kept.extend_from_slice(&buf[..take]);
        over |= take != count;
    }
    Ok((kept, over))
}
fn execute_native(
    executable: &Path,
    root: &Path,
    id: &str,
    requests: Vec<Value>,
) -> Result<Vec<Value>, HhError> {
    let expected = requests.len();
    let input = serde_json::to_vec(
        &json!({"version":1,"tool":"edit_file","call_id":id,"arguments":{"requests":requests}}),
    )
    .map_err(|e| cause("encode_native_edit", &e))?;
    let mut command = Command::new(executable);
    command
        .args(["--", "edit_file", "--toolcall-stdin"])
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command.spawn().map_err(|e| {
        wrap(
            "file_undo",
            "process_error",
            "Unable to start native edit_file",
            vec![json!({"executable":executable})],
            cause("spawn_edit_file", &e),
        )
    })?;
    let out = child.stdout.take().expect("piped stdout");
    let err = child.stderr.take().expect("piped stderr");
    let (out, err) = (
        std::thread::spawn(move || drain(out, 10 * 1024 * 1024)),
        std::thread::spawn(move || drain(err, 65536)),
    );
    let write_result = child.stdin.take().expect("piped stdin").write_all(&input);
    let status = child.wait();
    let out = out
        .join()
        .map_err(|_| {
            fault(
                "file_undo",
                "process_error",
                "Native stdout reader panicked",
                vec![],
            )
        })?
        .map_err(|e| cause("read_native_edit_stdout", &e))?;
    let err = err
        .join()
        .map_err(|_| {
            fault(
                "file_undo",
                "process_error",
                "Native stderr reader panicked",
                vec![],
            )
        })?
        .map_err(|e| cause("read_native_edit_stderr", &e))?;
    let status = status.map_err(|e| cause("wait_native_edit", &e))?;
    write_result.map_err(|e| cause("write_native_edit_stdin", &e))?;
    if out.1 {
        return Err(fault(
            "file_undo",
            "protocol_error",
            "Native edit_file output exceeds limit",
            vec![],
        ));
    }
    let packet: Value = serde_json::from_str(&String::from_utf8_lossy(&out.0)).map_err(|e| {
        wrap(
            "file_undo",
            "protocol_error",
            "Native edit_file did not return valid JSON",
            vec![json!({"code":status.code(),"stderr":String::from_utf8_lossy(&err.0)})],
            cause("parse_native_edit", &e),
        )
    })?;
    let valid = |r: &Value| {
        r["path"].is_string()
            && r["ok"].as_bool().is_some()
            && r.get("error").is_some()
            && if r["ok"] == true {
                r["error"].is_null()
            } else {
                HhError::is_wire(&r["error"])
            }
    };
    if !status.success()
        || packet["call_id"] != id
        || !packet["ok"].is_boolean()
        || !packet["results"].as_array().is_some_and(|rs| {
            rs.len() == expected
                && rs.iter().all(|r| {
                    valid(r) && r["note"].is_string() && r["replace_attempted"].is_boolean()
                })
        })
    {
        return Err(fault(
            "file_undo",
            "protocol_error",
            "Native edit_file returned an incomplete or invalid batch",
            vec![json!({"code":status.code(),"expected":expected,"packet":packet})],
        ));
    }
    Ok(packet["results"].as_array().unwrap().clone())
}

/// The owner supplies its row persistence/update callback; running or settled
/// manifests remain blocked after ambiguous process or persistence failures.
pub(super) fn undo_file_changes(
    dir: &Path,
    conversation_id: &str,
    send_id: &str,
    root: &Path,
    executable: &Path,
    mut update: impl FnMut(&str, Value, Option<Value>) -> Result<(), HhError>,
) -> Result<(), HhError> {
    let repository = path_text(root)?;
    let mut m = load(dir, conversation_id, send_id, &repository)?;
    let identity = || vec![json!({"conversationId":conversation_id,"sendId":send_id})];
    if matches!(m.undo.status.as_str(), "running" | "settled") {
        return Err(fault(
            "file_undo",
            "state_error",
            "Undo has not reached its confirmed completion",
            identity(),
        ));
    }
    let mut selected = pending(dir, &m, root)?;
    if selected.is_empty() {
        return Err(fault(
            "file_undo",
            "state_error",
            "No failed edits remain for this Send",
            identity(),
        ));
    }
    let real_root = fs::canonicalize(root).map_err(|e| cause("realpath", &e))?;
    let lexical_root = resolve(root, Path::new(""));
    for &i in &selected {
        let edit = &m.edits[i];
        if edit.path.is_empty() {
            return Err(fault(
                "file_undo",
                "validation_error",
                "Empty Undo target",
                vec![],
            ));
        }
        let candidate = resolve(root, Path::new(&edit.path));
        if !inside(&lexical_root, &candidate) {
            return Err(fault(
                "file_undo",
                "permission_error",
                "Undo target is outside the repository",
                vec![json!({"path":edit.path})],
            ));
        }
        let actual = fs::canonicalize(&candidate).map_err(|e| {
            wrap(
                "file_undo",
                "filesystem_error",
                "Cannot resolve Undo target",
                vec![json!({"path":candidate})],
                cause("realpath", &e),
            )
        })?;
        // Both paths have been resolved by the OS. Compare actual components
        // exactly, including on Windows directories with case sensitivity.
        if !actual.starts_with(&real_root) {
            return Err(fault(
                "file_undo",
                "permission_error",
                "Undo target is outside the repository",
                vec![json!({"path":actual})],
            ));
        }
    }
    selected.reverse();
    let requests = selected
        .iter()
        .map(|i| {
            let e = &m.edits[*i];
            json!({"path":e.path,"old_content":e.new_content,"new_content":e.old_content})
        })
        .collect();
    let mut attempt = Attempt {
        id: Uuid::new_v4().to_string(),
        started_at: now(),
        finished_at: None,
        status: "running".into(),
        results: vec![],
    };
    let attempt_file = attempt_path(dir, &attempt.id);
    m.undo.status = "running".into();
    m.undo.attempts.push(attempt.clone());
    m.save(dir)?;
    save_json(&attempt_file, &attempt, true, true)?;
    update("start", m.row(), None)?;
    let responses = execute_native(executable, root, send_id, requests)?;
    // Validate correlation before consuming any result. No guessed receipts.
    for (&i, r) in selected.iter().zip(&responses) {
        let planned = Path::new(&m.edits[i].path);
        if !same_path(
            planned,
            &resolve(root, Path::new(r["path"].as_str().unwrap())),
        ) {
            let mut e = HhError::with_causes(
                "file_change_ledger",
                "apply_undo",
                "validation_error",
                "Native outcome is missing or inconsistent with its planned edit",
                vec![json!({"planned":{"editIndex":i,"path":planned,
                    "oldContent":m.edits[i].new_content,"newContent":m.edits[i].old_content},
                    "outcome":{"path":resolve(root,Path::new(r["path"].as_str().unwrap())),
                    "ok":r["ok"],"error":r["error"]}})],
                vec![],
            );
            if let Ok(c) = HhError::from_wire(r["error"].clone()) {
                e.causes.push(c);
            }
            return Err(e);
        }
    }
    for (&i, r) in selected.iter().zip(responses) {
        let edit = &mut m.edits[i];
        let ok = r["ok"].as_bool().unwrap();
        edit.done = ok;
        let result = json!({"path":relative(root,Path::new(&edit.path)),"editIndex":i,"ok":ok,"error":r["error"],
            "note":r["note"],"replace_attempted":r["replace_attempted"],"at":now()});
        m.undo.history.push(result.clone());
        attempt.results.push(result.clone());
        *m.undo.attempts.last_mut().unwrap() = attempt.clone();
        m.save(dir)?;
        save_json(&attempt_file, &attempt, true, true)?;
        update("result", m.row(), Some(result))?;
    }
    m.undo.status = "settled".into();
    attempt.status = "settled".into();
    attempt.finished_at = Some(now());
    *m.undo.attempts.last_mut().unwrap() = attempt.clone();
    m.save(dir)?;
    save_json(&attempt_file, &attempt, true, true)?;
    update("complete", m.row(), None)?;
    let confirmed = confirm_file_undo(dir, conversation_id, send_id, root)?;
    update("confirmed", confirmed, None)
}
pub(super) fn confirm_file_undo(
    dir: &Path,
    conversation_id: &str,
    send_id: &str,
    root: &Path,
) -> Result<Value, HhError> {
    let mut m = load(dir, conversation_id, send_id, &path_text(root)?)?;
    if !matches!(m.undo.status.as_str(), "settled" | "completed") {
        return Err(fault(
            "file_undo",
            "state_error",
            "Undo has no complete native batch to confirm",
            vec![json!({"conversationId":conversation_id,"sendId":send_id,"status":m.undo.status})],
        ));
    }
    m.undo.status = "completed".into();
    if let Some(attempt) = m.undo.attempts.last_mut() {
        if attempt.status == "settled" {
            attempt.status = "completed".into();
            save_json(&attempt_path(dir, &attempt.id), attempt, true, true)?;
        }
    }
    m.save(dir)?;
    Ok(m.row())
}
