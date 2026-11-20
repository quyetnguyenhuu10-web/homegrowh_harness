"""Keep Computer Use independent of the Terminal IPC transport."""

from pathlib import Path

root = Path(__file__).resolve().parents[2]
computer_service = (root / "package/computer_use_cli/src/command.public.cpp").read_text(encoding="utf-8")
session_client = (root / "package/sessions_v2/src/tool/computer_resident.cpp").read_text(encoding="utf-8")
terminal_broker = (root / "package/sessions_v2/src/tool/terminal/broker.cpp").read_text(encoding="utf-8")
terminal_daemon = (root / "package/sessions_v2/executable/terminal_runtime/main.cpp").read_text(encoding="utf-8")

for filename, source in (("Computer Use service", computer_service),
                         ("Computer Use Session client", session_client)):
    assert "#include <message_hub/message_hub.h>" in source, filename
    assert "message_hub::Client::connect" in source, filename
    assert "terminal::channel" not in source, filename
    assert "terminal::request" not in source, filename
    assert "#include <terminal>" not in source, filename

assert "message_hub::Server" in computer_service
assert "message_hub::Server" in terminal_daemon
assert "message_hub::Client::connect" in terminal_broker
assert "terminal::channel" not in terminal_broker + terminal_daemon
print("Computer Use and Terminal V2 use independent Message Hub transports PASS")
