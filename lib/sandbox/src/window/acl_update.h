#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <Windows.h>
#include <sandbox>

#include <filesystem>
#include <optional>

namespace sandbox::detail::filesystem::windows
{
    enum class acl_update_scope
    {
        object_only,
        tree,
    };

    std::optional<Error> update_dacl(
        const std::filesystem::path& path,
        PACL dacl,
        acl_update_scope scope);
}
