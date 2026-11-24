//! Local filesystem validation for workspace consent. Native remains the grant
//! authority; a canonical path is never a grant or a permission receipt.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue},
};
use serde_json::json;
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};

fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
        '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn absolute(path: &Path) -> bool {
    // Node win32.isAbsolute includes drive-less rooted paths.
    if cfg!(windows) {
        path.has_root()
    } else {
        path.is_absolute()
    }
}

fn resolve(path: &Path) -> io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if normalized.file_name().is_some() {
                    normalized.pop();
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Ok(normalized)
}

#[cfg(windows)]
fn canonical_wire_path(path: &Path) -> WireText {
    use std::os::windows::ffi::OsStrExt;
    let raw: Vec<u16> = path.as_os_str().encode_wide().collect();
    let unc: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
    let prefix: Vec<u16> = r"\\?\".encode_utf16().collect();
    let units = if raw.starts_with(&unc) {
        let mut output = vec![92, 92];
        output.extend_from_slice(&raw[unc.len()..]);
        output
    } else if raw.starts_with(&prefix) && raw.get(prefix.len() + 1) == Some(&58) {
        raw[prefix.len()..].to_vec()
    } else {
        raw
    };
    WireText::from_utf16(units)
}

#[cfg(not(windows))]
fn canonical_wire_path(path: &Path) -> WireText {
    // Node fs.realpath defaults to UTF-8 decoding.
    path.to_string_lossy().as_ref().into()
}

fn failure(
    cause: &io::Error,
    api: &str,
    actual: &Path,
    path: &str,
    workspace: &str,
) -> WireHhError {
    let mut error = HhError::from_std_error("desktop_session", "workspace_access", cause);
    error.data.push(json!({"path":path,"workspace":workspace}));
    error
        .data
        .push(json!({"api":api,"actual_path":actual.to_string_lossy()}));
    error.into()
}

fn missing_candidate(cause: &io::Error) -> bool {
    matches!(
        cause.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}

/// A null selection is an invalid candidate, not evidence of denial or grant.
/// Real I/O failures carry the actual failing path, API and OS error code.
pub fn external_workspace_directory(
    path: &WireValue,
    current_workspace: &str,
) -> Result<Option<WireText>, WireHhError> {
    let Some(path) = path.as_str() else {
        return Ok(None);
    };
    if path.is_empty()
        || path.trim_matches(js_whitespace) != path
        || path.contains('\0')
        || !absolute(Path::new(path))
        || !absolute(Path::new(current_workspace))
    {
        return Ok(None);
    }
    let err = |cause: &io::Error, api, actual: &Path| {
        failure(cause, api, actual, path, current_workspace)
    };
    let candidate_path =
        resolve(Path::new(path)).map_err(|e| err(&e, "resolve", Path::new(path)))?;
    let workspace_path = resolve(Path::new(current_workspace))
        .map_err(|e| err(&e, "resolve", Path::new(current_workspace)))?;
    let candidate = fs::canonicalize(&candidate_path);
    // Both paths must be resolvable before any success. Do not mistake a
    // failure on current_workspace for an invalid candidate.
    let workspace = fs::canonicalize(&workspace_path);
    let canonical = match candidate {
        Ok(value) => value,
        Err(cause) if missing_candidate(&cause) => return Ok(None),
        Err(cause) => return Err(err(&cause, "realpath", &candidate_path)),
    };
    workspace.map_err(|e| {
        // The original JS compares the failing resolved path, not the role.
        err(&e, "realpath", &workspace_path)
    })?;
    if canonical.parent().is_none() {
        return Ok(None);
    }
    match fs::metadata(&canonical) {
        Ok(entry) if entry.is_dir() => Ok(Some(canonical_wire_path(&canonical))),
        Ok(_) => Ok(None),
        Err(cause)
            if missing_candidate(&cause)
                && canonical_wire_path(&canonical) == canonical_wire_path(&candidate_path) =>
        {
            Ok(None)
        }
        Err(cause) => Err(err(&cause, "stat", &canonical)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "hh-chat-dir-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&root).unwrap();
            Self(root)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn value(path: &Path) -> WireValue {
        WireValue::String(path.to_str().unwrap().into())
    }

    #[test]
    fn real_directory_validation_without_grant_inference() {
        let fixture = Fixture::new();
        let current = fixture.0.join("current");
        let external = fixture.0.join("external");
        fs::create_dir(&current).unwrap();
        fs::create_dir(&external).unwrap();
        let current_text = current.to_str().unwrap();
        for path in [&current, &external] {
            let actual = external_workspace_directory(&value(path), current_text)
                .unwrap()
                .unwrap();
            assert_eq!(
                actual,
                canonical_wire_path(&fs::canonicalize(path).unwrap())
            );
        }
        let file = fixture.0.join("file");
        fs::write(&file, b"file").unwrap();
        for path in [file, fixture.0.join("missing")] {
            assert!(
                external_workspace_directory(&value(&path), current_text)
                    .unwrap()
                    .is_none()
            );
        }
        let root = current.ancestors().last().unwrap();
        assert!(
            external_workspace_directory(&value(root), current_text)
                .unwrap()
                .is_none()
        );
        let bad = fixture.0.join("absent-workspace");
        let err =
            external_workspace_directory(&value(&external), bad.to_str().unwrap()).unwrap_err();
        assert_eq!(err.operation.as_str(), Some("workspace_access"));
        assert_eq!(err.kind.as_str(), Some("system_error"));
    }

    #[test]
    fn malformed_selection_is_null_before_io() {
        for input in [
            "",
            "relative/path",
            " /absolute",
            "/absolute\u{0000}tail",
            "\u{feff}/absolute",
        ] {
            let value = WireValue::String(input.into());
            assert!(
                external_workspace_directory(&value, "relative")
                    .unwrap()
                    .is_none()
            );
        }
        assert!(
            external_workspace_directory(&WireValue::Null, "relative")
                .unwrap()
                .is_none()
        );
    }
}
