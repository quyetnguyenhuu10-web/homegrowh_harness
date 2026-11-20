# Computer Use CLI application adapter

Owns the existing Computer Use command parser, native toolcall/JSONL wire,
resident Message Hub and graphical registration lifecycle. The root multicall
dispatcher converts Windows argv and calls the public `<computer_use_cli>`
contract; this package does not import root executable implementation details.

`command.public.cpp` directly composes the Computer Use and Message Hub public
contracts. Its `VisualSession::start` and explicit cursor-refresh operations
retain the original locking and lifetime order. The independent
`visual_session.h/.cpp` leaf owns Win32 overlay process/file operations and
cleanup; its private native helpers are not another orchestration layer.

The stable `homegrowth::computer_use_v2_main` multicall entry remains in the
root dispatcher. Tool names, enum values, wire/error fields, registration,
cancellation and overlay asset location are unchanged. No deploy is performed.
