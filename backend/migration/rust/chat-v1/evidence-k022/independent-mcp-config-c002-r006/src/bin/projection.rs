use hh_chat_backend::dependencies::mcp_config::{read, document_json};
use std::path::Path;
fn main() {
    let doc = read(Path::new("fixtures/read-date/mcp.toml")).expect("actual frozen read-date fixture");
    println!("{}", document_json(&doc));
}
