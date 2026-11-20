#pragma once

#include <sandbox>

#include "native_resource.shared_leaf.h"

namespace sandbox::detail::process::windows
{
[[nodiscard]] Result<unique_handle> create_process_job();

[[nodiscard]] Result<void> assign_process_to_job(HANDLE job, HANDLE process_handle);
} // namespace sandbox::detail::process::windows
