#pragma once
#include "../process/setup_error.shared_leaf.h"

#include "../../access/permission.shared_leaf.h"

#include <cstddef>
#include <cstdint>
#include <system_error>

namespace sandbox::detail::filesystem::linux
{
landlock_error use_landlock(const std::vector<bound_permission>& permissions,
                            bool allow_pty_devices = false) noexcept;
} // namespace sandbox::detail::filesystem::linux
