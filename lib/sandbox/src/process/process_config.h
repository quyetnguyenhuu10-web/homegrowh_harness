#pragma once

#include <sandbox>
#include "../access/registry.h"

#include "access/bound_permission.h"

namespace sandbox::detail
{
    struct process_config
    {
        std::vector<bound_permission> filesystem;
        network_access network = network_access::none;
    };

    struct config_access
    {
        static const std::vector<filesystem_config>& filesystem(const sandbox::config& config) noexcept;
    };

    // Select only access resources already bound by the caller. This never
    // derives identities, registers paths, or applies permissions.
    process_config use_process_config(const process_request& request);
}
