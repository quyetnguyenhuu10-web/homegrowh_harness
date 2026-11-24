# K022 Rust Message Hub wire repair R001
Verdict: strict differential rerun PASS 162/162 (previous C001 156/162 FAIL), no normalization. Author rerun of independent frozen cases, not a new independent certification.
Source unchanged: A6C71FEC6F7005FCA3E6D162131A028DE81C3E61F65EA63C6DBC101D49A0548C.
Candidate: 3B22B5DF264E60D3CA317A7E781F761077EF6E456C7939EB93C038AF889A88C1.
Original 11/11 pins verified before edit; updated 11/11 pins stable during rerun. Reused frozen fixtures, comparator and actual C++ oracle executable; fresh oracle execution hash identical to previous oracle.tsv; actual Rust crate rebuilt with original isolated build cache. Previous C001 result retained.
Six encoder messages repaired; text vs payload, array vs object, combined diagnostics/causes count. Aggregate overflow preserves native validation precedence with bounded retained output. Decoder reads both header fields before validating enums.
Unit codec tests 6/6 PASS (three new regressions). Installed native direct wire and receipts test PASS, executable hash unchanged (see logs). No production or C++ edits, no commits. No full workspace suite rerun. Native server polling, channel concurrency/cancellation, JSON conversion and Terminal/Root live integration remain outside this repair verdict.
