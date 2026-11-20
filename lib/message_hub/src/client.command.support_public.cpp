#include "client.command.support_public.h"
#if defined(_WIN32)
#include "windows/transport_write.h"
#elif defined(__linux__)
#include "linux/transport_write.h"
#endif
namespace message_hub::detail
{
Result<Frame> client_command(ClientState& state, Frame frame)
{
    std::uint64_t id;
    {
        std::lock_guard guard(state.mutex);
        if (!state.running)
        {
            if (state.read_error)
                return Result<Frame>::failure(*state.read_error);
            return Result<Frame>::failure(failure("command", "closed", "Connection is closed"));
        }
        id = state.next_request++;
    }
    frame.kind = FrameKind::command;
    frame.request_id = id;
#if defined(_WIN32)
    auto written = ::message_hub::detail::windows::transport_write(*state.transport, frame);
#elif defined(__linux__)
    auto written = ::message_hub::detail::linux_transport::transport_write(*state.transport, frame);
#endif
    if (!written.ok())
        return Result<Frame>::failure(*written.error);
    std::unique_lock guard(state.mutex);
    state.ready.wait(guard, [&] { return state.results.contains(id) || !state.running; });
    auto found = state.results.find(id);
    if (found == state.results.end())
    {
        if (state.read_error)
            return Result<Frame>::failure(*state.read_error);
        return Result<Frame>::failure(failure("command", "closed", "Connection closed before response"));
    }
    auto response = std::move(found->second);
    state.results.erase(found);
    if (!response.ok)
        return Result<Frame>::failure(
            response.error.value_or(failure("command", "protocol_error", "Missing remote error")));
    return Result<Frame>::success(std::move(response));
}
} // namespace message_hub::detail
