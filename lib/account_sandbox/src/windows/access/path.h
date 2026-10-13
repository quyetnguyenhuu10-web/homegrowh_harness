#pragma once
#include "windows/resource.h"
#include <filesystem>
#include <vector>

namespace account_sandbox::detail
{
    enum class inspection_scope { components, object_only };
    // Pin every existing component while security policy is prepared/used.
    // Reparse targets are inspected without following the final component.
    class inspected_path final
    {
        std::vector<handle> anchors_;
    public:
        std::filesystem::path canonical;
        inspected_path(const std::filesystem::path&, bool directory,
            inspection_scope scope = inspection_scope::components);
    };
    bool contains_path(const std::filesystem::path& root, const std::filesystem::path& candidate);
}
