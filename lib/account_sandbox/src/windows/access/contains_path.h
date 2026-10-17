#pragma once
#include <filesystem>
namespace account_sandbox::detail
{
    bool contains_path(const std::filesystem::path& root, const std::filesystem::path& candidate);
}
