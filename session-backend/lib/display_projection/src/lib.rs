//! Root-owned pure durable-event display projection.
#[path = "."]
pub mod dependencies {
    pub mod error_contract;
    pub mod json_wire;
    pub mod retry_parser;
    pub mod tool_status_parser;
    pub mod text_transcript {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
        #[serde(rename_all = "lowercase")]
        pub enum TextChannel { Content, Reasoning }
    }
    pub mod tool_presentation_dispatcher {
        use super::json_wire::{WireText, WireValue as W};
        use sha2::{Digest, Sha256};
        // Exact JSON-array identity algorithm from the original dispatcher.
        pub fn tool_row_id(conversation: &WireText, send: &WireText, turn: &WireText, call: &WireText) -> String {
            let input = W::Array([conversation,send,turn,call].into_iter().map(|v|W::String(v.clone())).collect()).to_json();
            format!("tool-{:x}", Sha256::digest(input.as_bytes()))
        }
    }
}
pub mod display_projection;
