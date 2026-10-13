#pragma once
#include <account_sandbox>
#include <session/runtime_requirements.h>
namespace sessions_v2::detail
{
    std::wstring wide(std::string_view value);
    account_sandbox::native_request process_request(const std::filesystem::path& workspace,
        const RuntimeRequirements& runtime, const std::filesystem::path& executable,
        const std::filesystem::path& cwd, const std::vector<std::string>& arguments,
        std::string&& initial_input = {});
}
