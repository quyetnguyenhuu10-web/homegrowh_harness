//! Chat-owned content-addressed font library and private HTTP adapter.
use super::navigation_state::is_text_appearance;
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireValue as W},
};
use base64::{
    Engine, alphabet,
    engine::{GeneralPurpose, GeneralPurposeConfig, general_purpose::STANDARD},
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    future::Future,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};
use tokio::sync::Mutex;
use url::Url;
use uuid::Uuid;

pub const MAX_FONT_BYTES: usize = 8 * 1024 * 1024;
const ROLES: [&str; 5] = ["ai", "user", "tool", "repository", "conversation"];
type R<T> = Result<T, WireHhError>;
fn obj(fields: impl IntoIterator<Item = (&'static str, W)>) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn s(v: &str) -> W {
    W::String(v.into())
}
fn fault(op: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, "exception", msg).into()
}
fn invalid(msg: &str) -> WireHhError {
    HhError::new("chat_workspace", "fonts_http", "validation_error", msg).into()
}
fn io_error(op: &str, path: &Path, e: &io::Error) -> WireHhError {
    let mut err = HhError::from_std_error("chat_workspace", op, e);
    err.data.push(serde_json::json!({"path":path}));
    err.into()
}
fn merge<T>(a: R<T>, b: R<()>, op: &str, msg: &str) -> R<T> {
    match (a, b) {
        (Ok(v), Ok(())) => Ok(v),
        (Err(e), Ok(())) | (Ok(_), Err(e)) => Err(e),
        (Err(e), Err(c)) => {
            let mut err: WireHhError =
                HhError::new("chat_workspace", op, "dependency_error", msg).into();
            err.causes = vec![e, c];
            Err(err)
        }
    }
}
fn remove_file(path: &Path, op: &str) -> R<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_error(op, path, &e)),
    }
}
fn mkdir(path: &Path, op: &str) -> R<()> {
    fs::create_dir_all(path).map_err(|e| io_error(op, path, &e))
}
fn read_json(path: &Path, op: &str) -> R<Option<W>> {
    match fs::read(path) {
        Ok(bytes) => W::parse_js(&String::from_utf8_lossy(&bytes))
            .map(Some)
            .map_err(|e| HhError::from_std_error("chat_workspace", op, &e).into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_error(op, path, &e)),
    }
}
fn id_ok(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn name_ok(name: &crate::dependencies::json_wire::WireText) -> bool {
    let u = name.utf16();
    !u.is_empty() && u.len() <= 255 && !u.iter().any(|v| matches!(*v,0..=31|127..=159|47|92))
}
fn mime(format: &str) -> Option<&'static str> {
    match format {
        "ttf" => Some("font/ttf"),
        "otf" => Some("font/otf"),
        "woff" => Some("font/woff"),
        "woff2" => Some("font/woff2"),
        _ => None,
    }
}
fn size(v: &W) -> Option<usize> {
    let n = v.as_number()?;
    let n = n.js_number().or_else(|| n.native_number()?.as_f64())?;
    (n.fract() == 0.0 && n >= 1.0 && n <= MAX_FONT_BYTES as f64).then_some(n as usize)
}
fn metadata(v: &W) -> R<Vec<W>> {
    let err = || fault("list_fonts", "Invalid saved Chat Workspace custom fonts");
    let fonts = v.as_array().filter(|a| a.len() <= 20).ok_or_else(err)?;
    let mut ids = HashSet::new();
    for font in fonts {
        let id = font
            .get("id")
            .and_then(W::as_str)
            .filter(|id| id_ok(id) && ids.insert(*id))
            .ok_or_else(err)?;
        if font.get("family").and_then(W::as_str) != Some(format!("HHFont_{id}").as_str())
            || !font.get("name").and_then(W::as_text).is_some_and(name_ok)
            || font
                .get("format")
                .and_then(W::as_str)
                .and_then(mime)
                .is_none()
            || font.get("size").and_then(size).is_none()
        {
            return Err(err());
        }
    }
    Ok(fonts.to_vec())
}
#[derive(Debug)]
pub struct FontResponse {
    pub handled: bool,
    pub status: u16,
    pub headers: WireObject,
    pub body: Vec<u8>,
}
impl FontResponse {
    fn empty(handled: bool, status: u16) -> Self {
        Self {
            handled,
            status,
            headers: WireObject::new(),
            body: vec![],
        }
    }
    fn body(status: u16, mime: &str, body: Vec<u8>) -> Self {
        Self {
            handled: true,
            status,
            headers: [
                ("Content-Type".into(), s(mime)),
                ("Cache-Control".into(), s("no-store")),
                ("X-Content-Type-Options".into(), s("nosniff")),
            ]
            .into_iter()
            .collect(),
            body,
        }
    }
    fn json(result: R<W>) -> Self {
        match result {
            Ok(value) => Self::body(
                200,
                "application/json",
                obj([("value", value), ("error", W::Null)])
                    .to_json()
                    .into_bytes(),
            ),
            Err(error) => Self::body(
                422,
                "application/json",
                obj([
                    ("value", W::Null),
                    (
                        "error",
                        W::parse_js(
                            &serde_json::to_string(&error).expect("wire error serialization"),
                        )
                        .expect("wire error JSON"),
                    ),
                ])
                .to_json()
                .into_bytes(),
            ),
        }
    }
    pub fn to_wire(&self) -> W {
        obj([
            ("handled", W::Bool(self.handled)),
            ("status", serde_json::json!(self.status).into()),
            ("headers", W::Object(self.headers.clone())),
            ("bodyBase64", s(&STANDARD.encode(&self.body))),
        ])
    }
}
pub struct FontOwner {
    directory: PathBuf,
    legacy: PathBuf,
    metadata: Mutex<Option<W>>,
    closed: AtomicBool,
}
impl FontOwner {
    pub fn new(workspace_root: &Path) -> Self {
        let tmp = workspace_root.join("tmp");
        Self {
            directory: tmp.join("fonts"),
            legacy: tmp.join("chat-workspace-ui.json"),
            metadata: Mutex::new(None),
            closed: AtomicBool::new(false),
        }
    }
    fn manifest(&self) -> PathBuf {
        self.directory.join("manifest.json")
    }
    fn save(&self, value: &W, op: &str) -> R<()> {
        mkdir(&self.directory, op)?;
        let temp = self
            .directory
            .join(format!(".manifest-{}.tmp", Uuid::new_v4()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| io_error(op, &temp, &e))?;
        let result = file
            .write_all(obj([("customFonts", value.clone())]).to_json().as_bytes())
            .map_err(|e| io_error(op, &temp, &e));
        drop(file);
        let result = result
            .and_then(|_| fs::rename(&temp, self.manifest()).map_err(|e| io_error(op, &temp, &e)));
        merge(
            result,
            remove_file(&temp, "cleanup_attachment"),
            op,
            "Font manifest storage and cleanup failed",
        )
    }
    fn load(&self, state: &mut Option<W>, op: &str) -> R<Vec<W>> {
        if state.is_none() {
            mkdir(&self.directory, op)?;
            let value = match read_json(&self.manifest(), op)? {
                Some(saved) => saved
                    .get("customFonts")
                    .cloned()
                    .ok_or_else(|| fault(op, "Invalid Chat Workspace font manifest"))?,
                None => {
                    let old = read_json(&self.legacy, op)?
                        .and_then(|v| v.get("customFonts").cloned())
                        .unwrap_or(W::Array(vec![]));
                    self.save(&old, op)?;
                    old
                }
            };
            *state = Some(value);
        }
        metadata(state.as_ref().unwrap()).map_err(|mut e| {
            e.operation = op.into();
            e
        })
    }
    fn set(&self, state: &mut Option<W>, fonts: Vec<W>, op: &str) -> R<()> {
        let next = W::Array(fonts);
        metadata(&next)?;
        self.save(&next, op)?;
        *state = Some(next);
        Ok(())
    }
    fn asset(&self, font: &W) -> PathBuf {
        self.directory.join("assets").join(format!(
            "{}.{}",
            font.get("id").unwrap().as_str().unwrap(),
            font.get("format").unwrap().as_str().unwrap()
        ))
    }
    fn store(&self, state: &mut Option<W>, name: &str, bytes: &[u8]) -> R<W> {
        let op = "custom_fonts";
        if !name_ok(&name.into()) {
            return Err(fault(op, "Invalid font filename"));
        }
        let format = name
            .rsplit_once('.')
            .map(|(_, f)| f.to_ascii_lowercase())
            .filter(|f| mime(f).is_some())
            .ok_or_else(|| fault(op, "Supported fonts: .ttf, .otf, .woff, .woff2"))?;
        let mut fonts = self.load(state, op)?;
        let assets = self.directory.join("assets");
        mkdir(&assets, op)?;
        let temp = assets.join(format!(".upload-{}", Uuid::new_v4()));
        let op = "store_attachment";
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| io_error(op, &temp, &e))?;
        let result = (|| {
            if bytes.len() > MAX_FONT_BYTES {
                return Err(fault(op, "Font exceeds 8 MiB"));
            }
            file.write_all(bytes).map_err(|e| io_error(op, &temp, &e))?;
            if bytes.is_empty() {
                return Err(fault(op, "Tệp đính kèm trống."));
            }
            let valid = match format.as_str() {
                "ttf" => bytes.starts_with(b"\0\x01\0\0") || bytes.starts_with(b"true"),
                "otf" => bytes.starts_with(b"OTTO"),
                "woff" => bytes.starts_with(b"wOFF"),
                "woff2" => bytes.starts_with(b"wOF2"),
                _ => false,
            };
            if !valid {
                return Err(fault(op, "Font signature does not match filename format"));
            }
            let id = format!("{:x}", Sha256::digest(bytes));
            if let Some(existing) = fonts
                .iter()
                .find(|v| v.get("id").and_then(W::as_str) == Some(&id))
            {
                return Ok((existing.clone(), false));
            }
            if fonts.len() >= 20 {
                return Err(fault(op, "At most 20 uploaded fonts are allowed"));
            }
            Ok((
                obj([
                    ("id", s(&id)),
                    ("family", s(&format!("HHFont_{id}"))),
                    ("name", s(name)),
                    ("format", s(&format)),
                    ("size", serde_json::json!(bytes.len()).into()),
                ]),
                true,
            ))
        })();
        drop(file);
        let result = result
            .and_then(|(font, new)| {
                if new {
                    let asset = self.asset(&font);
                    fs::rename(&temp, &asset).map_err(|e| io_error(op, &temp, &e))?;
                    fonts.push(font.clone());
                    if let Err(e) = self.set(state, fonts, op) {
                        return merge(
                            Err(e),
                            remove_file(&asset, "cleanup_attachment"),
                            op,
                            "Font manifest commit and asset cleanup failed",
                        );
                    }
                }
                Ok(font)
            })
            .map_err(|mut e| {
                e.data.push(serde_json::json!({"path":temp}).into());
                e
            });
        merge(
            result,
            remove_file(&temp, "cleanup_attachment"),
            op,
            "Attachment storage and cleanup failed",
        )
    }
    fn find(&self, state: &mut Option<W>, id: &str, op: &str) -> R<W> {
        self.load(state, op)?
            .into_iter()
            .find(|v| v.get("id").and_then(W::as_str) == Some(id))
            .ok_or_else(|| fault(op, "Font not found"))
    }
    fn read(&self, state: &mut Option<W>, id: &str) -> R<FontResponse> {
        let op = "read_font";
        let font = self.find(state, id, op)?;
        let path = self.asset(&font);
        let len = size(font.get("size").unwrap()).unwrap();
        let info = fs::symlink_metadata(&path).map_err(|e| io_error(op, &path, &e))?;
        if !info.is_file() || info.len() != len as u64 {
            return Err(fault(op, "Font asset changed; please upload it again"));
        }
        let mut bytes = Vec::with_capacity(len);
        fs::File::open(&path)
            .map_err(|e| io_error(op, &path, &e))?
            .take((MAX_FONT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| io_error(op, &path, &e))?;
        if bytes.len() != len || format!("{:x}", Sha256::digest(&bytes)) != id {
            return Err(fault(op, "Font asset no longer matches its SHA-256 ID"));
        }
        Ok(FontResponse::body(
            200,
            mime(font.get("format").unwrap().as_str().unwrap()).unwrap(),
            bytes,
        ))
    }
    async fn remove<F, G>(
        &self,
        state: &mut Option<W>,
        id: &str,
        read_preferences: impl FnOnce() -> F,
        write_preferences: impl FnOnce(W) -> G,
    ) -> R<W>
    where
        F: Future<Output = R<W>>,
        G: Future<Output = R<()>>,
    {
        let op = "custom_fonts";
        let font = self.find(state, id, op)?;
        let family = font.get("family").unwrap().as_str().unwrap();
        let mut fonts = self.load(state, op)?;
        fonts.retain(|v| v.get("id").and_then(W::as_str) != Some(id));
        let prefs = read_preferences().await?;
        if let Some(appearance) = prefs.get("textAppearance") {
            if !is_text_appearance(appearance) {
                return Err(fault(op, "Invalid saved Chat Workspace text appearance"));
            }
            if ROLES.iter().any(|key| {
                appearance
                    .get(key)
                    .and_then(|v| v.get("fontFamily"))
                    .and_then(W::as_str)
                    == Some(family)
            }) {
                let mut next = WireObject::new();
                for key in ROLES {
                    let mut entry = appearance.get(key).unwrap().as_object().unwrap().clone();
                    if entry
                        .get(&crate::dependencies::json_wire::WireText::from(
                            "fontFamily",
                        ))
                        .and_then(W::as_str)
                        == Some(family)
                    {
                        entry.insert("fontFamily".into(), s(""));
                    }
                    next.insert(key.into(), W::Object(entry));
                }
                let mut prefs = prefs.as_object().unwrap().clone();
                prefs.insert("textAppearance".into(), W::Object(next));
                write_preferences(W::Object(prefs)).await?;
            }
        }
        self.set(state, fonts.clone(), op)?;
        remove_file(&self.asset(&font), op)?;
        Ok(W::Array(fonts))
    }
    /// Direct binary handler; outer transport is responsible for authorization.
    pub async fn handle<F, G>(
        &self,
        method: &str,
        endpoint: &str,
        url: &Url,
        bytes: &[u8],
        read_preferences: impl FnOnce() -> F,
        write_preferences: impl FnOnce(W) -> G,
    ) -> FontResponse
    where
        F: Future<Output = R<W>>,
        G: Future<Output = R<()>>,
    {
        if !(endpoint == "fonts" || endpoint == "font-upload" || endpoint.starts_with("font/")) {
            return FontResponse::empty(false, 200);
        }
        let id = endpoint.strip_prefix("font/").filter(|id| id_ok(id));
        let valid = (endpoint == "fonts" && method == "GET")
            || (endpoint == "font-upload" && method == "POST")
            || (id.is_some() && matches!(method, "GET" | "DELETE"));
        if !valid || self.closed.load(Ordering::Acquire) {
            return FontResponse::empty(true, 404);
        }
        let mut state = self.metadata.lock().await;
        if self.closed.load(Ordering::Acquire) {
            return FontResponse::empty(true, 404);
        }
        if endpoint == "fonts" {
            return FontResponse::json(self.load(&mut state, "list_fonts").map(W::Array));
        }
        if endpoint == "font-upload" {
            let name = url
                .query_pairs()
                .find(|(key, _)| key == "name")
                .map(|(_, v)| v.into_owned())
                .unwrap_or_default();
            return FontResponse::json(self.store(&mut state, &name, bytes));
        }
        let id = id.unwrap();
        if method == "GET" {
            return self
                .read(&mut state, id)
                .unwrap_or_else(|e| FontResponse::json(Err(e)));
        }
        FontResponse::json(
            self.remove(&mut state, id, read_preferences, write_preferences)
                .await,
        )
    }
    /// Private base64 RPC adapter matching the original fontHttp route.
    pub async fn http<F, G>(
        &self,
        args: &W,
        read_preferences: impl FnOnce() -> F,
        write_preferences: impl FnOnce(W) -> G,
    ) -> R<W>
    where
        F: Future<Output = R<W>>,
        G: Future<Output = R<()>>,
    {
        let method = args
            .get("method")
            .and_then(W::as_str)
            .filter(|m| matches!(*m, "GET" | "POST" | "DELETE"))
            .ok_or_else(|| invalid("Unsupported Workspace font route"))?;
        let endpoint = args
            .get("endpoint")
            .and_then(W::as_str)
            .filter(|p| {
                *p == "fonts" || *p == "font-upload" || p.strip_prefix("font/").is_some_and(id_ok)
            })
            .ok_or_else(|| invalid("Unsupported Workspace font route"))?;
        let raw = args
            .get("url")
            .and_then(W::as_str)
            .filter(|s| s.starts_with("http://127.0.0.1:"))
            .ok_or_else(|| invalid("Expected original authenticated Root HTTP URL"))?;
        let url = Url::parse(raw)
            .map_err(|e| HhError::from_std_error("chat_workspace", "fonts_http", &e))?;
        if !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some_and(|s| !s.is_empty())
            || !url.path().ends_with(&format!("/{endpoint}"))
        {
            return Err(invalid("Invalid Workspace font URL"));
        }
        let mut bytes = Vec::new();
        if let Some(body) = args.get("bodyBase64") {
            let raw = body
                .as_str()
                .ok_or_else(|| invalid("Malformed font request bytes"))?;
            let pad = raw.bytes().rev().take_while(|b| *b == b'=').count();
            if raw.len() % 4 != 0
                || pad > 2
                || !raw.as_bytes()[..raw.len() - pad]
                    .iter()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'+' | b'/'))
            {
                return Err(invalid("Malformed font request bytes"));
            }
            if method != "POST" {
                return Err(invalid("Unexpected body for read-only font route"));
            }
            if raw.len() / 4 * 3 - pad > MAX_FONT_BYTES {
                return Err(invalid("Font upload exceeds 8 MiB"));
            }
            let engine = GeneralPurpose::new(
                &alphabet::STANDARD,
                GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
            );
            bytes = engine
                .decode(raw)
                .map_err(|_| invalid("Malformed font request bytes"))?;
        }
        Ok(self
            .handle(
                method,
                endpoint,
                &url,
                &bytes,
                read_preferences,
                write_preferences,
            )
            .await
            .to_wire())
    }
    pub async fn close(&self) -> R<()> {
        self.closed.store(true, Ordering::Release);
        let _guard = self.metadata.lock().await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("hh-font-{}", Uuid::new_v4()));
            fs::create_dir(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    async fn call(
        owner: &FontOwner,
        method: &str,
        endpoint: &str,
        query: &str,
        bytes: &[u8],
    ) -> FontResponse {
        owner
            .handle(
                method,
                endpoint,
                &Url::parse(&format!("http://127.0.0.1:1/private/{endpoint}{query}")).unwrap(),
                bytes,
                || async { Ok(W::Null) },
                |_| async { Ok(()) },
            )
            .await
    }
    fn result(r: &FontResponse) -> W {
        W::parse_js(std::str::from_utf8(&r.body).unwrap()).unwrap()
    }
    #[tokio::test]
    async fn persistent_hash_dedupe_read_delete_and_close() {
        let f = Fixture::new();
        let owner = FontOwner::new(&f.0);
        let bytes = b"wOF2fixture";
        let id = format!("{:x}", Sha256::digest(bytes));
        let first = call(&owner, "POST", "font-upload", "?name=Demo.WOFF2", bytes).await;
        assert_eq!(first.status, 200);
        let second = call(&owner, "POST", "font-upload", "?name=other.woff2", bytes).await;
        assert_eq!(first.body, second.body);
        owner.close().await.unwrap();
        assert_eq!(call(&owner, "GET", "fonts", "", b"").await.status, 404);
        let owner = FontOwner::new(&f.0);
        let endpoint = format!("font/{id}");
        assert_eq!(call(&owner, "GET", &endpoint, "", b"").await.body, bytes);
        let del = call(&owner, "DELETE", &endpoint, "", b"").await;
        assert_eq!(result(&del), serde_json::json!({"value":[],"error":null}));
        assert_eq!(
            fs::read_dir(f.0.join("tmp/fonts/assets")).unwrap().count(),
            0
        );
    }
    #[tokio::test]
    async fn malformed_legacy_preserved_and_corrupt_asset_rejected() {
        let f = Fixture::new();
        fs::create_dir(f.0.join("tmp")).unwrap();
        let legacy = f.0.join("tmp/chat-workspace-ui.json");
        fs::write(&legacy, r#"{"customFonts":[{"id":"bad"}]}"#).unwrap();
        let owner = FontOwner::new(&f.0);
        assert_eq!(call(&owner, "GET", "fonts", "", b"").await.status, 422);
        assert_eq!(
            fs::read_to_string(&legacy).unwrap(),
            r#"{"customFonts":[{"id":"bad"}]}"#
        );
        let f = Fixture::new();
        let owner = FontOwner::new(&f.0);
        assert_eq!(
            call(&owner, "POST", "font-upload", "?name=bad.ttf", b"wOF2")
                .await
                .status,
            422
        );
        assert_eq!(
            fs::read_dir(f.0.join("tmp/fonts/assets")).unwrap().count(),
            0
        );
        let bytes = b"wOF2test";
        let id = format!("{:x}", Sha256::digest(bytes));
        assert_eq!(
            call(&owner, "POST", "font-upload", "?name=ok.woff2", bytes)
                .await
                .status,
            200
        );
        fs::write(
            f.0.join("tmp/fonts/assets").join(format!("{id}.woff2")),
            b"wOF2evil",
        )
        .unwrap();
        assert_eq!(
            call(&owner, "GET", &format!("font/{id}"), "", b"")
                .await
                .status,
            422
        );
    }
    #[tokio::test]
    async fn failed_preference_commit_keeps_font_then_success_clears_roles() {
        let f = Fixture::new();
        let owner = FontOwner::new(&f.0);
        let bytes = b"wOF2fixture";
        let id = format!("{:x}", Sha256::digest(bytes));
        let family = format!("HHFont_{id}");
        call(&owner, "POST", "font-upload", "?name=font.woff2", bytes).await;
        let endpoint = format!("font/{id}");
        let url = Url::parse(&format!("http://127.0.0.1/{endpoint}")).unwrap();
        let prefs: W = serde_json::json!({"locale":"en","textAppearance":{
            "ai":{"fontFamily":family,"color":""},"user":{"fontFamily":"serif","color":""},
            "tool":{"fontFamily":family,"color":""},"repository":{"fontFamily":"","color":""},
            "conversation":{"fontFamily":family,"color":""}}})
        .into();
        let failed = owner
            .handle(
                "DELETE",
                &endpoint,
                &url,
                b"",
                || async { Ok(prefs.clone()) },
                |_| async { Err(fault("preferences", "disk failure")) },
            )
            .await;
        assert_eq!(failed.status, 422);
        assert_eq!(call(&owner, "GET", &endpoint, "", b"").await.body, bytes);
        let removed = owner
            .handle(
                "DELETE",
                &endpoint,
                &url,
                b"",
                || async { Ok(prefs.clone()) },
                |next| async move {
                    assert_eq!(
                        next.get("textAppearance")
                            .unwrap()
                            .get("ai")
                            .unwrap()
                            .get("fontFamily")
                            .unwrap()
                            .as_str(),
                        Some("")
                    );
                    assert_eq!(
                        next.get("textAppearance")
                            .unwrap()
                            .get("user")
                            .unwrap()
                            .get("fontFamily")
                            .unwrap()
                            .as_str(),
                        Some("serif")
                    );
                    Ok(())
                },
            )
            .await;
        assert_eq!(removed.status, 200);
    }
}
