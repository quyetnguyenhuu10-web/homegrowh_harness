#pragma once
// @shared-leaf-reason: Independent process and filesystem operations use one platform-correct UTF-8
// conversion of native filesystem paths.
// @shared-leaf-alternatives: Moving conversion to Public would make leaf-native path/error details depend on
// an orchestration step; copying conversions risks divergent Windows path encoding.
#include <filesystem>
#include <string>
namespace tool_runtime::detail
{
std::string path_text(const std::filesystem::path& path);
}
