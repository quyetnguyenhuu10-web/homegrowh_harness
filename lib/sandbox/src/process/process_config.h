#pragma once

#include <sandbox>
#include <sandbox>

#include "access/permission.shared_leaf.h"

namespace sandbox::detail
{
struct config_access
{
    static const std::vector<filesystem_config>& filesystem(const sandbox::config& config) noexcept;
};

// Select only access resources already bound by the caller. This never
// derives identities, registers paths, or applies permissions.
process_config use_process_config(const process_request& request);
} // namespace sandbox::detail
