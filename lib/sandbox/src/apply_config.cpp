#include "apply_config.h"

#include <registry.h>

#include <iterator>
#include <utility>

namespace sandbox::detail
{
    const std::vector<filesystem_config>& config_access::filesystem(
        const sandbox::config& config) noexcept
    {
        return config.filesystem_;
    }

    network_access config_access::network(
        const sandbox::config& config) noexcept
    {
        return config.network_.value_or(network_access::none);
    }

    applied_config apply_config(
        const sandbox::config& config,
        registry_mode mode)
    {
        if (config.error())
        {
            applied_config applied;
            applied.results.final_error = *config.error();
            return applied;
        }
        const auto& filesystem = config_access::filesystem(config);
        std::vector<registry_request> requests;
        requests.reserve(filesystem.size());
        for (const filesystem_config& item : filesystem)
        {
            requests.push_back({
                item.path,
                item.access == filesystem_access::read_only
                    ? permission::read_only
                    : permission::read_write,
            });
        }

        applied_config applied;
        applied.filesystem_count = requests.size();
        applied.filesystem = registry(requests, mode);
        applied.results.final_error = std::move(applied.filesystem.final_error);
        applied.results.path_errors.reserve(applied.filesystem.path_errors.size());
        for (registry_path_error& item : applied.filesystem.path_errors)
        {
            applied.results.path_errors.push_back({
                std::move(item.path),
                std::move(item.error),
            });
        }
        applied.network = config_access::network(config);
        return applied;
    }

    applied_config apply_process_config(
        const sandbox::process_request& request)
    {
        applied_config runtime = apply_config(
            request.runtime_config,
            request.runtime_registry_mode);
        if (runtime.results.final_error
            || runtime.filesystem.permissions.size()
                != runtime.filesystem_count)
        {
            return runtime;
        }

        applied_config caller = apply_config(
            request.config,
            request.workspace_registry_mode);
        if (caller.results.final_error
            || caller.filesystem.permissions.size()
                != caller.filesystem_count)
        {
            caller.filesystem.permissions.insert(
                caller.filesystem.permissions.begin(),
                std::make_move_iterator(runtime.filesystem.permissions.begin()),
                std::make_move_iterator(runtime.filesystem.permissions.end()));
            caller.filesystem_count += runtime.filesystem_count;
            return caller;
        }

        runtime.filesystem.permissions.insert(
            runtime.filesystem.permissions.end(),
            std::make_move_iterator(caller.filesystem.permissions.begin()),
            std::make_move_iterator(caller.filesystem.permissions.end()));
        runtime.filesystem_count += caller.filesystem_count;
        runtime.network = caller.network == network_access::internet_client
            ? caller.network
            : runtime.network;
        return runtime;
    }
}

