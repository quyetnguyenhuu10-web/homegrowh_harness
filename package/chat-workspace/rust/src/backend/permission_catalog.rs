//! Read the Chat-local runtime configuration once and project its permission
//! choices. Session/Native still own validation and enforcement of grants.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireValue},
};
use serde_json::json;
use std::{fs, path::Path};

fn invalid(message: &str) -> WireHhError {
    HhError::new("desktop", "configuration", "protocol_error", message).into()
}

fn parse_options(text: &str, path: &Path) -> Result<WireValue, WireHhError> {
    let config = text.parse::<toml::Table>().map_err(|cause| {
        let mut error = HhError::from_std_error("chat_workspace", "configuration", &cause);
        error.data.push(
            json!({"api":"toml::Table::from_str","path":path.to_string_lossy(),
            "span":cause.span().map(|range| [range.start,range.end])}),
        );
        WireHhError::from(error)
    })?;
    let shape_error = || invalid("runtimev2 requires network_access choices");
    if !config
        .get("version")
        .is_some_and(|v| v.as_integer() == Some(2) || v.as_float() == Some(2.0))
    {
        return Err(shape_error());
    }
    let networks = config
        .get("permissions")
        .and_then(toml::Value::as_table)
        .and_then(|permissions| permissions.get("network_access"))
        .and_then(toml::Value::as_array)
        .ok_or_else(shape_error)?;
    if networks.is_empty() {
        return Err(invalid("Invalid network_access choices"));
    }
    let mut seen = std::collections::HashSet::new();
    let mut choices = Vec::new();
    for value in networks {
        let network = value
            .as_str()
            .filter(|v| matches!(*v, "none" | "internet_client"))
            .filter(|v| seen.insert(*v))
            .ok_or_else(|| invalid("Invalid network_access choices"))?;
        let choice: WireObject = [
            ("id".into(), WireValue::String(network.into())),
            (
                "filesystem_access".into(),
                WireValue::String("read_write".into()),
            ),
            ("network_access".into(), WireValue::String(network.into())),
        ]
        .into_iter()
        .collect();
        choices.push(WireValue::Object(choice));
    }
    Ok(WireValue::Array(choices))
}

/// The caller supplies the trusted configuration path; no grants are created.
pub fn read_workspace_permission_options(runtime_path: &Path) -> Result<WireValue, WireHhError> {
    let bytes = fs::read(runtime_path).map_err(|cause| {
        let mut error = HhError::from_std_error("chat_workspace", "configuration", &cause);
        error
            .data
            .push(json!({"api":"read","path":runtime_path.to_string_lossy()}));
        WireHhError::from(error)
    })?;
    // Node readFile(..., "utf8") replaces malformed sequences.
    parse_options(&String::from_utf8_lossy(&bytes), runtime_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_order_and_exact_wire_shape() {
        for (input, expected) in [
            (
                r#"["none","internet_client"]"#,
                r#"[{"id":"none","filesystem_access":"read_write","network_access":"none"},{"id":"internet_client","filesystem_access":"read_write","network_access":"internet_client"}]"#,
            ),
            (
                r#"["internet_client","none"]"#,
                r#"[{"id":"internet_client","filesystem_access":"read_write","network_access":"internet_client"},{"id":"none","filesystem_access":"read_write","network_access":"none"}]"#,
            ),
            (
                r#"["none"]"#,
                r#"[{"id":"none","filesystem_access":"read_write","network_access":"none"}]"#,
            ),
        ] {
            let config = format!("version=2\n[permissions]\nnetwork_access={input}\n");
            assert_eq!(
                parse_options(&config, Path::new("test.toml"))
                    .unwrap()
                    .to_json(),
                expected
            );
        }
    }

    #[test]
    fn rejects_shape_and_invalid_choices() {
        for input in [
            "version=1\n[permissions]\nnetwork_access=['none']",
            "version=2",
            "version=2\n[permissions]\nnetwork_access='none'",
        ] {
            let err = parse_options(input, Path::new("test.toml")).unwrap_err();
            assert_eq!(
                err.message.as_str(),
                Some("runtimev2 requires network_access choices")
            );
        }
        for choices in ["[]", "['none','none']", "['NONE']", "[1]"] {
            let input = format!("version=2\n[permissions]\nnetwork_access={choices}");
            let err = parse_options(&input, Path::new("test.toml")).unwrap_err();
            assert_eq!(err.message.as_str(), Some("Invalid network_access choices"));
        }
        let error = parse_options("version=[", Path::new("test.toml")).unwrap_err();
        assert_eq!(error.kind.as_str(), Some("exception"));
        assert!(!error.data.is_empty());
    }

    #[test]
    fn reads_real_file_and_preserves_missing_io_error() {
        let dir = std::env::temp_dir().join(format!("hh-chat-permission-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("runtime.toml");
        let missing = read_workspace_permission_options(&path).unwrap_err();
        assert_eq!(missing.kind.as_str(), Some("system_error"));
        fs::write(&path, "version=2\n[permissions]\nnetwork_access=['none']").unwrap();
        let result = read_workspace_permission_options(&path);
        fs::remove_file(&path).unwrap();
        fs::remove_dir(&dir).unwrap();
        assert_eq!(result.unwrap().as_array().unwrap().len(), 1);
    }
}
