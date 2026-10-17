#pragma once
#include <cstdint>
#include <optional>
#include <string>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail::process {
    struct result
    {
        bool started = false;
        bool timed_out = false;
        bool stdout_truncated = false;
        bool stderr_truncated = false;
        std::int64_t exit_code = -1;
        std::optional<Error> error;
        std::string stdout_text;
        std::string stderr_text;
    };

}
