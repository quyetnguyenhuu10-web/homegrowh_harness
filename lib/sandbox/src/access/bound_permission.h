#pragma once

#include "registry.h"

#include <filesystem>
#include <memory>
#include <string>

namespace sandbox::detail
{
    struct bound_permission
    {
        std::filesystem::path path;
        filesystem_access access = filesystem_access::read_only;
        std::wstring sid;
        std::shared_ptr<const permission_resource> resource;
    };
}
