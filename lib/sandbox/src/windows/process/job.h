#pragma once

#include <sandbox>

#include "raii.h"

namespace sandbox::detail::process::windows
{
    [[nodiscard]] Result<unique_handle> create_process_job();

    [[nodiscard]] Result<void> assign_process_to_job(HANDLE job, HANDLE process);
}
