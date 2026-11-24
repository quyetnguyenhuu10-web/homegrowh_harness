//! Pure vendor-scoped query over the caller-owned catalog. No path access.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue},
};

fn nonblank(value: &WireText) -> bool {
    value.utf16().iter().any(|u| {
        !matches!(*u,
        0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a |
        0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
    })
}

fn valid_extension(value: &str) -> bool {
    let mut bytes = value.bytes();
    value.len() <= 80
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn path_key(value: &WireText, windows: bool) -> Vec<u16> {
    let mut units = value.utf16().into_owned();
    for unit in &mut units {
        if *unit == 92 {
            *unit = 47;
        }
    }
    while units.last() == Some(&47) {
        units.pop();
    }
    if !windows {
        return units;
    }
    // A lone surrogate is an uncased, non-case-ignorable boundary. Preserve
    // it exactly while applying Unicode lowercase to contiguous scalar runs.
    let mut result = Vec::new();
    let mut run = String::new();
    for ch in char::decode_utf16(units) {
        match ch {
            Ok(ch) => run.push(ch),
            Err(unit) => {
                result.extend(run.to_lowercase().encode_utf16());
                run.clear();
                result.push(unit.unpaired_surrogate());
            }
        }
    }
    result.extend(run.to_lowercase().encode_utf16());
    result
}

pub fn query_vendor_conversations(
    conversations: &[WireValue],
    input: &WireValue,
) -> Result<WireValue, WireHhError> {
    query_vendor_conversations_for_platform(conversations, input, cfg!(windows))
}

/// Explicit platform seam for deterministic Windows and POSIX query tests.
/// The caller supplies typed catalog rows; the query retains all fields.
pub fn query_vendor_conversations_for_platform(
    conversations: &[WireValue],
    input: &WireValue,
    windows: bool,
) -> Result<WireValue, WireHhError> {
    let invalid = || {
        let mut error: WireHhError = HhError::new(
            "conversation_list",
            "query_vendor_conversations",
            "validation_error",
            "Invalid vendor conversation query",
        )
        .into();
        error.data.push(input.clone());
        error
    };
    let extension = input
        .get("extensionId")
        .and_then(WireValue::as_str)
        .filter(|value| valid_extension(value))
        .ok_or_else(&invalid)?;
    let path = match input.get("repositoryPath") {
        None => None,
        Some(value) => Some(path_key(
            value
                .as_text()
                .filter(|t| nonblank(t))
                .ok_or_else(&invalid)?,
            windows,
        )),
    };
    Ok(WireValue::Array(
        conversations
            .iter()
            .filter(|row| {
                row.get("chat_vendor")
                    .and_then(|v| v.get("extension_id"))
                    .and_then(WireValue::as_str)
                    == Some(extension)
                    && path.as_ref().is_none_or(|key| {
                        row.get("repositoryPath")
                            .and_then(WireValue::as_text)
                            .is_some_and(|p| path_key(p, windows) == *key)
                    })
            })
            .cloned()
            .collect(),
    ))
}
