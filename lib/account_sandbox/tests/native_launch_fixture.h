#pragma once
#include <account_sandbox>
#include "windows/access/path.h"
#include "windows/process/environment.h"

namespace account_sandbox::detail
{
    struct child_stdio;
    result spawn_native(const std::filesystem::path& workspace, const std::filesystem::path& executable,
        const std::vector<std::wstring>& arguments, const std::vector<std::filesystem::path>& read_only,
        const std::vector<std::filesystem::path>& carveouts, std::uint32_t timeout,
        inspection_scope scope = inspection_scope::components, child_stdio* stdio = nullptr, const std::filesystem::path& working_directory = {},
        std::uint16_t columns = 0, std::uint16_t rows = 0,
        const std::wstring& executable_path = {}, const std::wstring& executable_pathext = {},
        environment_source environment = environment_source::account_profile,
        std::stop_token stop = {}, HANDLE io_failure = nullptr,
        bool inherit_console = false,
        network_access network = network_access::none,
        const std::filesystem::path& terminal_launcher = {});
}
