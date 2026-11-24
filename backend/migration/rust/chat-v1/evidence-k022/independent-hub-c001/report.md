# Independent Hub wire verification C001 — K022

Verdict: **FAIL strict differential, 156/162**. Actual C++ source codec and actual Rust crate API were executed. No candidate edit or acceptance.

- 149/149 frozen raw input decode/re-encode cases matched exactly (including malformed inputs).
- 7/13 separately constructed encode cases matched exactly. Across all cases, 44/44 successful bodies match byte-for-byte, 118/118 failures agree in rejection, and 112/118 failure envelopes match exactly. Six differences are the encoder error message only.
- 11/11 pre/post SHA-256 pins matched; candidate E08005D5D57BB6453E057D933EF8D7D3E0D1A03C96F2C6AB623C8C51B06E2AC9, C++ implementation A6C71FEC6F7005FCA3E6D162131A028DE81C3E61F65EA63C6DBC101D49A0548C. See pre.sha256, post.sha256.
- Actual C++ original binary_codec_test.cpp compiled and ran successfully. Independent oracle compiled and ran successfully. Rust harness build/run succeeded after one retry, separate target-independent; initial cargo exit 101 caused by OS error 5 launching rustc (toml_datetime), preserved in cargo-build-initial.log. Second build offline --locked -j 1 exit 0, Rust harness exit 0. Comparator exit 1.

| Input | Original C++ message | Rust message |
|---|---|---|
| Oversize text | Text too large | Binary field exceeds limit |
| Oversize payload | Payload too large | Binary field exceeds limit |
| Oversize diagnostic array | Error array exceeds limit | Error collection exceeds limit |
| Oversize diagnostic object | Error object exceeds limit | Error collection exceeds limit |
| Excess error data count | Too many error diagnostics or causes | Error collection exceeds limit |
| Excess error cause count | Too many error diagnostics or causes | Error collection exceeds limit |

All six envelopes retain source=message_hub, operation=encode_frame, type=protocol_error, data=[], causes=[]. Actual difference rows in strict-diff.json; no normalization used. C++ and Rust output lines in oracle.tsv and rust.tsv. These contain actual reencoded body bytes or the actual six error fields (data and causes counts are zero in the observed codec failures).

Scope includes all defined kind/operation combinations, raw bytes (including malformed UTF-8), signed and unsigned boundary integers, float bit patterns, nested data and causes, duplicate map keys, truncations, invalid tags/flags/version, excessive size/count/depth. The original API's encoded body has no outer length prefix; transport prefix, Hub channel/client/receipt, JSON conversion, terminal adapter and Native/Root execution are outside this verdict. No source oracle simulated.

Case freeze: raw-cases.tsv and encode-cases.txt pinned before current-turn candidate inspection. Earlier turn incidental candidate exposure while adapting adjacent terminal modules is disclosed; verifier was not an author of this codec, but not blind. Named encode cases frozen; exact semantic constructors authored after current-turn read. C++ initial array-limit fixture accidentally selected vector assignment instead of a single array diagnostic; fixed by explicit DataValue construction, initial executable/output retained. Initial original-test launch attempted before executable was built (tool exit 1); actual compile and run then passed. No prior evidence edited. No production data, Root implementation, commit or business polling.

Commands: clang++ -std=c++20 -O0 with original message_hub include/src paths, oracle.cpp and wire_frame.shared_leaf.cpp, output oracle.exe; same command for original binary_codec_test.cpp; Cargo path-dependent actual crate harness with CARGO_TARGET_DIR=target-independent, cargo build --offline --locked -j 1 --manifest-path Cargo.toml; run both oracle.exe and independent-hub-c001.exe with raw-cases.tsv encode-cases.txt; compare.ps1. Hashes: evidence.sha256.
