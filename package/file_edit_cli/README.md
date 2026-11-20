# File edit CLI adapter

Owns the unchanged standalone `edit_file` command-line/stdin envelope and its
multicall entry object. It composes only the public `<fsystem>` API; native edit
transactions and resource ownership stay in `lib/filesystems`.

The executable target/name, CLI flags, JSON schemas, exit behavior and multicall
compile definitions are unchanged. Root CMake builds this application after the
filesystem library and stages the same `edit_file` target.
