//! Chat-owned MCP configuration primitives. Source: lib/mcp-workspace/src/{mcp_store,
//! validation, error.shared_leaf}.ts and validation.schemas.json.
//! Rust diagnostics retain real parser/OS facts; AJV and Node diagnostic text is
//! runtime-specific and is not synthesized here.
use crate::dependencies::error_contract::HhError;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::{self, Write},
    path::Path,
};
use toml::{Table, Value as Toml};
use url::Url;
use uuid::Uuid;

const SOURCE: &str = "desktop_mcp";
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
type Result<T> = std::result::Result<T, HhError>;

fn bad(op: &str, message: &str, data: Vec<Value>) -> HhError {
    HhError::with_causes(SOURCE, op, "validation_error", message, data, vec![])
}
fn io_error(op: &str, path: &Path, api: &str, e: &io::Error) -> HhError {
    let mut err = HhError::from_std_error(SOURCE, op, e);
    err.data.push(json!({"api":api,"path":path}));
    err
}
fn empty_doc() -> Table {
    let mut doc = Table::new();
    doc.insert("mcpServers".into(), Toml::Table(Table::new()));
    doc
}

/// Explicit snapshot; absent file is empty and is never created here.
pub fn read(path: &Path) -> Result<Table> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(empty_doc()),
        Err(e) => return Err(io_error("read_config", path, "read", &e)),
    };
    // Node readFile(..., "utf8") replaces malformed sequences.
    let text = String::from_utf8_lossy(&bytes);
    let mut doc: Table = toml::from_str(&text).map_err(|e| {
        let mut err = HhError::new(SOURCE, "read_config", "exception", e.to_string());
        err.data = vec![
            json!({"message":e.message(),"span":e.span().map(|s| [s.start,s.end])}),
            json!({"path":path}),
        ];
        err
    })?;
    for (key, value) in &mut doc {
        normalize_read_value(value, path, &mut vec![key.clone()])?;
    }
    if !doc.contains_key("mcpServers") {
        doc.insert("mcpServers".into(), Toml::Table(Table::new()));
    }
    let entries = doc["mcpServers"].as_table().ok_or_else(|| {
        bad(
            "read_config",
            "mcpServers must be a TOML table",
            vec![json!({"path":path})],
        )
    })?;
    for (id, value) in ordered(entries) {
        let valid = value.as_table().is_some_and(|entry| {
            entry.get("connected").is_none_or(Toml::is_bool)
                && entry.get("name").is_none_or(Toml::is_str)
                && entry.get("description").is_none_or(Toml::is_str)
        });
        if id.is_empty() || id.encode_utf16().count() > 160 || !valid {
            return Err(bad(
                "read_config",
                "Invalid MCP entry or connection choice",
                vec![json!({"path":path,"server_id":id})],
            ));
        }
    }
    Ok(doc)
}

/// Publish complete TOML via an exclusive sibling temp and rename. No retry or
/// read-back. Only a temp successfully created by this operation is cleaned up.
pub fn write(path: &Path, doc: &Table) -> Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let temporary = parent.join(format!(".mcp-{}.tmp", Uuid::new_v4()));
    let mut owned = false;
    let attempt = (|| {
        fs::create_dir_all(parent).map_err(|e| {
            let mut err = io_error("write_config", parent, "create_dir_all", &e);
            err.data.push(json!({"target_path":path}));
            err
        })?;
        let text = stringify_document(doc).map_err(|mut err| {
            err.data.push(json!({"path":path}));
            err
        })?;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|e| {
                let mut err = io_error("write_config", &temporary, "open_create_new", &e);
                err.data.push(json!({"target_path":path}));
                err
            })?;
        owned = true;
        file.write_all(text.as_bytes()).map_err(|e| {
            let mut err = io_error("write_config", &temporary, "write_all", &e);
            err.data.push(json!({"target_path":path}));
            err
        })?;
        drop(file);
        fs::rename(&temporary, path).map_err(|e| {
            let mut err = io_error("write_config", path, "rename", &e);
            err.data.push(json!({"temporary_path":temporary}));
            err
        })?;
        Ok(())
    })();
    if let Err(original) = attempt {
        if owned {
            if let Err(e) = fs::remove_file(&temporary) {
                if e.kind() != io::ErrorKind::NotFound {
                    return Err(HhError::with_causes(
                        SOURCE,
                        "write_config",
                        "validation_error",
                        "MCP write and temporary-file cleanup failed",
                        vec![],
                        vec![
                            original,
                            io_error("cleanup_config", &temporary, "remove_file", &e),
                        ],
                    ));
                }
            }
        }
        return Err(original);
    }
    Ok(())
}

// ECMAScript WhiteSpace + LineTerminator (Rust's Unicode whitespace differs).
fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' |
        '\u{3000}' | '\u{feff}')
}
fn trim(s: &str) -> &str {
    s.trim_matches(js_space)
}
fn nonblank(s: &str) -> bool {
    !trim(s).is_empty()
}
fn tunnel_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 160
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(*c, b'_' | b'-' | b'.'))
}
fn env_key(key: &str) -> bool {
    let b = key.as_bytes();
    !b.is_empty()
        && (b[0].is_ascii_alphabetic() || b[0] == b'_')
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
        && !matches!(key, "__proto__" | "constructor" | "prototype")
}
fn protocol(s: &str) -> bool {
    matches!(s, "2025-11-25" | "2026-07-28")
}
fn template_schema(s: &str) -> bool {
    s.strip_prefix("https://")
        .is_some_and(|rest| !rest.is_empty() && !rest.chars().any(js_space))
}
fn diagnostic(errors: &mut Vec<Value>, field: &str, rule: &str) {
    errors.push(json!({"field":field,"rule":rule}));
}
fn shape<'a>(
    v: &'a Value,
    field: &str,
    required: &[&str],
    optional: &[&str],
    errors: &mut Vec<Value>,
) -> Option<&'a serde_json::Map<String, Value>> {
    let Some(map) = v.as_object() else {
        diagnostic(errors, field, "object");
        return None;
    };
    for k in required {
        if !map.contains_key(*k) {
            diagnostic(errors, &format!("{field}.{k}"), "required");
        }
    }
    for k in map.keys() {
        if !required.contains(&k.as_str()) && !optional.contains(&k.as_str()) {
            diagnostic(errors, &format!("{field}.{k}"), "additional_property");
        }
    }
    Some(map)
}
fn string_rule(
    v: &Value,
    field: &str,
    rule: &str,
    pred: impl FnOnce(&str) -> bool,
    errors: &mut Vec<Value>,
) {
    match v.as_str() {
        None => diagnostic(errors, field, "string"),
        Some(s) if !pred(s) => diagnostic(errors, field, rule),
        Some(_) => {}
    }
}
fn schema_result(op: &str, errors: Vec<Value>) -> Result<()> {
    if errors.is_empty() {
        Ok(())
    } else {
        Err(bad(
            op,
            "Invalid local MCP input",
            vec![json!({"errors":errors})],
        ))
    }
}

/// Manager invokes before any disk read or duplicate-name check. Input is the
/// bare server record (the TS manager supplies the outer {server} wrapper).
pub fn validate_create(input: &Value) -> Result<()> {
    let mut errors = vec![];
    if let Some(server) = shape(
        input,
        "server",
        &[
            "name",
            "description",
            "authentication",
            "protocolVersion",
            "connection",
        ],
        &[],
        &mut errors,
    ) {
        if let Some(v) = server.get("name") {
            string_rule(
                v,
                "server.name",
                "nonblank_max_120_codepoints",
                |s| nonblank(s) && s.chars().count() <= 120,
                &mut errors,
            );
        }
        if let Some(v) = server.get("description") {
            string_rule(v, "server.description", "string", |_| true, &mut errors);
        }
        if server
            .get("authentication")
            .is_some_and(|v| v.as_str() != Some("none"))
        {
            diagnostic(&mut errors, "server.authentication", "const_none");
        }
        if server
            .get("protocolVersion")
            .is_some_and(|v| !v.as_str().is_some_and(protocol))
        {
            diagnostic(&mut errors, "server.protocolVersion", "protocol_enum");
        }
        if let Some(c) = server.get("connection") {
            let field = "server.connection";
            match c.get("kind").and_then(Value::as_str) {
                Some("server_url") => {
                    if let Some(map) = shape(c, field, &["kind", "url"], &[], &mut errors) {
                        if let Some(v) = map.get("url") {
                            string_rule(
                                v,
                                "server.connection.url",
                                "nonblank",
                                nonblank,
                                &mut errors,
                            );
                        }
                    }
                }
                Some("tunnel") => {
                    if let Some(map) = shape(
                        c,
                        field,
                        &["kind", "tunnelId", "endpointUrlTemplate"],
                        &[],
                        &mut errors,
                    ) {
                        if let Some(v) = map.get("tunnelId") {
                            string_rule(
                                v,
                                "server.connection.tunnelId",
                                "tunnel_id",
                                tunnel_id,
                                &mut errors,
                            );
                        }
                        if let Some(v) = map.get("endpointUrlTemplate") {
                            string_rule(
                                v,
                                "server.connection.endpointUrlTemplate",
                                "https_template",
                                template_schema,
                                &mut errors,
                            );
                        }
                    }
                }
                Some("stdio") => {
                    if let Some(map) = shape(
                        c,
                        field,
                        &["kind", "command", "args"],
                        &["cwd", "env"],
                        &mut errors,
                    ) {
                        for key in ["command", "cwd"] {
                            if let Some(v) = map.get(key) {
                                string_rule(
                                    v,
                                    &format!("{field}.{key}"),
                                    "nonblank",
                                    nonblank,
                                    &mut errors,
                                );
                            }
                        }
                        if let Some(v) = map.get("args") {
                            match v.as_array() {
                                Some(args) => {
                                    for (i, v) in args.iter().enumerate() {
                                        string_rule(
                                            v,
                                            &format!("{field}.args.{i}"),
                                            "string",
                                            |_| true,
                                            &mut errors,
                                        );
                                    }
                                }
                                None => diagnostic(&mut errors, "server.connection.args", "array"),
                            }
                        }
                        if let Some(v) = map.get("env") {
                            match v.as_object() {
                                Some(env) => {
                                    for (key, v) in env {
                                        string_rule(
                                            v,
                                            &format!("{field}.env.{key}"),
                                            "string",
                                            |_| true,
                                            &mut errors,
                                        );
                                    }
                                }
                                None => diagnostic(&mut errors, "server.connection.env", "object"),
                            }
                        }
                    }
                }
                _ => diagnostic(&mut errors, field, "connection_one_of"),
            }
        }
    }
    schema_result("create", errors)
}

/// Typed boolean cannot carry the invalid JSON shapes rejected by the TS schema.
pub fn validate_connect(id: &str, _selected: bool) -> Result<()> {
    let mut errors = vec![];
    if !nonblank(id) {
        diagnostic(&mut errors, "mcpId", "nonblank");
    }
    schema_result("connect", errors)
}
fn valid_template(template: &str, id: &str) -> bool {
    const TOKEN: &str = "{tunnel_id}";
    let Some(rest) = template.strip_prefix("https://") else {
        return false;
    };
    let Some(slash) = rest.find('/') else {
        return false;
    };
    if template.matches(TOKEN).count() != 1 || !rest[slash + 1..].contains(TOKEN) {
        return false;
    }
    let base = template.replace(TOKEN, id);
    if base
        .chars()
        .any(|c| c <= ' ' || c == '\u{007f}' || "?#\\@".contains(c))
    {
        return false;
    }
    let Ok(url) = Url::parse(&base) else {
        return false;
    };
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let raw_path = &base["https://".len()..];
    let raw_path = raw_path.find('/').map_or("", |i| &raw_path[i..]);
    !raw_path.contains('%') && !raw_path.split('/').any(|s| matches!(s, "." | ".."))
}

/// Perform the direct createMcpEntry transform. The manager calls
/// validate_create separately before disk reads and duplicate checks.
/// No command execution, URL probing, or connection-state inference.
pub fn create_entry(input: &Value) -> Result<Toml> {
    let c = &input["connection"];
    let malformed = || bad("create", "Invalid local MCP input", vec![]);
    let auth_ok = input["authentication"].as_str() == Some("none");
    let version = input["protocolVersion"].as_str().unwrap_or("");
    let protocol_ok = auth_ok && protocol(version);
    let mut entry = Table::new();
    let mut put = |key: &str, value: &str| {
        entry.insert(key.into(), Toml::String(value.into()));
    };
    let kind = c["kind"].as_str().ok_or_else(malformed)?;
    match kind {
        "stdio" => {
            let invalid = || {
                bad(
                    "create",
                    "Invalid stdio MCP executable, arguments, environment or protocol",
                    vec![],
                )
            };
            let command = c["command"].as_str().ok_or_else(invalid)?;
            let args = c["args"].as_array().ok_or_else(invalid)?;
            let cwd = c
                .get("cwd")
                .map(|v| v.as_str().ok_or_else(invalid))
                .transpose()?;
            let env = c
                .get("env")
                .map(|v| v.as_object().ok_or_else(invalid))
                .transpose()?;
            let valid_arg = |v: &Value| v.as_str().is_some_and(|s| !s.contains('\0'));
            if !protocol_ok
                || !nonblank(command)
                || command.contains('\0')
                || !args.iter().all(valid_arg)
                || cwd.is_some_and(|s| !nonblank(s) || s.contains('\0'))
                || env.is_some_and(|env| env.iter().any(|(k, v)| !env_key(k) || !valid_arg(v)))
            {
                return Err(invalid());
            }
            put("type", "stdio");
            put("command", trim(command));
            entry.insert(
                "args".into(),
                Toml::Array(
                    args.iter()
                        .map(|v| Toml::String(v.as_str().unwrap().into()))
                        .collect(),
                ),
            );
            if let Some(s) = cwd {
                entry.insert("cwd".into(), Toml::String(trim(s).into()));
            }
            if let Some(env) = env {
                entry.insert(
                    "env".into(),
                    Toml::Table(
                        env.iter()
                            .map(|(k, v)| (k.clone(), Toml::String(v.as_str().unwrap().into())))
                            .collect(),
                    ),
                );
            }
        }
        "tunnel" => {
            let invalid = || {
                bad(
                    "create",
                    "Invalid tunnel ID or HTTPS MCP endpoint URL template",
                    vec![],
                )
            };
            let id = c["tunnelId"].as_str().ok_or_else(invalid)?;
            let template = c["endpointUrlTemplate"].as_str().ok_or_else(invalid)?;
            if !protocol_ok || !tunnel_id(id) || !valid_template(template, id) {
                return Err(invalid());
            }
            put("type", "http");
            put("tunnel_id", id);
            put("tunnel_url_template", template);
        }
        _ => {
            let raw = c["url"].as_str().ok_or_else(malformed)?;
            let parsed = Url::parse(raw).map_err(|e| {
                let mut err = HhError::from_std_error(SOURCE, "create", &e);
                err.data.push(json!({"field":"connection.url"}));
                err
            })?;
            if kind != "server_url" || !protocol_ok || !matches!(parsed.scheme(), "http" | "https")
            {
                return Err(bad(
                    "create",
                    "Unsupported MCP transport, authentication or protocol",
                    vec![],
                ));
            }
            put("type", "http");
            put("url", raw);
        }
    }
    let name = trim(input["name"].as_str().ok_or_else(malformed)?);
    let description = trim(input["description"].as_str().ok_or_else(malformed)?);
    entry.insert("name".into(), Toml::String(name.into()));
    entry.insert("description".into(), Toml::String(description.into()));
    if kind != "stdio" {
        entry.insert("connection_kind".into(), Toml::String(kind.into()));
    }
    entry.insert("protocol_version".into(), Toml::String(version.into()));
    entry.insert("timeout_ms".into(), Toml::Integer(30_000));
    entry.insert("connected".into(), Toml::Boolean(false));
    Ok(Toml::Table(entry))
}

// Object.entries enumerates canonical uint32 keys except 2^32-1 first.
fn index_key(key: &str) -> Option<u32> {
    let n = key.parse::<u32>().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}
fn ordered(doc: &Table) -> Vec<(&String, &Toml)> {
    let mut entries: Vec<_> = doc.iter().collect();
    entries.sort_by_key(|(id, _)| index_key(id).unwrap_or(u32::MAX));
    entries
}
// smol-toml's default parser represents integers as JS safe Numbers and
// dates as TomlDate (millisecond precision). Preserve the TOML date kind for
// writing; only the explicitly requested JSON projection turns it into text.
fn normalize_read_value(value: &mut Toml, path: &Path, keys: &mut Vec<String>) -> Result<()> {
    match value {
        Toml::Integer(n) if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(n) => {
            return Err(HhError::with_causes(
                SOURCE,
                "read_config",
                "exception",
                "Invalid TOML document: integer value cannot be represented losslessly",
                vec![
                    json!({"key_path":keys,"integer":n.to_string()}),
                    json!({"path":path}),
                ],
                vec![],
            ));
        }
        Toml::Datetime(dt) => {
            if let Some(time) = &mut dt.time {
                time.nanosecond = time.nanosecond / 1_000_000 * 1_000_000;
            }
        }
        Toml::Table(table) => {
            for (key, item) in table {
                keys.push(key.clone());
                normalize_read_value(item, path, keys)?;
                keys.pop();
            }
        }
        Toml::Array(array) => {
            for (index, item) in array.iter_mut().enumerate() {
                keys.push(index.to_string());
                normalize_read_value(item, path, keys)?;
                keys.pop();
            }
        }
        _ => {}
    }
    Ok(())
}

fn source_date(dt: &toml::value::Datetime) -> String {
    let mut out = String::new();
    if let Some(date) = dt.date {
        out.push_str(&format!(
            "{:04}-{:02}-{:02}",
            date.year, date.month, date.day
        ));
    }
    if let Some(time) = dt.time {
        if dt.date.is_some() {
            out.push('T');
        }
        out.push_str(&format!(
            "{:02}:{:02}:{:02}.{:03}",
            time.hour,
            time.minute,
            time.second,
            time.nanosecond / 1_000_000
        ));
    }
    if let Some(offset) = dt.offset {
        out.push_str(&offset.to_string());
    }
    out
}

/// Source-compatible JSON representation at the native MCP wire boundary.
/// Typed TOML retains dates for later persistence. JSON dates are strings;
/// JS JSON.stringify maps nonfinite Numbers to null.
pub fn to_source_json(value: &Toml) -> Value {
    match value {
        Toml::String(s) => json!(s),
        Toml::Boolean(b) => json!(b),
        Toml::Integer(n) if (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(n) => json!(n),
        Toml::Integer(n) => json!(*n as f64),
        Toml::Float(n) => {
            if n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER as f64 {
                json!(*n as i64)
            } else {
                json!(n)
            }
        }
        Toml::Datetime(dt) => json!(source_date(dt)),
        Toml::Array(array) => Value::Array(array.iter().map(to_source_json).collect()),
        Toml::Table(table) => Value::Object(
            ordered(table)
                .into_iter()
                .map(|(k, v)| (k.clone(), to_source_json(v)))
                .collect(),
        ),
    }
}
/// Explicit projection of readMcpConfig's returned record for JSON consumers.
pub fn document_json(doc: &Table) -> Value {
    Value::Object(
        ordered(doc)
            .into_iter()
            .map(|(k, v)| (k.clone(), to_source_json(v)))
            .collect(),
    )
}

// Lexical contract derived from smol-toml 1.9.1 stringify: JSON-style basic
// strings, spaced nonempty arrays/inline tables, JS key order, scalar preamble
// before child sections, suppress redundant parent sections.
fn quote(s: &str) -> String {
    serde_json::to_string(s)
        .expect("Rust UTF-8 string is JSON-representable")
        .replace('\u{7f}', "\\u007f")
}
fn format_key(s: &str) -> String {
    if !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        s.into()
    } else {
        quote(s)
    }
}
fn number(n: f64) -> String {
    if n.is_nan() {
        return "nan".into();
    }
    if n == f64::INFINITY {
        return "inf".into();
    }
    if n == f64::NEG_INFINITY {
        return "-inf".into();
    }
    if n == 0.0 {
        return "0".into();
    }
    if n.fract() == 0.0 && n.abs() > MAX_SAFE_INTEGER as f64 && n.abs() < 1e21 {
        return format!("{n:.1}");
    }
    ryu_js::Buffer::new().format_finite(n).to_owned()
}
fn depth_error() -> HhError {
    HhError::new(
        SOURCE,
        "write_config",
        "exception",
        "Could not stringify the object: maximum object depth exceeded",
    )
}
fn format_value(value: &Toml, depth: usize) -> Result<String> {
    if depth == 0 {
        return Err(depth_error());
    }
    Ok(match value {
        Toml::String(s) => quote(s),
        Toml::Boolean(b) => b.to_string(),
        Toml::Integer(n) => number(*n as f64),
        Toml::Float(n) => number(*n),
        Toml::Datetime(dt) => source_date(dt),
        Toml::Array(array) if array.is_empty() => "[]".into(),
        Toml::Array(array) => {
            let values = array
                .iter()
                .map(|v| format_value(v, depth - 1))
                .collect::<Result<Vec<_>>>()?;
            format!("[ {} ]", values.join(", "))
        }
        Toml::Table(table) if table.is_empty() => "{}".into(),
        Toml::Table(table) => {
            let fields = ordered(table)
                .into_iter()
                .map(|(k, v)| {
                    Ok(format!(
                        "{} = {}",
                        format_key(k),
                        format_value(v, depth - 1)?
                    ))
                })
                .collect::<Result<Vec<_>>>()?;
            format!("{{ {} }}", fields.join(", "))
        }
    })
}
fn section_key(prefix: &str, key: &str) -> String {
    if prefix.is_empty() {
        format_key(key)
    } else {
        format!("{prefix}.{}", format_key(key))
    }
}
fn format_array_table(array: &[Toml], prefix: &str, depth: usize) -> Result<String> {
    if depth == 0 {
        return Err(depth_error());
    }
    let mut out = String::new();
    for item in array {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&format!("[[{prefix}]]\n"));
        let table = item.as_table().expect("array of tables checked");
        out.push_str(&format_table(table, prefix, false, depth)?);
    }
    Ok(out)
}
fn format_table(table: &Table, prefix: &str, header: bool, depth: usize) -> Result<String> {
    if depth == 0 {
        return Err(depth_error());
    }
    let mut scalars = String::new();
    let mut children = String::new();
    for (key, value) in ordered(table) {
        let child = match value {
            Toml::Table(t) => Some(format_table(t, &section_key(prefix, key), true, depth - 1)?),
            Toml::Array(a) if !a.is_empty() && a.iter().all(Toml::is_table) => {
                Some(format_array_table(a, &section_key(prefix, key), depth - 1)?)
            }
            _ => None,
        };
        if let Some(child) = child {
            if !children.is_empty() {
                children.push('\n');
            }
            children.push_str(&child);
        } else {
            scalars.push_str(&format_key(key));
            scalars.push_str(" = ");
            scalars.push_str(&format_value(value, depth)?);
            scalars.push('\n');
        }
    }
    if header && (!scalars.is_empty() || children.is_empty()) {
        scalars = if scalars.is_empty() {
            format!("[{prefix}]")
        } else {
            format!("[{prefix}]\n{scalars}")
        };
    }
    if !scalars.is_empty() && !children.is_empty() {
        scalars.push('\n');
    }
    scalars.push_str(&children);
    Ok(scalars)
}
fn stringify_document(doc: &Table) -> Result<String> {
    let mut output = format_table(doc, "", false, 1000)?;
    if !output.ends_with('\n') {
        output.push('\n');
    }
    Ok(output)
}

/// Project public metadata only, using actual connection state rather than saved choice.
pub fn catalog(doc: &Table, connected: &HashSet<String>) -> Result<Vec<Value>> {
    let servers = doc
        .get("mcpServers")
        .and_then(Toml::as_table)
        .ok_or_else(|| bad("read_config", "mcpServers must be a TOML table", vec![]))?;
    ordered(servers)
        .into_iter()
        .map(|(id, entry)| {
            let entry = entry.as_table().ok_or_else(|| {
                bad(
                    "read_config",
                    "Invalid MCP entry or connection choice",
                    vec![json!({"server_id":id})],
                )
            })?;
            Ok(
                json!({"id":id,"name":entry.get("name").and_then(Toml::as_str).unwrap_or(id),
            "description":entry.get("description").and_then(Toml::as_str).unwrap_or(""),
            "connected":connected.contains(id)}),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("hh-mcp-config-{}", Uuid::new_v4()));
            fs::create_dir(&p).unwrap();
            Self(p)
        }
        fn path(&self) -> std::path::PathBuf {
            self.0.join("mcp.toml")
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn server(connection: Value) -> Value {
        json!({"name":" \u{feff} Fixture ","description":" note ","authentication":"none",
            "protocolVersion":"2026-07-28","connection":connection})
    }
    #[test]
    fn missing_snapshot_does_not_write_and_roundtrip_keeps_unknown_toml() {
        let f = Fixture::new();
        assert_eq!(read(&f.path()).unwrap(), empty_doc());
        assert!(!f.path().exists());
        fs::write(f.path(), "note='keep'\ndate=2025-11-25\n[mcpServers.saved]\nconnected=true\nname='Saved'\n[mcpServers.saved.extra]\nvalue=[1,2]\n").unwrap();
        let mut doc = read(&f.path()).unwrap();
        doc["mcpServers"]["saved"]["connected"] = Toml::Boolean(false);
        write(&f.path(), &doc).unwrap();
        assert_eq!(read(&f.path()).unwrap(), doc);
        assert_eq!(fs::read_dir(&f.0).unwrap().count(), 1);
    }
    #[test]
    fn rejects_invalid_document_and_utf16_id_length() {
        let f = Fixture::new();
        for (source, message) in [
            ("mcpServers = []".into(), "mcpServers must be a TOML table"),
            (
                "[mcpServers.x]\nconnected='true'".into(),
                "Invalid MCP entry or connection choice",
            ),
            (
                format!("[mcpServers.'{}']", "😀".repeat(81)),
                "Invalid MCP entry or connection choice",
            ),
        ] {
            fs::write(f.path(), source).unwrap();
            assert_eq!(read(&f.path()).unwrap_err().message, message);
        }
        fs::write(f.path(), "[broken").unwrap();
        assert_eq!(read(&f.path()).unwrap_err().operation, "read_config");
    }
    #[test]
    fn rename_failure_retains_os_error_and_cleans_owned_temp() {
        let f = Fixture::new();
        fs::create_dir(f.path()).unwrap();
        let e = write(&f.path(), &empty_doc()).unwrap_err();
        assert_eq!(e.kind, "system_error");
        assert_eq!(e.operation, "write_config");
        assert!(e.data.iter().any(|v| v["api"] == "rename"));
        assert_eq!(fs::read_dir(&f.0).unwrap().count(), 1);
        assert!(f.path().is_dir());
    }
    #[test]
    fn stdio_preserves_argv_and_checks_semantic_environment() {
        let entry = create_entry(&server(json!({"kind":"stdio","command":" C:/Tools/mcp server.exe ",
            "args":["--config","C:/path with spaces/config.json"],"cwd":" D:/repo ","env":{"LOG_LEVEL":"debug"}}))).unwrap();
        assert_eq!(entry["type"].as_str(), Some("stdio"));
        assert_eq!(entry["name"].as_str(), Some("Fixture"));
        assert_eq!(
            entry["args"][1].as_str(),
            Some("C:/path with spaces/config.json")
        );
        assert_eq!(entry["cwd"].as_str(), Some("D:/repo"));
        assert_eq!(entry["connected"].as_bool(), Some(false));
        assert_eq!(entry["timeout_ms"].as_integer(), Some(30_000));
        for env in ["BAD-KEY", "constructor", "__proto__", "prototype"] {
            let bad = server(json!({"kind":"stdio","command":"x","args":[],"env":{(env):"x"}}));
            assert!(validate_create(&bad).is_ok());
            assert!(create_entry(&bad).is_err());
        }
        assert!(
            create_entry(&server(
                json!({"kind":"stdio","command":"x","args":["x\0"]})
            ))
            .is_err()
        );
    }
    #[test]
    fn tunnel_does_not_infer_url_and_rejects_unsafe_templates() {
        let t = "https://mcp.example.test/rollout/{tunnel_id}/mcp";
        let entry = create_entry(&server(
            json!({"kind":"tunnel","tunnelId":"Vendor.ID_42","endpointUrlTemplate":t}),
        ))
        .unwrap();
        assert_eq!(entry["tunnel_url_template"].as_str(), Some(t));
        assert!(entry.get("url").is_none());
        for template in [
            "https://host/../{tunnel_id}",
            "https://user@host/{tunnel_id}",
            "https://host/%20/{tunnel_id}",
            "https://{tunnel_id}.host/mcp",
            "https://host/{tunnel_id}/{tunnel_id}",
            "https://host/no-token",
            "https://host/{tunnel_id}?x=1",
            "http://host/{tunnel_id}",
        ] {
            assert!(
                create_entry(&server(
                    json!({"kind":"tunnel","tunnelId":"safe","endpointUrlTemplate":template})
                ))
                .is_err(),
                "{template}"
            );
        }
    }
    #[test]
    fn raw_server_url_and_schema_boundaries() {
        let raw = "HTTPS://example.test/a#fragment";
        let entry = create_entry(&server(json!({"kind":"server_url","url":raw}))).unwrap();
        assert_eq!(entry["url"].as_str(), Some(raw));
        let mut input = server(json!({"kind":"server_url","url":"https://example.test"}));
        input["name"] = json!("😀".repeat(120));
        assert!(validate_create(&input).is_ok());
        input["name"] = json!("😀".repeat(121));
        assert!(validate_create(&input).is_err());
        input["name"] = json!("\u{feff}");
        assert!(validate_create(&input).is_err());
        assert!(validate_connect("\u{feff}", true).is_err());
        assert!(validate_connect(&"x".repeat(161), false).is_ok());
        assert!(
            create_entry(&server(
                json!({"kind":"server_url","url":"ftp://example.test"})
            ))
            .is_err()
        );
        assert!(create_entry(&server(json!({"kind":"server_url","url":"not-url"}))).is_err());
        assert!(
            validate_create(&server(
                json!({"kind":"stdio","command":"x","args":[],"url":"x"})
            ))
            .is_err()
        );
    }
    #[test]
    fn c001_write_lexical_bytes_match_source() {
        let f = Fixture::new();
        for (doc, expected) in [
            (
                json!({"mcpServers":{"a":{"name":"A","connected":false,"command":"x","args":["a","b"],"env":{"X":"y"}}}}),
                "[mcpServers.a]\nname = \"A\"\nconnected = false\ncommand = \"x\"\nargs = [ \"a\", \"b\" ]\n\n[mcpServers.a.env]\nX = \"y\"\n",
            ),
            (
                json!({"extra":{"foo":"bar"},"mcpServers":{"b":{"name":"B","description":"line\nbreak","connected":true},"a":{"type":"http","url":"https://example.com"}}}),
                "[extra]\nfoo = \"bar\"\n\n[mcpServers.b]\nname = \"B\"\ndescription = \"line\\nbreak\"\nconnected = true\n\n[mcpServers.a]\ntype = \"http\"\nurl = \"https://example.com\"\n",
            ),
            (
                json!({"mcpServers":{"a.b":{"name":"A\"B","description":" Việt Nam ","connected":false}}}),
                "[mcpServers.\"a.b\"]\nname = \"A\\\"B\"\ndescription = \" Việt Nam \"\nconnected = false\n",
            ),
        ] {
            let doc: Table = serde_json::from_value(doc).unwrap();
            fs::write(f.path(), "# prior\n").unwrap();
            write(&f.path(), &doc).unwrap();
            assert_eq!(fs::read(f.path()).unwrap(), expected.as_bytes());
            assert_eq!(read(&f.path()).unwrap(), doc);
        }
    }
    #[test]
    fn smol_lexical_nested_sections_empty_arrays_and_numbers() {
        let doc: Table =
            serde_json::from_value(json!({"a":{},"10":{},"2":{},"nested":{"x":{},"y":{}},
            "mixed":[{"x":1},2],"array":[{"x":1},{"y":2}],"empty":[],"del":"\u{7f}","number":1e20}))
            .unwrap();
        let text = stringify_document(&doc).unwrap();
        assert_eq!(
            text,
            "mixed = [ { x = 1 }, 2 ]\nempty = []\ndel = \"\\u007f\"\nnumber = 100000000000000000000.0\n\n[2]\n[10]\n[a]\n[nested.x]\n[nested.y]\n[[array]]\nx = 1\n\n[[array]]\ny = 2\n"
        );
        assert_eq!(number(-0.0), "0");
        assert_eq!(number(1e21), "1e+21");
        assert_eq!(number(1e-7), "1e-7");
    }
    #[test]
    fn safe_integer_and_date_projection_keep_disk_types() {
        let f = Fixture::new();
        fs::write(f.path(),"date=2026-01-01T01:02:03Z\noffset=2026-01-01T01:02:03.123456+07:00\nlocal=2026-01-01T01:02:03.1\nday=2026-01-01\ntime=01:02:03.123456\nmax=9007199254740991\nmin=-9007199254740991\n").unwrap();
        let doc = read(&f.path()).unwrap();
        assert!(doc["date"].is_datetime());
        assert_eq!(
            document_json(&doc),
            json!({"date":"2026-01-01T01:02:03.000Z",
            "offset":"2026-01-01T01:02:03.123+07:00","local":"2026-01-01T01:02:03.100",
            "day":"2026-01-01","time":"01:02:03.123","max":9007199254740991i64,
            "min":-9007199254740991i64,"mcpServers":{}})
        );
        write(&f.path(), &doc).unwrap();
        assert!(
            fs::read_to_string(f.path())
                .unwrap()
                .starts_with("date = 2026-01-01T01:02:03.000Z\n")
        );
        assert_eq!(read(&f.path()).unwrap(), doc);
        for raw in [
            "big=9223372036854775807",
            "big=-9007199254740992",
            "big=[0x20000000000000]",
        ] {
            fs::write(f.path(), raw).unwrap();
            let error = read(&f.path()).unwrap_err();
            assert_eq!(error.kind, "exception");
            assert!(
                error
                    .message
                    .contains("integer value cannot be represented losslessly")
            );
        }
    }
    #[test]
    fn direct_create_and_manager_schema_are_distinct() {
        let stdio_message = "Invalid stdio MCP executable, arguments, environment or protocol";
        let tunnel_message = "Invalid tunnel ID or HTTPS MCP endpoint URL template";
        let mut stdio = server(json!({"kind":"stdio","command":" \t ","args":[]}));
        assert_eq!(create_entry(&stdio).unwrap_err().message, stdio_message);
        assert_eq!(
            validate_create(&stdio).unwrap_err().message,
            "Invalid local MCP input"
        );
        stdio["connection"]["command"] = json!("x");
        stdio["authentication"] = json!("oauth");
        assert_eq!(create_entry(&stdio).unwrap_err().message, stdio_message);
        let mut http = server(json!({"kind":"server_url","url":"https://example.com"}));
        http["protocolVersion"] = json!("2024-01-01");
        assert_eq!(
            create_entry(&http).unwrap_err().message,
            "Unsupported MCP transport, authentication or protocol"
        );
        for (id, template) in [
            ("..".to_owned(), "https://example.com/{tunnel_id}"),
            ("abc".to_owned(), "http://example.com/{tunnel_id}"),
            ("a".repeat(161), "https://example.com/{tunnel_id}"),
        ] {
            let input =
                server(json!({"kind":"tunnel","tunnelId":id,"endpointUrlTemplate":template}));
            assert_eq!(create_entry(&input).unwrap_err().message, tunnel_message);
            assert!(validate_create(&input).is_err());
        }
        let mut input = server(json!({"kind":"stdio","command":"x","args":[],"unknown":true}));
        input["name"] = json!(" ");
        assert_eq!(create_entry(&input).unwrap()["name"].as_str(), Some(""));
        assert!(validate_create(&input).is_err());
    }

    #[test]
    fn catalog_js_order_and_live_state_without_secret_fields() {
        let doc: Table = toml::from_str("[mcpServers.z]\nname='Z'\nconnected=true\ncommand='secret'\n[mcpServers.10]\n[mcpServers.2]\n[mcpServers.'01']\n[mcpServers.'__proto__']\n").unwrap();
        let connected = HashSet::from(["2".to_owned(), "unknown".to_owned()]);
        let result = catalog(&doc, &connected).unwrap();
        assert_eq!(
            result
                .iter()
                .map(|v| v["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["2", "10", "z", "01", "__proto__"]
        );
        assert_eq!(
            result[0],
            json!({"id":"2","name":"2","description":"","connected":true})
        );
        assert_eq!(
            result[2],
            json!({"id":"z","name":"Z","description":"","connected":false})
        );
    }
}
