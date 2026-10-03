#pragma once

#include <sandbox>
#include <registry.h>

namespace sandbox::detail
{
    struct process_permission
    {
        std::filesystem::path path;
        permission access = permission::read_only;
        std::wstring sid;
        std::shared_ptr<const permission_resource> resource;
    };

    struct process_config
    {
        std::vector<process_permission> filesystem;
        network_access network = network_access::none;
    };

    struct config_access
    {
        static const std::vector<filesystem_config>& filesystem(const sandbox::config& config) noexcept;
        static network_access network(const sandbox::config& config) noexcept;
    };

    // Select native identities/resources only. This never calls registry().
    process_config use_process_config(const process_request& request);
}
