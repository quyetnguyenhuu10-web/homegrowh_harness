//! Chat-local path authorization for the physical terminal owner.
//! Does not create logs or grant a filesystem capability.
use super::repository_store::RepositoryLink;
use crate::dependencies::error_contract::{HhError, WireHhError};
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};
type R<T> = Result<T, WireHhError>;
fn fault(message: &str, id: Option<&str>) -> WireHhError {
    let mut e: WireHhError = HhError::new(
        "chat_workspace",
        "executor_terminal_logs",
        "validation_error",
        message,
    )
    .into();
    if let Some(id) = id {
        e.data.push(serde_json::json!({"conversationId":id}).into());
    }
    e
}
fn io_fault(api: &str, path: &Path, c: &io::Error) -> WireHhError {
    let mut e: WireHhError =
        HhError::from_std_error("chat_workspace", "executor_terminal_logs", c).into();
    e.data
        .push(serde_json::json!({"api":api,"path":path}).into());
    e
}
fn resolve(p: &Path) -> R<PathBuf> {
    let abs = std::path::absolute(p).map_err(|c| io_fault("resolve", p, &c))?;
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if out.file_name().is_some() {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    Ok(out)
}
fn path_text(p: &Path) -> String {
    let s = p.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(s) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{s}").to_lowercase();
        }
        if let Some(s) = s.strip_prefix(r"\\?\") {
            return s.to_lowercase();
        }
        return s.to_lowercase();
    }
    #[cfg(not(windows))]
    {
        s.into_owned()
    }
}
fn same(a: &Path, b: &Path) -> bool {
    path_text(a) == path_text(b)
}
fn valid_id(id: &str) -> bool {
    let mut chars = id.bytes();
    id.len() <= 160
        && chars.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && chars.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
pub fn resolve_chat_terminal_directory(root: &Path, id: &str, link: &RepositoryLink) -> R<PathBuf> {
    if !root.is_absolute() || !valid_id(id) || !link.model_directory.is_absolute() {
        return Err(fault("Invalid Chat-local terminal log owner", None));
    }
    let root = resolve(root)?;
    let dir = resolve(&root.join(id))?;
    if !same(&resolve(&link.model_directory)?, &dir)
        || dir.parent().is_none_or(|p| !same(p, &root))
        || same(&dir, &root)
    {
        return Err(fault(
            "Conversation terminal log path escapes Chat Workspace storage",
            Some(id),
        ));
    }
    let rm = fs::symlink_metadata(&root).map_err(|c| io_fault("lstat", &root, &c))?;
    let dm = fs::symlink_metadata(&dir).map_err(|c| io_fault("lstat", &dir, &c))?;
    let rp = fs::canonicalize(&root).map_err(|c| io_fault("realpath", &root, &c))?;
    let dp = fs::canonicalize(&dir).map_err(|c| io_fault("realpath", &dir, &c))?;
    if !rm.is_dir()
        || rm.file_type().is_symlink()
        || !dm.is_dir()
        || dm.file_type().is_symlink()
        || !same(&rp, &root)
        || !same(&dp, &dir)
        || dp.parent().is_none_or(|p| !same(p, &rp))
    {
        return Err(fault(
            "Chat terminal log owner contains a redirected directory",
            Some(id),
        ));
    }
    let logs = dir.join("terminal_logs");
    match fs::symlink_metadata(&logs) {
        Ok(m) => {
            if !m.is_dir() || m.file_type().is_symlink() {
                return Err(fault(
                    "Chat terminal_logs is not a local directory",
                    Some(id),
                ));
            }
            let actual = fs::canonicalize(&logs).map_err(|c| io_fault("realpath", &logs, &c))?;
            if !same(&actual, &logs) {
                return Err(fault(
                    "Chat terminal_logs is not a local directory",
                    Some(id),
                ));
            }
        }
        Err(c) if c.kind() == io::ErrorKind::NotFound => {}
        Err(c) => return Err(io_fault("lstat", &logs, &c)),
    }
    Ok(dir)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn real_link_directory_no_implicit_creation() {
        let root = std::env::temp_dir().join(format!("hh-terminal-dir-{}", uuid::Uuid::new_v4()));
        let directory = root.join("id");
        fs::create_dir_all(&directory).unwrap();
        let mut link = RepositoryLink {
            conversation_id: "id".into(),
            repository_path: root.clone(),
            repository_file: directory.join("repo.json"),
            model_directory: directory.clone(),
            chat_vendor_extension_id: None,
        };
        assert_eq!(
            resolve_chat_terminal_directory(&root, "id", &link).unwrap(),
            directory
        );
        let logs = directory.join("terminal_logs");
        assert!(!logs.exists());
        fs::write(&logs, b"x").unwrap();
        assert!(resolve_chat_terminal_directory(&root, "id", &link).is_err());
        fs::remove_file(logs).unwrap();
        link.model_directory = root.clone();
        assert!(resolve_chat_terminal_directory(&root, "id", &link).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
