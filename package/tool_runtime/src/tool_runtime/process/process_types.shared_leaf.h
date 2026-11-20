#pragma once
// @shared-leaf-reason: Platform process readers and their tool result consumers share one passive result
// record for exit, output truncation and native error identity.
// @shared-leaf-alternatives: Separate result structs per leaf would duplicate the process outcome contract
// and require fragile conversions at each boundary; Public cannot own private native state.
#include <cstdint>
#include <optional>
#include <string>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail::process
{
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

} // namespace tool_runtime::detail::process
