//! Chat-owned navigation state, with exclusive synchronous mutation and real
//! atomic file replacement. The owner serializes calls using &mut self; no
//! queued writes remain when a call returns, so drain is a completion barrier.
//! Unlike the JS overlapping promises, concurrent return snapshots require
//! caller-side admission/serialization. A failed save retains updated RAM.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue},
};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
};

fn invalid(operation: &str, message: &str) -> WireHhError {
    HhError::new("chat_workspace", operation, "validation_error", message).into()
}

fn path_value(path: &Path) -> WireValue {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        WireValue::String(WireText::from_utf16(
            path.as_os_str().encode_wide().collect(),
        ))
    }
    #[cfg(not(windows))]
    {
        WireValue::String(path.to_string_lossy().into_owned().into())
    }
}

fn io_error(
    operation: &str,
    error: &io::Error,
    path: &Path,
    destination: Option<&Path>,
) -> WireHhError {
    let mut result: WireHhError =
        HhError::from_std_error("chat_workspace", operation, error).into();
    let mut data = WireObject::new();
    data.insert("path".into(), path_value(path));
    if let Some(destination) = destination {
        data.insert("destination".into(), path_value(destination));
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        if path.to_str().is_none() {
            data.insert(
                "pathBytes".into(),
                WireValue::from(serde_json::json!(path.as_os_str().as_bytes())),
            );
        }
        if let Some(destination) = destination.filter(|p| p.to_str().is_none()) {
            data.insert(
                "destinationBytes".into(),
                WireValue::from(serde_json::json!(destination.as_os_str().as_bytes())),
            );
        }
    }
    result.data.push(WireValue::Object(data));
    result
}

fn object(fields: impl IntoIterator<Item = (&'static str, WireValue)>) -> WireValue {
    WireValue::Object(
        fields
            .into_iter()
            .map(|(key, value)| (key.into(), value))
            .collect(),
    )
}
fn string(value: &str) -> WireValue {
    WireValue::String(value.into())
}
fn valid_id(value: &WireValue) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    let mut bytes = text.bytes();
    text.len() <= 160
        && bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn paths(value: &WireValue) -> Option<WireValue> {
    let input = value.as_array()?;
    if input.len() > 10000 {
        return None;
    }
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for value in input {
        let text = value.as_text()?;
        let units = text.utf16();
        if units.is_empty() || units.len() > 4096 || units.contains(&0) {
            return None;
        }
        if seen.insert(text) {
            result.push(value.clone());
        }
    }
    Some(WireValue::Array(result))
}
fn same_repository_path(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        let key = |s: &str| s.replace('/', "\\").trim_end_matches('\\').to_lowercase();
        key(a) == key(b)
    }
    #[cfg(not(windows))]
    {
        Path::new(a) == Path::new(b)
    }
}
fn repository_paths(value: &WireValue) -> Option<WireValue> {
    let normalized = paths(value)?;
    let mut result: Vec<WireValue> = vec![];
    for path in normalized.as_array()? {
        let value = path.as_str()?;
        if !Path::new(value).is_absolute() { return None; }
        if !result.iter().any(|old| old.as_str().is_some_and(|old| same_repository_path(old, value))) {
            result.push(path.clone());
        }
    }
    Some(WireValue::Array(result))
}
fn color(value: &WireValue) -> bool {
    value.as_str().is_some_and(|s| {
        let bytes = s.as_bytes();
        bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
    })
}
fn optional_color(value: &WireValue) -> bool {
    value.as_str() == Some("") || color(value)
}

/// Exact desktop_protocol::isTextAppearance predicate. Preserve extra keys
/// and nested color/font spelling; normalization applies to outer colors only.
pub fn is_text_appearance(value: &WireValue) -> bool {
    value.as_object().is_some()
        && ["ai", "user", "tool", "repository", "conversation"]
            .iter()
            .all(|key| {
                let Some(entry) = value.get(key) else {
                    return false;
                };
                let Some(font) = entry.get("fontFamily").and_then(WireValue::as_text) else {
                    return false;
                };
                let units = font.utf16();
                units.len() <= 160 && !units.iter().any(|u| {
            matches!(*u, 0..=31 | 127..=159 | 59 | 123 | 125 | 60 | 62 | 92 | 40 | 41)
        }) && entry.get("color").is_some_and(optional_color)
            })
}
pub(crate) fn retry_count(value: &WireValue) -> Option<u64> {
    let number = value.as_number()?;
    let n = number
        .js_number()
        .or_else(|| number.native_number()?.as_f64())?;
    (n.is_finite() && (0.0..=5.0).contains(&n) && n.fract() == 0.0).then_some(n as u64)
}
fn normalize_preferences(value: Option<&WireValue>) -> Result<WireValue, WireHhError> {
    let Some(value) = value else {
        return Ok(object([
            ("locale", string("vi")),
            ("showTodoList", WireValue::Bool(true)),
            ("showThinking", WireValue::Bool(true)),
            ("userBubbleColor", string("#212225")),
            ("maxRequestRetries", WireValue::from(serde_json::json!(0))),
        ]));
    };
    let error = || {
        invalid(
            "navigation_preferences",
            "Invalid Chat-local appearance preferences",
        )
    };
    let locale = value
        .get("locale")
        .filter(|v| matches!(v.as_str(), Some("vi" | "en")))
        .ok_or_else(error)?;
    let todo = value
        .get("showTodoList")
        .and_then(WireValue::as_bool)
        .ok_or_else(error)?;
    let thinking = match value.get("showThinking") {
        None => true,
        Some(v) => v.as_bool().ok_or_else(error)?,
    };
    let bubble = value
        .get("userBubbleColor")
        .filter(|v| color(v))
        .ok_or_else(error)?;
    let retries = match value.get("maxRequestRetries") {
        None => 0,
        Some(v) => retry_count(v).ok_or_else(error)?,
    };
    let mut out: WireObject = [
        ("locale".into(), locale.clone()),
        ("showTodoList".into(), WireValue::Bool(todo)),
        ("showThinking".into(), WireValue::Bool(thinking)),
        (
            "maxRequestRetries".into(),
            WireValue::from(serde_json::json!(retries)),
        ),
        (
            "userBubbleColor".into(),
            WireValue::String(bubble.as_str().unwrap().to_ascii_uppercase().into()),
        ),
    ]
    .into_iter()
    .collect();
    if let Some(web) = value.get("webKeywordColor") {
        if !optional_color(web) {
            return Err(error());
        }
        out.insert(
            "webKeywordColor".into(),
            WireValue::String(web.as_str().unwrap().to_ascii_uppercase().into()),
        );
    }
    if let Some(appearance) = value.get("textAppearance") {
        if !is_text_appearance(appearance) {
            return Err(error());
        }
        out.insert("textAppearance".into(), appearance.clone());
    }
    Ok(WireValue::Object(out))
}

/// Source assumes an admitted link array. Undefined is represented by None.
pub fn select_chat_initial_conversation(
    links: &[WireValue],
    requested: &WireText,
    repository_path: Option<&WireText>,
    recent_id: Option<&WireText>,
) -> Option<WireText> {
    let id = |row: &WireValue| {
        row.get("conversationId")
            .and_then(WireValue::as_text)
            .cloned()
    };
    if requested == "new" {
        return None;
    }
    if requested != "auto" {
        return links
            .iter()
            .find(|row| row.get("conversationId").and_then(WireValue::as_text) == Some(requested))
            .and_then(id);
    }
    recent_id
        .and_then(|recent| {
            links
                .iter()
                .find(|row| row.get("conversationId").and_then(WireValue::as_text) == Some(recent))
                .and_then(id)
        })
        .or_else(|| {
            repository_path
                .filter(|p| p.as_str() != Some(""))
                .and_then(|path| {
                    links
                        .iter()
                        .find(|row| {
                            row.get("repositoryPath").and_then(WireValue::as_text) == Some(path)
                        })
                        .and_then(id)
                })
        })
        .or_else(|| links.first().and_then(id))
}

#[derive(Debug)]
pub struct NavigationState {
    path: PathBuf,
    state: WireObject,
}

impl NavigationState {
    pub fn open(workspace_root: &Path) -> Result<Self, WireHhError> {
        let path = workspace_root.join("chat-navigation.json");
        let state = match fs::read(&path) {
            Ok(bytes) => {
                // Node's UTF-8 read decodes malformed bytes with replacement;
                // escaped lone surrogates are retained by the wire parser.
                let parsed =
                    WireValue::parse_js(&String::from_utf8_lossy(&bytes)).map_err(|cause| {
                        let mut error: WireHhError =
                            HhError::from_std_error("chat_workspace", "navigation_open", &cause)
                                .into();
                        error.data.push(object([
                            ("path", path_value(&path)),
                            ("line", WireValue::from(serde_json::json!(cause.line()))),
                            ("column", WireValue::from(serde_json::json!(cause.column()))),
                        ]));
                        error
                    })?;
                let invalid = || invalid("navigation_open", "Invalid Chat-local navigation state");
                let collapsed = parsed
                    .get("collapsedRepositories")
                    .and_then(paths)
                    .ok_or_else(invalid)?;
                let recent = parsed.get("recentConversationId");
                if recent.is_some_and(|id| !valid_id(id)) {
                    return Err(invalid());
                }
                let mut state = WireObject::new();
                state.insert("collapsedRepositories".into(), collapsed);
                if let Some(repositories) = parsed.get("repositoryPaths") {
                    state.insert("repositoryPaths".into(), repository_paths(repositories).ok_or_else(invalid)?);
                }
                if let Some(path) = parsed.get("newChatRepositoryPath") {
                    let path = path.as_str().filter(|s| Path::new(s).is_absolute()).ok_or_else(invalid)?;
                    state.insert("newChatRepositoryPath".into(), string(path));
                }
                if let Some(intents) = parsed.get("creationIntents") {
                    let map = intents.as_object().ok_or_else(invalid)?;
                    for (intent, value) in map {
                        if !valid_id(&WireValue::String(intent.clone()))
                            || value.get("repositoryPath").and_then(WireValue::as_str)
                                .is_none_or(|p| !Path::new(p).is_absolute())
                            || value.get("conversationId").is_some_and(|v| !valid_id(v))
                        { return Err(invalid()); }
                    }
                    state.insert("creationIntents".into(), intents.clone());
                }
                if let Some(pref) = parsed.get("preferences") {
                    state.insert("preferences".into(), normalize_preferences(Some(pref))?);
                }
                if let Some(recent) = recent {
                    state.insert("recentConversationId".into(), recent.clone());
                }
                state
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                [("collapsedRepositories".into(), WireValue::Array(vec![]))]
                    .into_iter()
                    .collect()
            }
            Err(error) => return Err(io_error("navigation_read", &error, &path, None)),
        };
        Ok(Self { path, state })
    }

    pub fn snapshot(&self) -> WireValue {
        let mut snapshot = WireObject::new();
        snapshot.insert(
            "collapsedRepositories".into(),
            self.state[&WireText::from("collapsedRepositories")].clone(),
        );
        if let Some(recent) = self.state.get(&WireText::from("recentConversationId")) {
            snapshot.insert("recentConversationId".into(), recent.clone());
        }
        for key in ["repositoryPaths", "newChatRepositoryPath"] {
            if let Some(value) = self.state.get(&WireText::from(key)) {
                snapshot.insert(key.into(), value.clone());
            }
        }
        WireValue::Object(snapshot)
    }

    pub fn preferences(&self) -> Result<WireValue, WireHhError> {
        normalize_preferences(self.state.get(&WireText::from("preferences")))
    }

    pub fn set_preferences(&mut self, value: Option<&WireValue>) -> Result<WireValue, WireHhError> {
        self.state
            .insert("preferences".into(), normalize_preferences(value)?);
        self.save()?;
        self.preferences()
    }

    pub fn set_collapsed(&mut self, value: &WireValue) -> Result<(), WireHhError> {
        let value = paths(value)
            .ok_or_else(|| invalid("navigation_set_collapsed", "Invalid collapsed repositories"))?;
        self.state.insert("collapsedRepositories".into(), value);
        self.save()
    }

    pub fn set_recent(&mut self, value: &WireValue) -> Result<(), WireHhError> {
        if value.is_null() {
            self.state
                .shift_remove(&WireText::from("recentConversationId"));
        } else if valid_id(value) {
            self.state.shift_remove(&WireText::from("newChatRepositoryPath"));
            self.state
                .insert("recentConversationId".into(), value.clone());
        } else {
            return Err(invalid(
                "navigation_set_recent",
                "Invalid recent conversation identity",
            ));
        }
        self.save()
    }
    pub fn repository_paths(&self) -> WireValue {
        self.state.get(&WireText::from("repositoryPaths")).cloned()
            .unwrap_or_else(|| WireValue::Array(vec![]))
    }
    pub fn remember_repository(&mut self, path: &Path) -> Result<(), WireHhError> {
        let value = path.to_str().filter(|s| Path::new(s).is_absolute())
            .ok_or_else(|| invalid("navigation_repository", "Repository path must be absolute Unicode"))?;
        let mut members = self.repository_paths().as_array().unwrap().to_vec();
        if members.iter().any(|p| p.as_str().is_some_and(|p| same_repository_path(p, value))) {
            return Ok(());
        }
        members.push(string(value));
        let normalized = repository_paths(&WireValue::Array(members))
            .ok_or_else(|| invalid("navigation_repository", "Invalid repository membership"))?;
        let previous = self.state.clone();
        self.state.insert("repositoryPaths".into(), normalized);
        if let Err(error) = self.save() {
            self.state = previous;
            return Err(error);
        }
        Ok(())
    }
    pub fn select_new_chat(&mut self, path: &Path) -> Result<(), WireHhError> {
        self.remember_repository(path)?;
        let previous = self.state.clone();
        self.state.shift_remove(&WireText::from("recentConversationId"));
        self.state.insert("newChatRepositoryPath".into(), path_value(path));
        if let Err(error) = self.save() {
            self.state = previous;
            return Err(error);
        }
        Ok(())
    }
    /// Reserve a logical first-send create before the network operation.
    /// A persisted pending record is uncertainty, never permission to repeat
    /// a possibly successful Root create after a lost reply or restart.
    pub fn reserve_creation(&mut self, intent: &str, path: &Path) -> Result<Option<String>, WireHhError> {
        let invalid_intent = || invalid("conversation_create", "Invalid first-send intent");
        if !valid_id(&string(intent)) || !path.is_absolute() { return Err(invalid_intent()); }
        let path = path.to_str().ok_or_else(invalid_intent)?;
        let mut intents = self.state.get(&WireText::from("creationIntents"))
            .and_then(WireValue::as_object).cloned().unwrap_or_default();
        if let Some(record) = intents.get(&WireText::from(intent)) {
            if record.get("repositoryPath").and_then(WireValue::as_str).is_none_or(|p| !same_repository_path(p, path)) {
                return Err(invalid("conversation_create", "First-send intent reused for another repository"));
            }
            return record.get("conversationId").and_then(WireValue::as_str)
                .map(|id| Some(id.to_owned()))
                .ok_or_else(|| invalid("conversation_create", "First-send creation outcome remains uncertain; do not repeat"));
        }
        intents.insert(intent.into(), object([("repositoryPath", string(path))]));
        self.commit_intents(intents)?;
        Ok(None)
    }
    pub fn confirm_creation(&mut self, intent: &str, conversation: &str) -> Result<(), WireHhError> {
        if !valid_id(&string(conversation)) { return Err(invalid("conversation_create", "Invalid created conversation identity")); }
        let mut intents = self.state.get(&WireText::from("creationIntents"))
            .and_then(WireValue::as_object).cloned().unwrap_or_default();
        let record = intents.get_mut(&WireText::from(intent)).ok_or_else(|| invalid("conversation_create", "Missing creation reservation"))?;
        let WireValue::Object(fields) = record else { return Err(invalid("conversation_create", "Invalid creation reservation")); };
        if let Some(existing) = fields.get(&WireText::from("conversationId")) {
            if existing != &string(conversation) { return Err(invalid("conversation_create", "First-send creation receipt changed")); }
            return Ok(());
        }
        fields.insert("conversationId".into(), string(conversation));
        self.commit_intents(intents)
    }
    fn commit_intents(&mut self, intents: WireObject) -> Result<(), WireHhError> {
        let previous = self.state.clone();
        self.state.insert("creationIntents".into(), WireValue::Object(intents));
        if let Err(error) = self.save() {
            self.state = previous;
            return Err(error);
        }
        Ok(())
    }

    /// All writes finish before mutation returns. Previous failures were
    /// delivered to their own caller and are not replayed by drain.
    pub fn drain(&self) {}

    fn save(&self) -> Result<(), WireHhError> {
        let mut temporary = self.path.as_os_str().to_owned();
        temporary.push(format!(".{}.tmp", std::process::id()));
        let temporary = PathBuf::from(temporary);
        let snapshot = WireValue::Object(self.state.clone()).to_json();
        fs::write(&temporary, snapshot.as_bytes())
            .map_err(|error| io_error("navigation_write", &error, &temporary, None))?;
        fs::rename(&temporary, &self.path)
            .map_err(|error| io_error("navigation_rename", &error, &temporary, Some(&self.path)))?;
        // Source promises atomic replacement, not fsync/power-loss durability;
        // likewise retain the temporary file when rename fails.
        Ok(())
    }
}
