#include "client.command.support_public.h"
#include "transport_write.h"
namespace message_hub::detail {
Result<Frame> client_command(ClientState& state, Frame frame) {
    std::uint64_t id;
    {
        std::lock_guard guard(state.mutex);
        if (!state.running) {
            if (state.read_error) return Result<Frame>::failure(*state.read_error);
            return Result<Frame>::failure(failure("command", "closed", "Connection is closed"));
        }
        id = state.next_request++;
    }
    frame.kind = FrameKind::command;
    frame.request_id = id;
    auto written = transport_write(*state.transport, frame);
    if (!written.ok()) return Result<Frame>::failure(*written.error);
    std::unique_lock guard(state.mutex);
    state.ready.wait(guard, [&] { return state.results.contains(id) || !state.running; });
    auto found = state.results.find(id);
    if (found == state.results.end()) {
        if (state.read_error) return Result<Frame>::failure(*state.read_error);
        return Result<Frame>::failure(failure("command", "closed", "Connection closed before response"));
    }
    auto response = std::move(found->second);
    state.results.erase(found);
    if (!response.ok)
        return Result<Frame>::failure(response.error.value_or(
            failure("command", "protocol_error", "Missing remote error")));
    return Result<Frame>::success(std::move(response));
}
}
