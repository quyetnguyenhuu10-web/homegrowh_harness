#include "process_config.h"
#include "permission_resource.h"
#include "error_schema.h"

#if defined(_WIN32)
#include "window/identity.h"
#endif

namespace sandbox::detail
{
    const std::vector<filesystem_config>& config_access::filesystem(const sandbox::config& config) noexcept
    {
        return config.filesystem_;
    }

    network_access config_access::network(const sandbox::config& config) noexcept
    {
        return config.network_.value_or(network_access::none);
    }

    namespace
    {
        void select_permissions(process_config& selected, const sandbox::config& config)
        {
            if (config.error()) throw_error(Error(*config.error()));
            for (const auto& item : config_access::filesystem(config))
            {
                const auto access = item.access == filesystem_access::read_only
                    ? permission::read_only : permission::read_write;
#if defined(_WIN32)
                if (item.resource)
                    selected.filesystem.push_back({item.resource->path, access, item.resource->sid, item.resource});
                else
                {
                    // Deriving an identity does not inspect or grant any ACL.
                    std::error_code code;
                    auto path = std::filesystem::absolute(item.path, code);
                    if (code) throw_error(make_system_error("std::filesystem::absolute", code, item.path));
                    path = path.lexically_normal();
                    auto identity = filesystem::windows::derive_capability_identity(path, access);
                    selected.filesystem.push_back({std::move(path), access, std::move(identity.sid_string), {}});
                }
#elif defined(__linux__)
                // Unbound config contributes no grants and no status error.
                if (item.resource)
                    selected.filesystem.push_back({item.resource->path, access, {}, item.resource});
#endif
            }
            if (config_access::network(config) == network_access::internet_client)
                selected.network = network_access::internet_client;
        }
    }

    process_config use_process_config(const process_request& request)
    {
        process_config selected;
        select_permissions(selected, request.runtime_config);
        select_permissions(selected, request.config);
        return selected;
    }
}
