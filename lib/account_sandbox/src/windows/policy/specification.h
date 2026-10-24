#pragma once
#include "error/error.shared_leaf.h"
#include <cstddef>
#include <filesystem>
#include <vector>

namespace account_sandbox::detail
{
    std::vector<std::byte> filesystem_specification(const std::filesystem::path& workspace,
        const std::vector<std::filesystem::path>& read_only,
        network_access network = network_access::none,
        const std::vector<std::filesystem::path>& additional_writes = {},
        bool workspace_read_only = false, bool host_loopback = false);
}
