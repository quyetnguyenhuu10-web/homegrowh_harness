#pragma once
#include <account_sandbox>
#include "environment.h"
#include "windows/access/path.h"

namespace account_sandbox::detail
{
    struct child_stdio;

    // Trusted ConPTY host: starts a fixed launcher without PSEC. Only that
    // launcher may attach the PSEC child to its inherited console.
    result spawn_native_terminal(const std::filesystem::path& workspace,
        const std::filesystem::path& executable, const std::vector<std::wstring>& arguments,
        const std::vector<std::filesystem::path>& read_only,
        const std::vector<std::filesystem::path>& carveouts,
        inspection_scope scope, child_stdio* stdio,
        const std::filesystem::path& working_directory,
        std::uint16_t columns, std::uint16_t rows,
        const std::wstring& executable_path, const std::wstring& executable_pathext,
        environment_source source, std::stop_token stop_token, HANDLE io_failure,
        network_access network);

    int native_terminal_launcher_main(int argc, wchar_t** argv);
}
