#include <terminal>

#include "../error.shared_leaf.h"
#include "service_paths.h"
#include "service_process.h"
#include "service_ready.h"

namespace terminal
{
    std::uint32_t launch_service(const service_launch& launch_config)
    {
        try
        {
            const auto paths = detail::resolve_trusted_service_paths(launch_config);
            return detail::launch_trusted_process(launch_config, paths.executable, paths.workspace);
        }
        catch (const std::exception& error)
        {
            throw ErrorException(detail::capture("launch_service", error));
        }
    }

    std::uint32_t signal_service_ready(std::uint64_t inherited_event)
    {
        return detail::mark_service_ready(inherited_event);
    }
}
