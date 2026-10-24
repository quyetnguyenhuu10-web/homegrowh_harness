#pragma once
#include <filesystem>
#include <map>
#include <string>

namespace account_sandbox::detail
{
    enum class environment_source { account_profile, caller_system };
    std::wstring environment_value(const wchar_t* key);
    std::wstring child_environment(const std::filesystem::path& workspace,
        const std::wstring& executable_path = {}, const std::wstring& executable_pathext = {},
        environment_source source = environment_source::account_profile,
        const std::map<std::wstring, std::wstring>& overrides = {});
}
