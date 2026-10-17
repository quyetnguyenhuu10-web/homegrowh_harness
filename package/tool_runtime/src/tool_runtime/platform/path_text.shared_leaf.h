#pragma once
#include <filesystem>
#include <string>
namespace tool_runtime::detail
{
    std::string path_text(const std::filesystem::path& path);
}
