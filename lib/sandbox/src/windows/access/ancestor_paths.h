#pragma once
#include <filesystem>
#include <vector>
namespace sandbox::detail::filesystem::windows
{
std::vector<std::filesystem::path> ancestor_paths(const std::filesystem::path& canonical_root);
}
