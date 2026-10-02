#pragma once

#include <sandbox>
#include "../error_schema.h"

namespace sandbox::detail
{
    inline void deliver_process_output(
        const process_request::output_sink& sink, std::string& collected, std::string_view chunk)
    {
        if (sink.write == nullptr)
        {
            collected.append(chunk);
            return;
        }
        auto delivered = sink.write(sink.context, chunk);
        if (delivered.error) throw_error(std::move(*delivered.error));
    }

    inline std::optional<std::string> next_process_input(
        const process_request& request, std::stop_token stop, bool& initial)
    {
        if (initial)
        {
            initial = false;
            return request.stdin_data;
        }
        if (stop.stop_requested() || request.stdin_source.next == nullptr) return std::nullopt;
        auto next = request.stdin_source.next(request.stdin_source.context, stop);
        if (next.error) throw_error(std::move(*next.error));
        return std::move(*next.value);
    }
}
