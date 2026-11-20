#pragma once
#include "setup_error.shared_leaf.h"

#include <sandbox>

#include <cstdint>

namespace sandbox::detail::process::linux
{
[[nodiscard]] network_error apply_network_policy(network_access access) noexcept;
}
