#pragma once

// @shared-leaf-reason: The Windows pipe worker and Linux pipe worker independently
// must obey the exact same caller-owned output sink and stdin-source callbacks;
// this is a stateless, inline stream adapter, not a process lifecycle operation.
// @shared-leaf-alternatives: Duplicating the callback/initial-chunk policy in
// OS workers would make one side diverge, while Public injection cannot replace
// an inline primitive consumed inside each native process I/O thread.

#include <sandbox>

#include <optional>
#include <stop_token>
#include <string>
#include <string_view>
#include <utility>

namespace sandbox::detail
{
inline Result<void> deliver_process_output(const process_request::output_sink& sink, std::string& collected,
                                           std::string_view chunk)
{
    if (sink.write == nullptr)
    {
        collected.append(chunk);
        return Result<void>::success();
    }
    auto delivered = sink.write(sink.context, chunk);
    if (delivered.error)
        return Result<void>::failure(std::move(*delivered.error));
    return Result<void>::success();
}

inline Result<std::optional<std::string>> next_process_input(const process_request& request,
                                                             std::stop_token stop, bool& initial)
{
    if (initial)
    {
        initial = false;
        std::optional<std::string> value = request.stdin_data;
        return Result<std::optional<std::string>>::success(std::move(value));
    }
    if (stop.stop_requested() || request.stdin_source.next == nullptr)
    {
        std::optional<std::string> value;
        return Result<std::optional<std::string>>::success(std::move(value));
    }
    auto next = request.stdin_source.next(request.stdin_source.context, stop);
    if (next.error)
        return Result<std::optional<std::string>>::failure(std::move(*next.error));
    return Result<std::optional<std::string>>::success(std::move(*next.value));
}
} // namespace sandbox::detail
