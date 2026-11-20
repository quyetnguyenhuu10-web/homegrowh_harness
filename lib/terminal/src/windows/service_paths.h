#pragma once

#include <filesystem>

namespace terminal
{
    struct service_launch;
    namespace detail
    {
        struct trusted_service_paths
        {
            std::filesystem::path executable;
            std::filesystem::path workspace;
        };
        [[nodiscard]] trusted_service_paths resolve_trusted_service_paths(const service_launch& launch_config);
    }
}
