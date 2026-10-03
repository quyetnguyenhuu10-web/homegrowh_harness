#include "process_config.h"
#include "../access/permission_resource.h"
#include "../error/error_schema.h"

namespace sandbox::detail
{
    const std::vector<filesystem_config>& config_access::filesystem(const sandbox::config& config) noexcept
    {
        return config.filesystem_;
    }

    namespace
    {
        void select_permissions(process_config& selected, const sandbox::config& config)
        {
            for (const auto& item : config_access::filesystem(config))
            {
                if (item.resource)
                {
                    selected.filesystem.push_back({
                        item.resource->path,
                        item.access,
                        item.resource->sid,
                        item.resource});
                }
            }
        }
    }

    process_config use_process_config(const process_request& request)
    {
        process_config selected;
        select_permissions(selected, request.runtime_config);
        select_permissions(selected, request.config);
        selected.network = request.network;
        return selected;
    }
}
