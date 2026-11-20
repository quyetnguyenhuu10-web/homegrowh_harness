#pragma once

#include <cstdint>
#include <filesystem>

namespace terminal
{
    struct service_launch;
    namespace detail
    {
        [[nodiscard]] std::uint32_t launch_trusted_process(const service_launch& launch_config,
            const std::filesystem::path& executable, const std::filesystem::path& workspace);
    }
}
