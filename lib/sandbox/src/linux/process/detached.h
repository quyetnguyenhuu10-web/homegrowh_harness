#pragma once

#include <sandbox>

namespace sandbox::detail::process::linux
{
    Result<detached_process_info> launch_detached(const detached_process_request& request);
}
