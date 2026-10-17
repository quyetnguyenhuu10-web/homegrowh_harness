#pragma once
#include <filesystem>
#include <string>
#include <string_view>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail
{
    Result<std::filesystem::path> current_workspace();
}
