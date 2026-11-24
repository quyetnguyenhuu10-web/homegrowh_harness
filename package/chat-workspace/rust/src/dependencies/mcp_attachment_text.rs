//! Exact backend-only attachment text transform. The renderer's recovery
//! ledger and user-authored draft remain unchanged.
use crate::dependencies::json_wire::{WireText, WireValue as W};
pub fn attach_mcp_references(text: &WireText, mentions: &[(WireText, WireText)]) -> WireText {
    if mentions.is_empty() {
        return text.clone();
    }
    let mut out = text.utf16().into_owned();
    if !out.is_empty() {
        out.extend("\n\n".encode_utf16());
    }
    out.extend("Attached MCP servers (name and server ID):".encode_utf16());
    for (name, id) in mentions {
        let line = format!(
            "\n\n- name: {}; server_id: {}",
            W::String(name.clone()).to_json(),
            W::String(id.clone()).to_json()
        );
        out.extend(line.encode_utf16());
    }
    WireText::from_utf16(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn empty_and_exact_json_escaping() {
        assert_eq!(attach_mcp_references(&"a".into(), &[]), "a");
        assert_eq!(
            attach_mcp_references(&"".into(), &[("a\n\"".into(), "id".into())]),
            "Attached MCP servers (name and server ID):\n\n- name: \"a\\n\\\"\"; server_id: \"id\""
        );
    }
}
