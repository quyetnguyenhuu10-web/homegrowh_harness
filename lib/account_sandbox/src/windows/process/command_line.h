#pragma once
#include <filesystem>
#include <string>
#include <string_view>
#include <vector>
namespace account_sandbox::detail
{
std::wstring command_line(const std::filesystem::path&, const std::vector<std::wstring>&);
}
