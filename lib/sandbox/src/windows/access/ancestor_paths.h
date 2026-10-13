#pragma once

#include <algorithm>
#include <filesystem>
#include <vector>

namespace sandbox::detail::filesystem::windows
{
    // Canonical path is validated by canonical_existing_path() first. Never
    // include the capability root itself or a volume root (C:\, D:\, etc.).
    // Windows normally supplies SeChangeNotifyPrivilege for traversal through
    // volume roots; modifying a drive-root DACL requires special privileges
    // and must not be a side effect of granting a workspace permission.
    inline std::vector<std::filesystem::path> ancestor_paths(
        const std::filesystem::path& canonical_root)
    {
        std::vector<std::filesystem::path> result;
        for (auto path = canonical_root.parent_path();
            !path.empty() && path != path.root_path();)
        {
            result.push_back(path);
            const auto parent = path.parent_path();
            if (parent == path) break;
            path = parent;
        }
        std::reverse(result.begin(), result.end());
        return result;
    }
}
