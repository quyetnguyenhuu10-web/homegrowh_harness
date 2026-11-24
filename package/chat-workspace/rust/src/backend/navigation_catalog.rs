//! Chat-owned projection of flat Root metadata onto local repository links.
//! Source filters unmatched IDs; the legacy equality assertion is stale.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue},
};
use std::collections::{HashMap, HashSet};

fn invalid(message: &str) -> WireHhError {
    HhError::new(
        "chat_workspace",
        "compose_chat_navigation_catalog",
        "validation_error",
        message,
    )
    .into()
}

fn text<'a>(row: &'a WireValue, field: &str) -> Option<&'a WireText> {
    row.get(field)?.as_text().filter(|t| t.as_str() != Some(""))
}

// ECMAScript TrimString whitespace, excluding U+0085 and U+180E.
fn nonblank(value: &WireText) -> bool {
    value.utf16().iter().any(|u| {
        !matches!(*u,
        0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a |
        0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
    })
}

pub fn compose_chat_navigation_catalog(
    flats: &WireValue,
    links: &WireValue,
) -> Result<WireValue, WireHhError> {
    let (Some(flats), Some(links)) = (flats.as_array(), links.as_array()) else {
        return Err(invalid(
            "Chat navigation expects flat conversations and repository links",
        ));
    };
    let mut by_id = HashMap::new();
    for link in links {
        let (Some(id), Some(path)) = (text(link, "conversationId"), text(link, "repositoryPath"))
        else {
            return Err(invalid(
                "Chat navigation contains invalid or duplicate repository links",
            ));
        };
        if by_id.contains_key(id) {
            return Err(invalid(
                "Chat navigation contains invalid or duplicate repository links",
            ));
        }
        let vendor = match link.get("chat_vendor") {
            None => None,
            Some(value) => Some(text(value, "extension_id").ok_or_else(|| {
                invalid("Chat navigation contains an invalid vendor association")
            })?),
        };
        by_id.insert(id, (path, vendor));
    }
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    for flat in flats {
        let (Some(id), Some(title)) = (
            text(flat, "id"),
            text(flat, "title").filter(|t| nonblank(t)),
        ) else {
            return Err(invalid(
                "Chat navigation contains invalid or duplicate flat conversations",
            ));
        };
        if !seen.insert(id) {
            return Err(invalid(
                "Chat navigation contains invalid or duplicate flat conversations",
            ));
        }
        if let Some((path, vendor)) = by_id.get(id) {
            let mut row = WireObject::new();
            row.insert("id".into(), WireValue::String(id.clone()));
            row.insert("title".into(), WireValue::String(title.clone()));
            row.insert("repositoryPath".into(), WireValue::String((*path).clone()));
            if let Some(vendor) = vendor {
                row.insert(
                    "chat_vendor".into(),
                    WireValue::Object(
                        [("extension_id".into(), WireValue::String((*vendor).clone()))]
                            .into_iter()
                            .collect(),
                    ),
                );
            }
            rows.push(WireValue::Object(row));
        }
    }
    Ok(WireValue::Array(rows))
}
